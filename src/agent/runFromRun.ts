import { abortable, assert, copy, errorOf, id } from "../core/data";
import type { Generator } from "../generator";
import { Message, Role } from "../message";
import type { PromptBuilder } from "../prompt";
import { GenerationError, type ModelResponse, type ThinkingConfig } from "../provider";
import { prepareContinuation } from "../session/continuation";
import type { BaseSession } from "../session/BaseSession";
import { RunFromSession, type RunFromCommitDecision } from "../session/runFromSession";
import { appendRunFromTurnInput } from "../session/runFromSessionAccess";
import type { RunRecord, StepRecord, TokenUsage, TurnRecord } from "../session/trace";
import { SessionConflictError, type ContinuationCommitOptions, type SessionLike } from "../session/types";
import type { ToolExecutor } from "../tool";
import type { AgentEvent, AgentExecutionConfig, AgentHooks, CommitContext } from "./Agent";
import { buildRunFromContext, runFromInstruction, runFromInstructionTag, runFromThinkingParts, validateRunFromContext } from "./runFromContext";
import { RunFromError, type RunFromOptions, type RunFromResolvedSource, type RunFromResult } from "./runFromOptions";
import { RunFromPersistence } from "./runFromPersistence";
import {
    assertRunFromPositionMatches, captureRunFromPosition, findRunFromTask, InvalidRunFromRecoveryError, openRunFromRecovery, tasksWithPoint,
    type RunFromSaveData, type SavedRunFromPoint, type SavedRunFromTool,
} from "./runFromRecovery";
import type { RunFromStore } from "./runFromStore";
import { appendSettledRunFromTools, executeRunFromTools, resolveRunFromToolBatch } from "./runFromTools";

interface Dependencies {
    session: SessionLike;
    generator: Generator;
    promptBuilder: PromptBuilder;
    toolExecutor: ToolExecutor;
    hooks?: AgentHooks;
    execution?: AgentExecutionConfig;
    requestTimeoutMs?: number;
    thinking?: ThinkingConfig;
    legacyResumeRunId?: string;
    controller: AbortController;
    notify(event: AgentEvent): Promise<void>;
    settled(): void;
}

interface Attempt {
    run: RunRecord;
    step?: StepRecord;
    source: RunFromResolvedSource;
    point: SavedRunFromPoint;
    turn?: TurnRecord;
    decision: RunFromCommitDecision;
    instruction: { text: string; messageId?: string };
    pendingInstruction?: Message;
}

const zeroUsage: TokenUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };

function runError(error: unknown, signal?: AbortSignal): RunFromError {
    if (error instanceof RunFromError) return error;
    if (error instanceof SessionConflictError) return new RunFromError("session_conflict", error.message, { cause: error });
    if (error instanceof InvalidRunFromRecoveryError) return new RunFromError("invalid_recovery", error.message, { cause: error });
    const cause = signal?.aborted ? signal.reason : error instanceof GenerationError ? error.cause : error;
    if (cause instanceof RunFromError) return cause;
    const reason = errorOf(cause);
    const code = reason.name === "TimeoutError" ? "timeout" : signal?.aborted || reason.name === "AbortError" ? "abort" : "generation_failed";
    return new RunFromError(code, reason.message, { cause });
}

function validateOptions(deps: Dependencies, options: RunFromOptions) {
    const config = { maxSteps: 10, ...deps.execution, ...options?.execution };
    const requestTimeout = options?.requestTimeoutMs ?? deps.requestTimeoutMs ?? deps.generator.options.requestTimeoutMs ?? 0;
    try {
        const source = options?.from;
        assert(source && ["input", "reply", "run"].includes(source.kind), "A runFrom source is required");
        if (source.kind === "run") assert(typeof source.runId === "string" && source.runId, "A run ID is required");
        if (source.kind === "reply") assert(source.position, "A reply position is required");
        assert(Number.isSafeInteger(config.maxSteps) && config.maxSteps >= 0, "maxSteps must be a non-negative integer");
        for (const [name, value] of [["timeoutMs", config.timeoutMs ?? 0], ["requestTimeoutMs", requestTimeout]] as const)
            assert(Number.isFinite(value) && value >= 0, `${name} must be non-negative`);
        assert(config.lengthPolicy === undefined || config.lengthPolicy === "error" || config.lengthPolicy === "complete", "Invalid length policy");
        assert(config.toolConcurrency === undefined || ["sequential", "parallel"].includes(config.toolConcurrency), "Invalid tool concurrency");
        assert(config.toolErrorPolicy === undefined || ["return", "pause", "throw"].includes(config.toolErrorPolicy), "Invalid tool error policy");
        const context = options.context;
        assert(context?.instruction === undefined || typeof context.instruction === "string", "Expected a text instruction");
        assert(context?.persistInstruction === undefined || typeof context.persistInstruction === "boolean", "Expected a boolean persistInstruction");
        assert(context?.build === undefined || typeof context.build === "function", "Expected a context builder");
        const replay = context?.replayThinking;
        assert(replay === undefined || replay === false || replay && ["assistant", "user"].includes(replay.role)
            && (replay.scope === "turn" || replay.scope === "reply" && source.kind === "reply"), "Invalid thinking replay scope or role");
        deps.generator.effectiveConfig(options.generation);
    } catch (error) {
        throw new RunFromError("invalid_options", errorOf(error).message, { cause: error });
    }
    if (options.toolResolutions !== undefined && !Array.isArray(options.toolResolutions))
        throw new RunFromError("invalid_tool_resolution", "Expected an array of tool resolutions");
    return { config, requestTimeout };
}

function chooseRecovery(data: RunFromSaveData | undefined, from: Extract<RunFromOptions["from"], { kind: "run" }>): SavedRunFromPoint {
    const task = data && findRunFromTask(data, from.runId);
    if (!task) throw new RunFromError("recovery_missing", "This run has no recovery point");
    const head = task.points.find(point => point.id === task.headPointId)!;
    if (from.afterStepId === undefined) return head;
    const step = data!.session.trace.steps.find(item => item.id === from.afterStepId);
    const index = step?.status === "completed" ? [...task.points].reverse().findIndex(point =>
        point.stepId === step.id && point.phase !== "tools") : -1;
    if (index < 0) throw new RunFromError("recovery_missing", "This step has no settled recovery point", { recovery: head });
    const pointIndex = task.points.length - index - 1;
    const point = task.points[pointIndex];
    if (point !== head && !from.fork) throw new RunFromError("session_conflict", "An earlier step requires an explicit fork", { recovery: point });
    const laterTools = new Map(task.points.slice(pointIndex + 1).flatMap(item => item.tools)
        .filter(tool => tool.progress.state !== "pending").map(tool => [tool.executionId, tool]));
    if (laterTools.size) throw new RunFromError("later_tool_activity", "Tools have already started after this recovery point", {
        recovery: point, tools: [...laterTools.values()],
    });
    return point;
}

function assertDestination(path: RunFromSession, decision: RunFromCommitDecision): void {
    try {
        assert(decision && (decision.mode === "append" || decision.mode === "create"), "Expected an append or create decision");
        path.assertCommit(decision);
    } catch (error) {
        throw new RunFromError("invalid_commit", errorOf(error).message, { cause: error });
    }
}

function assertForkHasNoLaterTools(session: BaseSession, suffix: readonly string[], point: SavedRunFromPoint, data?: RunFromSaveData): void {
    const messages = new Set(suffix);
    const trace = session.trace.records;
    const steps = new Set(trace.steps.filter(step => step.messageId && messages.has(step.messageId)).map(step => step.id));
    for (const contribution of trace.contributions) if (messages.has(contribution.messageId)) steps.add(contribution.stepId);
    const known = new Map((data?.tasks ?? []).flatMap(task => task.points).flatMap(item => item.tools)
        .filter(tool => steps.has(tool.stepId) && tool.progress.state !== "pending").map(tool => [tool.executionId, tool]));
    const executed = trace.tools.some(tool => (tool.stepId && steps.has(tool.stepId) || tool.resultMessageId && messages.has(tool.resultMessageId))
        && tool.status !== "awaitingApproval");
    if (known.size || executed || suffix.some(messageId => session.getMessage(messageId)?.role === Role.Tool))
        throw new RunFromError("later_tool_activity", "Tools have already run on the selected path after this step", {
            recovery: point, tools: [...known.values()],
        });
}

function saveInstruction(session: BaseSession, path: RunFromSession, message: Message, turn?: TurnRecord): TurnRecord | undefined {
    try {
        path.appendInstruction(message);
    } catch (error) {
        if (error instanceof SessionConflictError) throw error;
        throw new RunFromError("invalid_context", errorOf(error).message, { cause: error });
    }
    return turn && session.trace[appendRunFromTurnInput](turn.id, message.id);
}

function prepareAttempt(
    session: BaseSession, options: RunFromOptions, data?: RunFromSaveData, previous?: SavedRunFromPoint, legacyResumeRunId?: string,
): Attempt {
    const from = options.from;
    if (from.kind === "input") {
        try {
            const input = from.input instanceof Message ? from.input.snapshot() : Message.user(from.input);
            assert(input.role === Role.User && !session.getMessage(input.id), "Expected a new user message");
            session.addMessage(input);
        } catch (error) {
            throw new RunFromError("invalid_options", errorOf(error).message, { cause: error });
        }
    }

    const fork = from.kind !== "input" && from.fork === true;
    if (previous?.phase === "closed" && !(from.kind === "run" && fork && from.afterStepId))
        throw new RunFromError("recovery_closed", "This run has already completed", { recovery: previous });
    if (previous?.phase === "tools" && fork)
        throw new RunFromError("invalid_options", "A pending tool batch must be resumed at its original position", { recovery: previous });
    if (previous?.phase !== "tools" && options.toolResolutions?.length)
        throw new RunFromError("invalid_tool_resolution", "Tool resolutions require a saved tool batch");
    const path = previous && !fork ? openRunFromRecovery(session, previous) : RunFromSession.open(session, {
        position: previous?.position ?? (from.kind === "reply" ? from.position : undefined), fork,
        excludedRows: previous?.path.type !== "tree" ? previous?.path.excludedRows : undefined,
        verifyFork: previous ? (snapshot, suffix) => {
            assertRunFromPositionMatches(snapshot, previous);
            assertForkHasNoLaterTools(session, suffix.map(entry => entry.messageId), previous, data);
        } : undefined,
    });
    try {
        const history = path.history();
        const tail = history.at(-1)!;
        if (from.kind === "reply" && (tail.role !== Role.Assistant || tail.toolCalls.length || tail.id === history[0].id))
            throw new RunFromError("invalid_options", "The selected reply must be an assistant message without tool calls");
        const initialPosition = path.snapshot();
        const trace = session.trace;
        const records = trace.records;
        const legacyRun = legacyResumeRunId ? records.runs.find(item => item.id === legacyResumeRunId) : undefined;
        if (legacyResumeRunId && legacyRun?.status !== "failed" && legacyRun?.status !== "interrupted")
            throw new RunFromError("recovery_missing", "The in-process run has no resumable execution record");
        const resumed = previous ?? legacyRun;
        const resumedFrom = previous?.runId ?? legacyRun?.id;
        const lastUser = [...history].reverse().find(message => message.role === Role.User);
        let turn = resumed ? records.turns.find(item => item.id === resumed.turnId)
            : [...records.turns].reverse().find(item => lastUser && item.inputMessageIds.includes(lastUser.id));
        if (legacyRun?.turnId && (!lastUser || !turn?.inputMessageIds.includes(lastUser.id))) throw new SessionConflictError();
        const phase = previous?.phase === "tools" ? "tools" : "model";
        const text = runFromInstruction(from.kind, options.context);
        // An attempt interrupted at its saved instruction can reuse the message already at the checkpoint.
        const archivedInstruction = previous?.phase === "model" && previous.instructionMessageId === tail.id && tail.role === Role.User ? tail : undefined;
        const saved = archivedInstruction && (options.context?.instruction === undefined || options.context.instruction === tail.text) ? tail : undefined;
        const instructionMessage = options.context?.persistInstruction && text && !saved ? Message.user(text).tag(runFromInstructionTag) : undefined;
        const decision = (typeof options.commit === "function" ? undefined : options.commit) ?? {
            mode: from.kind === "reply" && !fork && !instructionMessage && typeof options.commit !== "function" ? "append" : "create",
        };
        const saveBeforeRequest = instructionMessage && phase === "model";
        if (saveBeforeRequest) {
            turn = saveInstruction(session, path, instructionMessage, turn);
        }
        const evidence = captureRunFromPosition(saveBeforeRequest ? path.snapshot() : initialPosition);
        const source: RunFromResolvedSource = {
            kind: from.kind, position: initialPosition.position ?? evidence.position, turnId: turn?.id, fromRunId: resumedFrom, fromStepId: previous?.stepId,
        };
        assertDestination(path, decision);
        runFromThinkingParts(source, path, turn, options.context);
        if (previous && !fork && records.runs.find(item => item.id === previous.runId)?.status === "running") {
            trace.updateRun(previous.runId, { status: "interrupted", stopReason: "resumed" });
            for (const step of records.steps)
                if (step.runId === previous.runId && step.status === "running") trace.updateStep(step.id, { status: "interrupted" });
        }
        const kind = from.kind === "input" ? "chat" : from.kind === "reply" ? "continue" : "resume";
        const run = trace.run(kind, turn?.id, from.kind === "reply" ? tail.id : undefined, resumedFrom);
        const step = phase === "model" ? trace.step(run.id) : undefined;
        const point: SavedRunFromPoint = {
            ...evidence, id: id("recovery"), rootRunId: previous && !fork ? previous.rootRunId : legacyRun?.id ?? run.id,
            runId: run.id, turnId: run.turnId, stepId: instructionMessage && step ? step.id : previous?.stepId,
            phase, tools: previous?.phase === "tools" ? previous.tools : [],
        };
        const instructionId = (instructionMessage ?? archivedInstruction)?.id;
        if (phase === "model" && instructionId) point.instructionMessageId = instructionId;
        return {
            run, point, source, turn, decision, step,
            instruction: { text, messageId: (saved ?? instructionMessage)?.id },
            pendingInstruction: phase === "tools" ? instructionMessage : undefined,
        };
    } finally {
        path.close();
    }
}

async function callHook<T>(action: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    try {
        const value = await abortable(Promise.resolve(action()), signal);
        signal?.throwIfAborted();
        return value;
    } catch (error) {
        signal?.throwIfAborted();
        throw new RunFromError("hook_failed", errorOf(error).message, { cause: error });
    }
}

async function notify(deps: Dependencies, event: AgentEvent, signal?: AbortSignal): Promise<void> {
    // Notification listeners observe the run and cannot hold a cancelled model request open.
    if (event.type === "messageGenerated" && event.result) {
        const { message, usage, ...rest } = event.result;
        event = { ...event, result: { ...rest, message: message.snapshot(), usage: copy(usage) } };
    }
    await abortable(deps.notify(event), signal).catch(() => undefined);
}

function checkResponse(response: ModelResponse, lengthPolicy?: AgentExecutionConfig["lengthPolicy"]): void {
    const message = response.message;
    if (message.role !== Role.Assistant) throw new Error("The model response must be an assistant message");
    if (response.finishReason === "length" && (message.toolCalls.length || lengthPolicy !== "complete"))
        throw new Error("Model output limit reached");
    assertToolCalls(message);
}

function assertToolCalls(message: Message): void {
    const ids = new Set<string>();
    for (const call of message.toolCalls) {
        assert(call.toolCallId.trim() && call.name.trim() && !ids.has(call.toolCallId), "Invalid or duplicate model tool call");
        const args = JSON.parse(call.arguments);
        assert(args && typeof args === "object" && !Array.isArray(args), "Tool arguments must be a JSON object");
        ids.add(call.toolCallId);
    }
}

function partialMessage(response?: ModelResponse): Message | undefined {
    const message = response?.message;
    if (message?.role !== Role.Assistant) return;
    const clean = message.snapshot();
    if (message.parts.some(part => part.type === "tool_call" || part.type === "tool_result"))
        clean.setParts(message.parts.filter(part => part.type !== "tool_call" && part.type !== "tool_result"));
    return clean.isEmpty ? undefined : clean;
}

async function prepareCommit(
    deps: Dependencies, options: RunFromOptions, path: RunFromSession, attempt: Attempt, step: StepRecord, message: Message, partial: boolean,
): Promise<{ generated: Message; context: CommitContext; append?: ContinuationCommitOptions }> {
    const signal = partial && deps.controller.signal.aborted ? undefined : deps.controller.signal;
    const currentEnd = path.snapshot().position!;
    const choose = options.commit;
    const decision = typeof choose === "function" ? await callHook(() => choose({
        source: copy(attempt.source), currentEnd, generated: message.snapshot(), stepIndex: step.index, partial, signal,
    }), signal) : step.index === 0 ? attempt.decision : { mode: "create" } as const;
    assertDestination(path, decision);
    const target = decision.mode === "append" ? path.history().at(-1) : undefined;
    const context: CommitContext = {
        runId: attempt.run.id, stepId: step.id, operation: decision.mode, targetMessageId: target?.id, targetMessage: target?.snapshot(), signal,
    };
    const transformed = await callHook(() => deps.hooks?.beforeCommit?.(message, context), signal);
    const candidate = transformed ?? message;
    if (candidate.role !== Role.Assistant) throw new RunFromError("invalid_commit", "A model commit must be an assistant message");
    const generated = partial ? partialMessage({ message: candidate }) ?? Message.assistant() : candidate;
    try { assertToolCalls(generated); } catch (error) {
        throw new RunFromError("invalid_commit", errorOf(error).message, { cause: error });
    }
    if (!target) return { generated, context };
    const { draft } = prepareContinuation(target, generated);
    const baseline = draft.snapshot();
    const changed = await callHook(() => deps.hooks?.beforeAppend?.(draft, {
        ...context, targetMessage: target.snapshot(), generatedMessage: generated.snapshot(),
    }), signal);
    return { generated, context, append: { draft: changed ?? draft, baseline } };
}

function runStatus(failure?: RunFromError, policy?: AgentExecutionConfig["toolErrorPolicy"]): RunFromResult["status"] {
    if (!failure) return "completed";
    if (failure.code === "tool_failed") return policy === "throw" ? "failed" : "interrupted";
    return ["abort", "timeout", "tool_outcome_unknown", "max_steps"].includes(failure.code) ? "interrupted" : "failed";
}

function pointFor(persistence: RunFromPersistence | undefined, attempt: Attempt | undefined): SavedRunFromPoint | undefined {
    const task = persistence?.stored?.data.tasks.find(item => item.rootRunId === attempt?.point.rootRunId);
    return task?.points.find(point => point.id === task.headPointId && point.runId === attempt?.run.id);
}

export async function executeRunFrom(deps: Dependencies, options: RunFromOptions, store: RunFromStore): Promise<RunFromResult> {
    const { config, requestTimeout } = validateOptions(deps, options);
    const { controller } = deps;
    const signal = controller.signal;
    const externalAbort = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", externalAbort, { once: true });
    if (options.signal?.aborted) externalAbort();
    const timer = config.timeoutMs ? setTimeout(() => controller.abort(new DOMException("Agent runFrom timed out", "TimeoutError")), config.timeoutMs) : undefined;
    let persistence: RunFromPersistence | undefined;
    let attempt: Attempt | undefined;
    let previous: SavedRunFromPoint | undefined;
    let failure: RunFromError | undefined;
    let response: ModelResponse | undefined;
    let message: Message | undefined;
    let unapplied: Message | undefined;
    let unappliedToolResults: Message[] | undefined;
    let savingOutcome = false;
    let stopReason: string | undefined;
    try {
        signal.throwIfAborted();
        persistence = new RunFromPersistence(deps.session, store, controller);
        await persistence.load();
        const saved = persistence.stored?.data;
        let legacyResumeRunId: string | undefined;
        if (options.from.kind === "run") {
            const { runId } = options.from;
            if (deps.legacyResumeRunId === runId && (!saved || !findRunFromTask(saved, runId)))
                legacyResumeRunId = runId;
            else
                previous = chooseRecovery(saved, options.from);
        }
        const initial = persistence.draft(!!options.store);
        attempt = prepareAttempt(initial, options, saved, previous, legacyResumeRunId);
        await persistence.acquire();
        if (previous?.phase === "tools")
            attempt.point.tools = resolveRunFromToolBatch(previous, options.toolResolutions ?? []);
        await persistence.save(initial, tasksWithPoint(persistence.stored?.data.tasks ?? [], attempt.point));
        await notify(deps, { type: "runStarted", runId: attempt.run.id }, signal);
        let modelSteps = 0;
        while (true) {
            let head = pointFor(persistence, attempt)!;
            response = undefined;
            if (head.phase === "tools") {
                const batch = await executeRunFromTools(head, {
                    persistence, signal, executor: deps.toolExecutor, concurrency: config.toolConcurrency,
                    errorPolicy: config.toolErrorPolicy, notify: event => deps.notify(event),
                });
                unappliedToolResults = batch.unpublished.length ? batch.unpublished : undefined;
                if (batch.failure) throw batch.failure;
                signal.throwIfAborted();
                persistence.assertExecutionPath();
                const draft = persistence.draft(true);
                const path = openRunFromRecovery(draft, batch.point);
                const exhausted = !!config.maxSteps && modelSteps >= config.maxSteps;
                let tasks = persistence.stored!.data.tasks;
                try {
                    appendSettledRunFromTools(draft, path, batch.point);
                    head = { ...batch.point, ...captureRunFromPosition(path.snapshot()), id: id("recovery"), phase: "model" };
                    tasks = tasksWithPoint(tasks, head);
                    if (exhausted) draft.trace.updateRun(attempt.run.id, { status: "interrupted", stopReason: "max_steps" });
                    else attempt.step = draft.trace.step(attempt.run.id);
                    if (attempt.pendingInstruction && attempt.step) {
                        const instruction = attempt.pendingInstruction;
                        attempt.turn = saveInstruction(draft, path, instruction, attempt.turn);
                        attempt.pendingInstruction = undefined;
                        head = { ...head, ...captureRunFromPosition(path.snapshot()), id: id("recovery"), stepId: attempt.step.id,
                            tools: [], instructionMessageId: instruction.id };
                        tasks = tasksWithPoint(tasks, head);
                    }
                } finally {
                    path.close();
                }
                savingOutcome = true;
                await persistence.save(draft, tasks);
                savingOutcome = false;
                unappliedToolResults = undefined;
                if (exhausted) throw new RunFromError("max_steps", "Agent reached maxSteps without a final reply");
            }

            const step = attempt.step;
            assert(step, "Expected a prepared model step");
            const draft = persistence.draft(false);
            const path = options.from.kind === "input" && step.index === 0
                ? RunFromSession.open(draft) : openRunFromRecovery(draft, head);
            try {
                if (step.index === 0) assertDestination(path, attempt.decision);
                try {
                    const parts = runFromThinkingParts(attempt.source, path, attempt.turn, options.context);
                    const context = await buildRunFromContext(deps.promptBuilder, attempt.source, path, parts, options.context, attempt.instruction, step.index, signal);
                    const identity = { runId: attempt.run.id, stepId: step.id };
                    await callHook(() => deps.hooks?.beforeRequest?.(context, identity), signal);
                    validateRunFromContext(context);
                    persistence.assertExecutionPath();
                    signal.throwIfAborted();
                    modelSteps++;
                    response = await deps.generator.generate({
                        messages: context.messages, tools: deps.toolExecutor.toolkit.definitions, generation: options.generation, signal, stream: options.stream,
                        requestTimeoutMs: requestTimeout, thinking: { mode: "auto", scope: "tool_call", ...deps.generator.options.thinking, ...deps.thinking, ...options.thinking },
                        identity, onEvent: event => notify(deps, event, signal),
                    });
                    signal.throwIfAborted();
                    checkResponse(response, config.lengthPolicy);
                } catch (error) {
                    response = error instanceof GenerationError ? error.partial : response;
                    failure = runError(error, signal);
                }

                const generated = failure ? partialMessage(response) : response?.message;
                const tools: SavedRunFromTool[] = [];
                let committed: { messageId: string; context: CommitContext } | undefined;
                if (generated) {
                    unapplied = generated.snapshot();
                    persistence.assertExecutionPath();
                    const prepared = await prepareCommit(deps, options, path, attempt, step, generated, !!failure);
                    unapplied = prepared.generated.snapshot();
                    persistence.assertExecutionPath();
                    if (response?.finishReason === "length" && prepared.generated.toolCalls.length)
                        throw new RunFromError("invalid_commit", "A length-limited result cannot commit tool calls");
                    if (!failure || !prepared.generated.isEmpty) {
                        let write: ReturnType<RunFromSession["commit"]>;
                        try {
                            write = path.commit(prepared.generated, { mode: prepared.context.operation }, prepared.append);
                        } catch (error) {
                            if (error instanceof SessionConflictError) throw error;
                            throw new RunFromError("invalid_commit", errorOf(error).message, { cause: error });
                        }
                        const { message: saved, created } = write;
                        committed = { messageId: saved.id, context: prepared.context };
                        for (const item of [saved, ...created.filter(item => item.id !== saved.id)]) {
                            draft.trace.contribute({ messageId: item.id, runId: step.runId, stepId: step.id, revision: item.revision,
                                operation: item.id === saved.id ? prepared.context.operation : "create" });
                        }
                        prepared.generated.toolCalls.forEach((call, ordinal) => tools.push({
                            executionId: id("execution"), runId: step.runId, stepId: step.id, ordinal, toolCallId: call.toolCallId,
                            name: call.name, arguments: call.arguments, progress: { state: "pending" },
                        }));
                    }
                }

                const status = runStatus(failure, config.toolErrorPolicy);
                draft.trace.updateStep(step.id, {
                    status, usage: response?.usage, finishReason: response?.finishReason,
                    messageId: committed?.messageId, error: failure?.message,
                });
                if (!tools.length) {
                    stopReason = failure?.code ?? (response?.finishReason === "length" ? "length" : "final");
                    draft.trace.updateRun(attempt.run.id, { status, stopReason });
                }
                const point: SavedRunFromPoint = {
                    ...head, ...captureRunFromPosition(path.snapshot()), id: id("recovery"), stepId: step.id,
                    phase: tools.length ? "tools" : failure ? "model" : "closed", tools,
                };
                savingOutcome = true;
                await persistence.save(draft, tasksWithPoint(persistence.stored!.data.tasks, point));
                savingOutcome = false;
                unapplied = undefined;
                if (committed) {
                    const published = deps.session.getMessage(committed.messageId);
                    assert(published, "The committed message was not published");
                    message = published;
                    await notify(deps, { type: "messageCommitted", runId: step.runId, stepId: step.id,
                        message: message.snapshot(), operation: committed.context.operation }, signal);
                    await callHook(() => deps.hooks?.afterCommit?.(published, committed.context), signal.aborted ? undefined : signal);
                }
                if (failure) throw failure;
                if (!tools.length) break;
                attempt.step = undefined;
            } finally {
                path.close();
            }
        }
    } catch (error) {
        failure = runError(error, signal);
        const head = pointFor(persistence, attempt);
        const run = persistence?.stored?.data.session.trace.runs.find(item => item.id === head?.runId);
        if (attempt && persistence && head && !savingOutcome && run?.status === "running") {
            try {
                persistence.assertExecutionPath();
                const draft = persistence.draft(true);
                const status = runStatus(failure, config.toolErrorPolicy);
                draft.trace.updateRun(attempt.run.id, { status, stopReason: failure.code });
                const step = draft.trace.records.steps.find(item => item.id === attempt?.step?.id);
                let point = head;
                if (step?.status === "running") {
                    draft.trace.updateStep(step.id, { status, usage: response?.usage, finishReason: response?.finishReason, error: failure.message });
                    point = { ...head, id: id("recovery"), stepId: step.id, tools: [] };
                }
                await persistence.save(draft, tasksWithPoint(persistence.stored!.data.tasks, point));
            } catch {
                // The last confirmed checkpoint remains the recovery source when failure settlement cannot be saved.
            }
        }
    } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", externalAbort);
        try {
            await persistence?.close();
        } catch (error) {
            failure ??= runError(error);
        } finally {
            deps.settled();
        }
    }

    const recovery = pointFor(persistence, attempt);
    if (!attempt || !recovery) {
        const error = failure!;
        throw new RunFromError(error.code, error.message, { recovery: error.recovery ?? previous, tools: error.tools, cause: error.cause });
    }
    const records = persistence!.stored!.data.session.trace;
    const recordedRun = records.runs.find(run => run.id === attempt!.run.id)!;
    const usage = records.steps.filter(step => step.runId === recordedRun.id).reduce((total, step) => ({
        inputTokens: total.inputTokens + (step.usage?.inputTokens ?? 0), outputTokens: total.outputTokens + (step.usage?.outputTokens ?? 0),
        totalTokens: total.totalTokens + (step.usage?.totalTokens ?? 0),
    }), zeroUsage);
    const result: RunFromResult = {
        runId: recordedRun.id, turnId: recordedRun.turnId, recovery: copy(recovery), message, unapplied, unappliedToolResults, usage,
        status: recordedRun.status === "running" ? runStatus(failure, config.toolErrorPolicy) : recordedRun.status,
        stopReason: recordedRun.stopReason ?? failure?.code ?? stopReason ?? "final", error: failure,
    };
    await notify(deps, { type: "runFinished", runId: result.runId, result });
    try {
        await callHook(() => deps.hooks?.afterRun?.(result));
    } catch (error) {
        failure ??= runError(error);
        result.error = failure;
    }
    if (failure) throw new RunFromError(failure.code, failure.message, { result, recovery: result.recovery, tools: failure.tools, cause: failure.cause });
    return result;
}
