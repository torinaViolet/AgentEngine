import { abortable, assert, errorOf, Events, id } from "../core/data";
import { Generator, GenerationEvent } from "../generator";
import { Message, MessageContent, Role } from "../message";
import { GenerationConfig, GenerationError, ChatProvider, ThinkingConfig } from "../provider";
import { PromptBuilder, PromptContext, PromptBuildOptions } from "../prompt";
import { AgentSession, ListSession, RunRecord, SessionConflictError, SessionLike, TokenUsage, TreeSession, prepareContinuation, ContinuationCommitOptions } from "../session";
import { RunFromSession, type RunFromPosition } from "../session/runFromSession";
import { ToolEvent, ToolExecutionError, ToolExecutor, ToolExecutorOptions, ToolKit, ToolOutcome } from "../tool";
import { RunFromError, type RunFromOptions, type RunFromResult } from "./runFromOptions";
import { executeRunFrom } from "./runFromRun";
import { MemoryRunFromStore } from "./runFromStore";
export interface AgentExecutionConfig {
    /** Maximum model steps; 0 means unlimited. Default: 10. */
    maxSteps?: number;
    /** Total run timeout in milliseconds; 0 means unlimited. */
    timeoutMs?: number;
    toolErrorPolicy?: "return" | "pause" | "throw";
    toolConcurrency?: "sequential" | "parallel";
    /** A length-limited final response may complete; truncated tool calls always fail. Default: error. */
    lengthPolicy?: "error" | "complete";
}
export interface RunOptions {
    signal?: AbortSignal;
    stream?: boolean;
    generation?: GenerationConfig;
    execution?: AgentExecutionConfig;
    thinking?: ThinkingConfig;
    /** Timeout for each model request in milliseconds; 0 means unlimited. Excludes tool/approval time. */
    requestTimeoutMs?: number;
}
export interface ContinueOptions extends RunOptions {
    targetMessageId?: string;
    instruction?: string;
    carryThinking?: boolean;
    /** Saves the instruction as a User message and creates the reply after it. */
    persistInstruction?: boolean;
}
export interface ResumeOptions extends RunOptions {
    /** Saves the resume instruction as a User message before the next model request. */
    persistInstruction?: boolean;
}
export type PreviewContextOptions = { kind?: "run" } | ({ kind: "continue" } & Pick<ContinueOptions, "targetMessageId" | "instruction" | "carryThinking">) | { kind: "resume" };
export const TEMPORARY_PROMPT_TAG = "agent-engine:temporary";
export const CONTINUATION_INSTRUCTION_TAG = "agent-engine:continue-instruction";
export const CONTINUATION_THINKING_TAG = "agent-engine:continue-thinking";
const continueInstruction = "Continue the previous response without repeating it.";
const resumeInstruction = "Continue the interrupted task. Do not repeat completed tool operations.";
export interface CommitContext {
    runId: string;
    stepId: string;
    operation: "create" | "append";
    targetMessageId?: string;
    /** Detached snapshot, safe to inspect without editing the live target. */
    targetMessage?: Message;
    /** Cancels cooperative hooks. afterCommit is awaited before releasing session ownership. */
    signal?: AbortSignal;
}
export interface AppendCommitContext extends CommitContext { targetMessage: Message; generatedMessage: Message; }
export interface AgentHooks {
    beforeRequest?: (context: PromptContext, identity: {
        runId: string;
        stepId: string;
    }) => void | Promise<void>;
    beforeCommit?: (message: Message, context: CommitContext) => Message | void | Promise<Message | void>;
    beforeAppend?: (draft: Message, context: AppendCommitContext) => Message | void | Promise<Message | void>;
    afterCommit?: (message: Message, context: CommitContext) => void | Promise<void>;
    afterRun?: (result: AgentResult) => void | Promise<void>;
}
type ModelOptions = {
    generator: Generator;
    provider?: never;
    model?: never;
} | {
    generator?: never;
    provider: ChatProvider;
    model: string;
    generation?: GenerationConfig;
};
type SessionOptions<S extends SessionLike> = {
    session: S;
    mode?: never;
} | {
    session?: never;
    mode: "tree" | "list" | "agent";
    sessionOptions?: {
        systemPrompt?: string;
        candidateUnit?: "sequence" | "turn";
    };
};
export type AgentOptions<S extends SessionLike = SessionLike> = ModelOptions & SessionOptions<S> & {
    /** Per-model-request timeout; run options override this, then Generator defaults. 0 means unlimited. */
    requestTimeoutMs?: number;
    promptBuilder?: PromptBuilder;
    toolkit?: ToolKit;
    toolExecutor?: ToolExecutor;
    tools?: Omit<ToolExecutorOptions, "toolkit">;
    execution?: AgentExecutionConfig;
    thinking?: ThinkingConfig;
    hooks?: AgentHooks;
    onHandlerError?: (error: Error) => void;
};
export interface AgentResult {
    runId: string;
    turnId?: string;
    status: "completed" | "interrupted" | "failed";
    stopReason: string;
    message?: Message;
    usage: TokenUsage;
    error?: Error;
    unapplied?: Message;
    unappliedToolResults?: Message[];
}
export type AgentEvent = GenerationEvent | ToolEvent | {
    type: "runStarted" | "runFinished";
    runId: string;
    result?: AgentResult;
} | {
    type: "messageCommitted";
    runId: string;
    stepId: string;
    message: Message;
    operation: "create" | "append";
};
export class AgentRunError extends Error {
    constructor(readonly result: AgentResult, readonly cause: unknown) {
        super(errorOf(cause).message);
        this.name = result.status === "interrupted" ? errorOf(cause).name : "AgentRunError";
    }
}
/** Stateful autonomous orchestration, built entirely on independent public modules. */
export class Agent<S extends SessionLike = SessionLike> {
    readonly session: S;
    readonly promptBuilder: PromptBuilder;
    readonly generator: Generator;
    readonly toolExecutor: ToolExecutor;
    private events = new Events<AgentEvent>();
    private controller?: AbortController;
    private last?: { result: AgentResult; archived: boolean };
    private runFromStore?: MemoryRunFromStore;
    constructor(private options: AgentOptions<S>) {
        assert(options.session || options.mode, "Supply a session or an explicit mode");
        assert(!(options.session && options.mode), "Session and mode are mutually exclusive");
        assert(!options.mode || ["tree", "list", "agent"].includes(options.mode), "Invalid agent mode");
        assert(!(options.generator && options.provider), "Generator and provider are mutually exclusive");
        const sessionOptions = "sessionOptions" in options ? options.sessionOptions ?? {} : {};
        this.session = (options.session ?? (options.mode === "tree" ? TreeSession.create(sessionOptions.systemPrompt) : options.mode === "list" ? ListSession.create(sessionOptions) : AgentSession.create(sessionOptions))) as S;
        this.generator = options.generator ?? new Generator({ provider: options.provider!, model: options.model!, generation: "generation" in options ? options.generation : undefined });
        this.promptBuilder = options.promptBuilder ?? new PromptBuilder();
        assert(!options.toolExecutor || !options.toolkit || options.toolExecutor.toolkit === options.toolkit, "Conflicting tool registries");
        this.toolExecutor = options.toolExecutor ?? new ToolExecutor({ ...options.tools, toolkit: options.toolkit ?? new ToolKit() });
    }
    on(type: AgentEvent["type"] | "*", handler: (event: AgentEvent) => unknown): () => void {
        return this.events.on(type, handler);
    }
    get isRunning(): boolean {
        return !!this.controller;
    }
    get lastRunState(): AgentResult | undefined {
        return this.last?.result;
    }
    get pendingApprovals() {
        return this.toolExecutor.pendingApprovals;
    }
    approve(approvalId: string): boolean {
        return this.toolExecutor.approve(approvalId);
    }
    reject(approvalId: string, reason?: string): boolean {
        return this.toolExecutor.reject(approvalId, reason);
    }
    abort(reason = "Generation cancelled"): boolean {
        if (!this.controller || this.controller.signal.aborted)
            return false;
        this.controller.abort(new DOMException(reason, "AbortError"));
        return true;
    }
    private idle(): void {
        assert(!this.isRunning && !this.session.isGenerating, "Agent or session already has an active run");
    }
    private async notify(event: AgentEvent): Promise<void> {
        try {
            await this.events.emit(event);
        }
        catch (error) {
            (this.options.onHandlerError ?? (error => console.error(error)))(errorOf(error));
        }
    }
    async chat(input: MessageContent | Message, options: RunOptions = {}): Promise<AgentResult> {
        this.idle();
        options.signal?.throwIfAborted();
        const message = input instanceof Message ? input : Message.user(input);
        assert(message.role === Role.User, "chat requires a user message");
        this.session.addMessage(message);
        return this.execute("chat", options);
    }
    /** Autonomous execution from already prepared context, without adding a user input. */
    async run(options: RunOptions = {}): Promise<AgentResult> {
        this.idle();
        return this.execute("run", options);
    }
    /** Starts at an input, reply, or stored execution checkpoint. */
    async runFrom(options: RunFromOptions): Promise<RunFromResult> {
        return this.executeFrom(options);
    }
    private async executeFrom(options: RunFromOptions, compatibility?: { legacyResumeRunId?: string }): Promise<RunFromResult> {
        if (this.isRunning || this.session.isGenerating)
            throw new RunFromError("session_busy", "Agent or session already has an active run");
        const controller = new AbortController();
        this.controller = controller;
        const settled = () => {
            if (this.controller === controller) this.controller = undefined;
        };
        try {
            return await executeRunFrom({
                session: this.session, generator: this.generator, promptBuilder: this.promptBuilder,
                toolExecutor: this.toolExecutor, hooks: this.options.hooks,
                execution: this.options.execution, requestTimeoutMs: this.options.requestTimeoutMs, thinking: this.options.thinking,
                controller, settled, legacyResumeRunId: compatibility?.legacyResumeRunId,
                notify: event => {
                    if (compatibility && event.type === "runFinished" && event.result)
                        this.last = { result: event.result, archived: true };
                    return this.notify(event);
                },
            }, options, options?.store ?? (this.runFromStore ??= new MemoryRunFromStore()));
        } catch (error) {
            if (compatibility && error instanceof RunFromError && error.result) {
                const cause = error.code === "abort" || error.code === "timeout" ? error.cause ?? error : error;
                throw new AgentRunError(error.result, cause);
            }
            throw error;
        } finally {
            settled();
        }
    }
    private continuationTarget(options: Pick<ContinueOptions, "targetMessageId">): Message {
        const history = this.session.history();
        const target = options.targetMessageId ? this.session.getMessage(options.targetMessageId) : [...history].reverse().find(m => m.role === Role.Assistant);
        assert(target?.role === Role.Assistant && history.includes(target), "Continuation requires an assistant in the selected history");
        assert(history.at(-1) === target && !target.toolCalls.length, "Continue a final selected reply; unfinished tool calls require resume");
        return target;
    }
    async continue(options: ContinueOptions = {}): Promise<AgentResult> {
        this.idle();
        const target = this.continuationTarget(options);
        const instruction = options.instruction ?? continueInstruction;
        if (options.persistInstruction && instruction) {
            if (!(this.session instanceof TreeSession || this.session instanceof ListSession))
                throw new RunFromError("unsupported_session", "Persisting the instruction requires a built-in session");
            const path = RunFromSession.open(this.session);
            let position: RunFromPosition | undefined;
            try {
                position = path.snapshot().position;
            } finally {
                path.close();
            }
            assert(position, "Continuation requires a selected reply position");
            return this.executeFrom({
                ...options, from: { kind: "reply", position },
                context: { instruction, persistInstruction: true, replayThinking: options.carryThinking === false ? false : { scope: "reply", role: "assistant" } },
            }, {});
        }
        return this.execute("continue", options, target, instruction, options.carryThinking !== false);
    }
    private resumableRun() {
        const last = this.last;
        assert(last && last.result.status !== "completed" && last.result.stopReason !== "conflict", "No resumable in-process run");
        return last;
    }
    async resume(options: ResumeOptions = {}): Promise<AgentResult> {
        this.idle();
        const { result: { runId }, archived } = this.resumableRun();
        if (archived || options.persistInstruction) {
            return this.executeFrom({
                ...options, from: { kind: "run", runId },
                context: { persistInstruction: options.persistInstruction, instruction: archived ? undefined : resumeInstruction },
            }, { legacyResumeRunId: archived ? undefined : runId });
        }
        return this.execute("resume", options, undefined, resumeInstruction, false, runId);
    }
    private promptInput(history: Message[], kind: RunRecord["kind"], target?: Message, instruction?: string, carryThinking = false): { messages: Message[]; options: PromptBuildOptions } {
        const messages = [...history]; const sources: NonNullable<PromptBuildOptions["sources"]>[number][] = [];
        if (instruction) {
            if (carryThinking && target?.thinking) {
                const thinking = Message.assistant(target.thinking).tag(TEMPORARY_PROMPT_TAG, CONTINUATION_THINKING_TAG);
                messages.push(thinking); sources.push({ messageId: thinking.id, sourceMessageId: target.id, sourceRevision: target.revision, injected: true, source: "agent.continue.thinking" });
            }
            const user = Message.user(instruction).tag(TEMPORARY_PROMPT_TAG, kind === "continue" ? CONTINUATION_INSTRUCTION_TAG : "agent-engine:resume-instruction");
            messages.push(user); sources.push({ messageId: user.id, injected: true, source: `agent.${kind}.instruction` });
        }
        return { messages, options: { sources } };
    }
    async previewContext(options: PreviewContextOptions = {}): Promise<PromptContext> {
        const kind = options.kind ?? "run";
        const target = options.kind === "continue" ? this.continuationTarget(options) : undefined;
        if (kind === "resume") this.resumableRun();
        const instruction = options.kind === "continue" ? options.instruction ?? continueInstruction : kind === "resume" ? resumeInstruction : undefined;
        const input = this.promptInput(this.session.history(), kind, target, instruction, options.kind === "continue" && options.carryThinking !== false);
        return this.promptBuilder.preview(input.messages, input.options);
    }
    private async prepareCommit(generated: Message, context: CommitContext, signal?: AbortSignal): Promise<{ generated: Message; append?: ContinuationCommitOptions }> {
        if (context.targetMessageId) context.targetMessage = this.session.getMessage(context.targetMessageId)?.snapshot();
        const transformed = await abortable(Promise.resolve(this.options.hooks?.beforeCommit?.(generated, context)), signal);
        if (transformed) generated = transformed;
        assert(generated.role === Role.Assistant, "Model commit must be an assistant message");
        this.session.assertGenerationUnchanged();
        if (context.operation !== "append") return { generated };
        const target = this.session.getMessage(context.targetMessageId!); assert(target, "Continuation target no longer exists");
        const prepared = prepareContinuation(target, generated); const baseline = prepared.draft.snapshot();
        const draft = await abortable(Promise.resolve(this.options.hooks?.beforeAppend?.(prepared.draft, { ...context, targetMessage: target.snapshot(), generatedMessage: generated.snapshot() })), signal) ?? prepared.draft;
        this.session.assertGenerationUnchanged();
        return { generated, append: { draft, baseline } };
    }
    /** Attribute every message a continuation may split out, including retained partials. */
    private commit(generated: Message, context: CommitContext, append?: ContinuationCommitOptions): Message {
        const previousIds = new Set(this.session.history().map(message => message.id));
        const message = context.operation === "append"
            ? this.session.appendContinuation(context.targetMessageId!, generated, append)
            : this.session.appendGenerated(generated);
        this.session.trace.updateStep(context.stepId, { messageId: message.id });
        this.session.trace.contribute({ messageId: message.id, revision: message.revision, runId: context.runId, stepId: context.stepId, operation: context.operation });
        for (const added of this.session.history())
            if (!previousIds.has(added.id) && added.id !== message.id)
                this.session.trace.contribute({ messageId: added.id, revision: added.revision, runId: context.runId, stepId: context.stepId, operation: "create" });
        return message;
    }
    private async execute(kind: RunRecord["kind"], options: RunOptions, target?: Message, instruction?: string, carryThinking = false, resumedFrom?: string): Promise<AgentResult> {
        const config = { maxSteps: 10, ...this.options.execution, ...options.execution };
        assert(Number.isSafeInteger(config.maxSteps) && config.maxSteps >= 0, "maxSteps must be a non-negative integer (0 means unlimited)");
        if (config.timeoutMs !== undefined)
            assert(Number.isFinite(config.timeoutMs) && config.timeoutMs >= 0, "timeoutMs must be non-negative (0 means unlimited)");
        assert(config.lengthPolicy === undefined || config.lengthPolicy === "error" || config.lengthPolicy === "complete", "lengthPolicy must be error or complete");
        const controller = new AbortController();
        this.controller = controller;
        const externalAbort = () => controller.abort(options.signal?.reason);
        options.signal?.addEventListener("abort", externalAbort, { once: true });
        if (options.signal?.aborted)
            externalAbort();
        const timer = !config.timeoutMs ? undefined : setTimeout(() => controller.abort(new DOMException("Agent run timed out", "TimeoutError")), config.timeoutMs);
        const session = this.session;
        const trace = session.trace;
        const turnId = resumedFrom ? trace.records.runs.find(r => r.id === resumedFrom)?.turnId : session.currentTurnId;
        const run = trace.run(kind, turnId, target?.id, resumedFrom);
        let lastMessage: Message | undefined;
        let stepId: string | undefined;
        let generated: Message | undefined;
        let first = true;
        let started = false;
        let modelCompleted = false;
        let unappliedToolResults: Message[] = [];
        let result: AgentResult | undefined;
        const toolEvents = this.toolExecutor.on("*", event => {
            const eventRun = event.type === "approvalRequired" ? event.request.runId : event.record.runId;
            if (eventRun === run.id)
                return this.notify(event);
        });
        try {
            session.beginGeneration();
            started = true;
            await this.notify({ type: "runStarted", runId: run.id });
            for (let index = 0; config.maxSteps === 0 || index < config.maxSteps; index++) {
                controller.signal.throwIfAborted();
                session.assertGenerationUnchanged();
                const step = trace.step(run.id);
                stepId = step.id;
                modelCompleted = false;
                const input = this.promptInput(session.history(), kind, target, first ? instruction : undefined, carryThinking);
                const context = await abortable(this.promptBuilder.buildContext(input.messages, input.options), controller.signal);
                await abortable(Promise.resolve(this.options.hooks?.beforeRequest?.(context, { runId: run.id, stepId })), controller.signal);
                session.assertGenerationUnchanged();
                const response = await this.generator.generate({ messages: context.messages, tools: this.toolExecutor.toolkit.definitions, generation: options.generation, signal: controller.signal, stream: options.stream, requestTimeoutMs: options.requestTimeoutMs ?? this.options.requestTimeoutMs,
                    thinking: { mode: "auto", scope: "tool_call", ...this.generator.options.thinking, ...this.options.thinking, ...options.thinking }, identity: { runId: run.id, stepId }, onEvent: event => this.notify(event) });
                generated = response.message;
                modelCompleted = true;
                trace.updateStep(stepId, { status: "completed", finishReason: response.finishReason, usage: response.usage });
                const commitContext: CommitContext = { runId: run.id, stepId, operation: target && first ? "append" : "create", targetMessageId: target && first ? target.id : undefined, signal: controller.signal };
                const prepared = await this.prepareCommit(generated, commitContext, controller.signal); generated = prepared.generated;
                session.assertGenerationUnchanged();
                lastMessage = this.commit(generated, commitContext, prepared.append);
                const calls = [...generated.toolCalls];
                generated = undefined;
                await this.notify({ type: "messageCommitted", runId: run.id, stepId, message: lastMessage.snapshot(), operation: commitContext.operation });
                await this.options.hooks?.afterCommit?.(lastMessage, commitContext);
                first = false;
                controller.signal.throwIfAborted();
                session.assertGenerationUnchanged();
                if (response.finishReason === "length" && (calls.length || config.lengthPolicy !== "complete"))
                    throw new Error("Model output limit reached");
                if (!calls.length) {
                    result = { runId: run.id, turnId, status: "completed", stopReason: response.finishReason === "length" ? "length" : "final", message: lastMessage, usage: trace.usage(run.id) };
                    break;
                }
                const executeTool = (call: typeof calls[number]) => this.toolExecutor.execute(call, { signal: controller.signal, runId: run.id, stepId,
                    assertCanExecute: () => session.assertGenerationUnchanged(),
                    errorPolicy: config.toolErrorPolicy === "pause" || config.toolErrorPolicy === "throw" ? "throw" : "return", onRecord: record => {
                        trace.tool(record);
                    } });
                let failure: unknown;
                const outcomes: ToolOutcome[] = [];
                if (config.toolConcurrency === "parallel") {
                    const settled = await Promise.allSettled(calls.map(executeTool));
                    for (let i = 0; i < settled.length; i++) {
                        const item = settled[i];
                        if (item.status === "fulfilled")
                            outcomes.push(item.value);
                        else {
                            failure ??= item.reason;
                            outcomes.push(this.failedTool(calls[i], item.reason, run.id, stepId));
                        }
                    }
                }
                else {
                    for (let i = 0; i < calls.length; i++) {
                        if (failure) {
                            outcomes.push(this.failedTool(calls[i], new Error("Not executed after an earlier tool failure"), run.id, stepId));
                            continue;
                        }
                        try {
                            outcomes.push(await executeTool(calls[i]));
                        }
                        catch (error) {
                            failure = error;
                            outcomes.push(this.failedTool(calls[i], error, run.id, stepId));
                        }
                    }
                }
                unappliedToolResults = outcomes.map(outcome => outcome.message);
                for (const outcome of outcomes) {
                    session.appendGenerated(outcome.message);
                    trace.tool(outcome.record);
                    unappliedToolResults.shift();
                }
                if (failure)
                    throw failure;
            }
            if (!result)
                throw new Error("Agent reached maxSteps without a final reply");
        }
        catch (error) {
            const partial = error instanceof GenerationError ? error.partial?.message : undefined;
            const timedOut = errorOf(controller.signal.aborted ? controller.signal.reason : error instanceof GenerationError ? error.cause : error).name === "TimeoutError";
            const interrupted = controller.signal.aborted || timedOut;
            let conflict = error instanceof SessionConflictError;
            let unappliedPartial = partial;
            if (stepId && !modelCompleted)
                trace.updateStep(stepId, { status: interrupted ? "interrupted" : "failed", error: errorOf(error).message });
            // Only the initial failed continuation segment rolls back. Later tool-loop steps
            // create independent replies and retain partial output just like an ordinary run.
            if (partial && !partial.isEmpty && (!target || !first || interrupted) && started && stepId) {
                try {
                    const commitContext: CommitContext = { runId: run.id, stepId, operation: target && first ? "append" : "create", targetMessageId: target && first ? target.id : undefined };
                    const prepared = await this.prepareCommit(partial, commitContext); const transformed = prepared.generated;
                    lastMessage = this.commit(transformed, commitContext, prepared.append);
                    unappliedPartial = undefined;
                    for (const call of transformed.toolCalls) {
                        const outcome = this.failedTool(call, new Error("Incomplete tool call; no operation was executed"), run.id, stepId, interrupted ? "interrupted" : "failed");
                        session.appendGenerated(outcome.message);
                        trace.tool(outcome.record);
                    }
                    await this.notify({ type: "messageCommitted", runId: run.id, stepId, message: lastMessage.snapshot(), operation: commitContext.operation });
                }
                catch (commitError) {
                    if (commitError instanceof SessionConflictError)
                        conflict = true;
                }
            }
            if (started && !conflict && stepId) {
                try {
                    session.assertGenerationUnchanged();
                    const history = session.history();
                    // IDs identify a call within its batch, not across the entire conversation.
                    const pending: Message["toolCalls"][number][] = [];
                    for (const message of history) for (const part of message.parts) {
                        if (part.type === "tool_call") pending.push(part);
                        if (part.type === "tool_result") {
                            for (let index = pending.length - 1; index >= 0; index--) if (pending[index].toolCallId === part.toolCallId) {
                                pending.splice(index, 1); break;
                            }
                        }
                    }
                    for (const call of pending) {
                        const outcome = this.failedTool(call, new Error("Run stopped before this tool produced a result; operation was not started by this step"), run.id, stepId, interrupted ? "interrupted" : "failed");
                        session.appendGenerated(outcome.message);
                        trace.tool(outcome.record);
                    }
                }
                catch { /* External edits take precedence over protocol repairs. */
                }
            }
            result = { runId: run.id, turnId, status: interrupted ? "interrupted" : "failed", stopReason: conflict ? "conflict" : interrupted ? timedOut ? "timeout" : "abort" : error instanceof ToolExecutionError ? "toolError" : errorOf(error).message.includes("maxSteps") ? "maxSteps" : "error", message: lastMessage, usage: trace.usage(run.id), error: errorOf(error), unapplied: generated ?? unappliedPartial, unappliedToolResults: unappliedToolResults.length ? unappliedToolResults : undefined };
        }
        finally {
            if (started)
                session.endGeneration();
            toolEvents();
            if (timer !== undefined)
                clearTimeout(timer);
            options.signal?.removeEventListener("abort", externalAbort);
            this.controller = undefined;
        }
        this.last = { result: result!, archived: false };
        trace.updateRun(run.id, { status: result!.status, stopReason: result!.stopReason });
        await this.notify({ type: "runFinished", runId: run.id, result: result! });
        try {
            await this.options.hooks?.afterRun?.(result!);
        }
        catch (error) {
            throw new AgentRunError(result!, error);
        }
        if (result!.error)
            throw new AgentRunError(result!, result!.error);
        return result!;
    }
    private failedTool(call: Message["toolCalls"][number], error: unknown, runId: string, stepId: string, status: "failed" | "interrupted" = "failed"): ToolOutcome {
        const message = Message.tool(call.toolCallId, { error: errorOf(error).message, ...(status === "interrupted" ? { interrupted: true } : {}) }, call.name);
        const record = error instanceof ToolExecutionError ? { ...error.record, resultMessageId: message.id } : { id: id("execution"), runId, stepId, toolCallId: call.toolCallId, name: call.name, arguments: {}, status, resultMessageId: message.id, error: errorOf(error).message };
        return { message, record };
    }
}
