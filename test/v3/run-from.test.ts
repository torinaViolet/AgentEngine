import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    Agent, AgentSession, GenerationError, ListSession, MemoryRunFromStore, Message, PromptBuilder, Role,
    RunFromError, Tool, ToolKit, TreeSession, restoreRunFromSaveData,
    type ChatProvider, type RunFromStoredSession, type RunFromStoreWrite, type SessionLike, type TreeSessionData,
} from "../../src";
import { RunFromSession } from "../../src/session/runFromSession";

const usage = { inputTokens: 6, outputTokens: 3, totalTokens: 9 };
const factories = [
    ["tree", () => TreeSession.create("system")],
    ["sequence list", () => ListSession.create({ systemPrompt: "system" })],
    ["turn list", () => ListSession.create({ systemPrompt: "system", candidateUnit: "turn" })],
    ["agent session", () => AgentSession.create({ systemPrompt: "system" })],
] as const;

function position(session: SessionLike) {
    const path = RunFromSession.open(session);
    try { return path.snapshot().position!; } finally { path.close(); }
}

function failure(code: RunFromError["code"], capture?: (error: RunFromError) => void) {
    return (error: unknown) => {
        assert(error instanceof RunFromError);
        assert.equal(error.code, code);
        capture?.(error);
        return true;
    };
}

function textOf(history: readonly Message[]) { return history.map(message => message.text); }

function callMessage(text = "looking up") {
    return Message.assistant([
        { type: "text", text },
        { type: "tool_call", toolCallId: "call-1", name: "lookup", arguments: "{}" },
    ]);
}

describe("runFrom model requests", () => {
    for (const [name, create] of factories) {
        it(`saves an input and finishes a model run in ${name}`, async () => {
            const store = new MemoryRunFromStore();
            const session = create();
            const trace = session.trace;
            const order: string[] = [];
            const provider: ChatProvider = { async generate(request, options) {
                order.push("model");
                assert.deepEqual(textOf(request.messages), ["system", "question"]);
                assert.equal(options.stream, false);
                assert.equal(request.generation?.temperature, 0.2);
                const saved = await store.read(session.id);
                assert.equal(saved?.revision, 1);
                assert.equal(saved.data.session.trace.steps[0].status, "running");
                assert.equal(saved.data.session.messages.at(-1)?.role, Role.User);
                return { message: Message.assistant("answer"), usage };
            } };
            const agent: Agent = new Agent({ model: "test", provider, session, hooks: {
                beforeRequest: () => { order.push("beforeRequest"); },
                afterRun: result => { order.push("afterRun"); assert.equal(agent.isRunning, false); assert.equal(result.status, "completed"); },
            } });
            for (const event of ["runStarted", "messageStarted", "messageGenerated", "messageCommitted", "runFinished"] as const)
                agent.on(event, () => { order.push(event); });
            const result = await agent.runFrom({ from: { kind: "input", input: "question" }, stream: false, generation: { temperature: 0.2 }, store });
            assert.deepEqual(order, ["runStarted", "beforeRequest", "messageStarted", "model", "messageGenerated", "messageCommitted", "runFinished", "afterRun"]);
            assert.equal(result.recovery.phase, "closed");
            assert.equal(result.stopReason, "final");
            assert.deepEqual(result.usage, usage);
            assert.strictEqual(result.message, session.history().at(-1));
            assert.deepEqual(textOf(session.history()), ["system", "question", "answer"]);
            assert.strictEqual(session.trace, trace);
            assert.equal(session.trace.records.runs[0].kind, "chat");
            assert.equal(session.trace.records.steps[0].messageId, result.message?.id);
            assert.equal((await store.read(session.id))?.data.tasks[0].headPointId, result.recovery.id);
            assert.equal(agent.lastRunState, undefined);
            assert.equal(session.isGenerating, false);
            if (session instanceof ListSession) assert.equal(session.rows.length, session.candidateUnit === "sequence" ? 2 : 1);
            await assert.rejects(agent.runFrom({ from: { kind: "run", runId: result.runId }, store }), failure("recovery_closed"));
            assert.equal((await store.read(session.id))?.revision, 2);
        });
    }

    for (const [name, create] of factories) {
        it(`persists a continuation instruction and creates a reply after it in ${name}`, async () => {
            const session = create();
            const user = session.addUser("question");
            const original = session.addMessage(Message.assistant("partial").appendThinking("earlier thought"));
            const selected = position(session);
            const store = new MemoryRunFromStore();
            let instructionId: string | undefined;
            const agent = new Agent({ model: "test", session, provider: { async generate({ messages }) {
                const instruction = messages.at(-1)!;
                instructionId = instruction.id;
                assert.equal(instruction.role, Role.User);
                assert.equal(instruction.text, "Continue with an example.");
                assert.equal(messages.at(-2)?.text, "earlier thought");
                assert.equal(messages.at(-2)?.role, Role.User);
                assert.deepEqual(textOf(session.history()).slice(1), ["question", "partial", "Continue with an example."]);
                const archive = (await store.read(session.id))!.data;
                assert(archive.session.messages.some(message => message.id === instruction.id));
                assert(!archive.session.messages.some(message => message.id === messages.at(-2)?.id));
                assert.deepEqual(archive.session.trace.turns[0].inputMessageIds, [user.id, instruction.id]);
                return { message: Message.assistant("example") };
            } } });
            const result = await agent.runFrom({ from: { kind: "reply", position: selected }, store,
                context: { instruction: "Continue with an example.", persistInstruction: true, replayThinking: { scope: "turn", role: "user" },
                    build({ source, history, draft }) {
                        assert.deepEqual(source.position, selected);
                        assert.equal(history.at(-1)?.text, "Continue with an example.");
                        return draft;
                    } },
            });
            assert.equal(result.message?.text, "example");
            assert.equal(original.text, "partial");
            assert.deepEqual(textOf(session.history()).slice(1), ["question", "partial", "Continue with an example.", "example"]);
            assert.equal(session.history().at(-2)?.id, instructionId);
            assert.equal(result.turnId, session.currentTurnId);
            assert.equal(session.trace.records.turns.length, 1);
        });
    }

    it("validates append before saving an instruction and keeps an empty instruction disabled", async () => {
        const session = TreeSession.create("system");
        session.addUser("question");
        const original = session.addMessage(Message.assistant("original"));
        const store = new MemoryRunFromStore();
        let requests = 0;
        const agent = new Agent({ model: "test", session, provider: { async generate(request) {
            requests++;
            assert.deepEqual(textOf(request.messages), ["system", "question", "original"]);
            return { message: Message.assistant(" more") };
        } } });
        const from = { kind: "reply", position: position(session) } as const;
        await assert.rejects(agent.runFrom({ from, store, context: { persistInstruction: true }, commit: { mode: "append" } }),
            failure("invalid_commit"));
        assert.equal(requests, 0);
        assert.equal(await store.read(session.id), undefined);
        assert.deepEqual(textOf(session.history()), ["system", "question", "original"]);
        const result = await agent.runFrom({ from, store, context: { instruction: "", persistInstruction: true } });
        assert.equal(requests, 1);
        assert.equal(result.message, original);
        assert.equal(original.text, "original more");
    });

    it("continues a reply from a 3.0.3 session export and reports a missing run archive", async () => {
        // Exported from Agent.chat() at cb64c77 with a scripted reply.
        const requestMetadataKeys = ["thinkingSignature", "geminiThinkingSignature", "openaiReasoningItems", "toolName", "name"];
        const messages = [
            { id: "msg-2", role: Role.System, parts: [{ type: "text" as const, text: "system", id: "part-3" }] },
            { id: "msg-4", role: Role.User, parts: [{ type: "text" as const, text: "old question", id: "part-5" }] },
            { id: "msg-10", role: Role.Assistant, parts: [{ type: "text" as const, text: "old reply", id: "part-13" }] },
        ].map(message => ({ ...message, revision: 0, requestRevision: 0, requestMetadataKeys, metadata: {}, tags: [] }));
        const data: TreeSessionData = {
            format: "agent-engine-session", version: 3, type: "tree", id: "session-1", metadata: {}, systemMessageId: "msg-2", messages,
            trace: {
                turns: [{ id: "turn-6", inputMessageIds: ["msg-4"], createdAt: "2026-11-17T01:48:24.743Z" }],
                runs: [{ id: "run-8", kind: "chat", turnId: "turn-6", status: "completed", createdAt: "2026-11-17T01:48:24.745Z", stopReason: "final" }],
                steps: [{ id: "step-9", runId: "run-8", index: 0, status: "completed", messageId: "msg-10" }],
                tools: [], contributions: [{ messageId: "msg-10", revision: 0, runId: "run-8", stepId: "step-9", operation: "create" }],
            },
            structure: { nodes: [
                { id: "node-7", messageId: "msg-4", parentId: null, children: ["node-14"] },
                { id: "node-14", messageId: "msg-10", parentId: "node-7", children: [] },
            ], roots: ["node-7"], cursor: "node-14" },
        };
        const session = TreeSession.fromJSON(data);
        let requests = 0;
        const agent = new Agent({ model: "test", session, provider: { async generate() {
            requests++;
            return { message: Message.assistant(" extended") };
        } } });
        await assert.rejects(agent.runFrom({ from: { kind: "run", runId: "run-8" } }), failure("recovery_missing"));
        assert.equal(requests, 0);
        const result = await agent.runFrom({ from: { kind: "reply", position: { type: "tree", nodeId: "node-14" } } });
        assert.equal(requests, 1);
        assert.equal(result.message?.id, "msg-10");
        assert.equal(result.message?.text, "old reply extended");
        assert.equal(result.turnId, "turn-6");
    });

    it("uses the default reply prompt and publishes a merged object only after storage", async () => {
        const session = TreeSession.create();
        session.addUser("question");
        const original = session.addMessage(Message.assistant("first").appendThinking("earlier thinking"));
        const firstPart = original.parts[0];
        const store = new MemoryRunFromStore();
        let commitNumber = 0;
        original.onChange(() => commitNumber++);
        const agent = new Agent({ model: "test", session, provider: { async generate(request) {
            assert.equal(request.messages.at(-1)?.role, Role.User);
            assert.match(request.messages.at(-1)!.text, /Continue the previous response/);
            assert.equal(request.messages.at(-2)?.role, Role.Assistant);
            assert.equal(request.messages.at(-2)?.text, "earlier thinking");
            assert.equal(original.text, "first");
            return { message: Message.assistant(" second") };
        } }, hooks: {
            beforeCommit(generated, context) {
                assert.equal(context.targetMessage?.id, original.id);
                assert.notStrictEqual(context.targetMessage, original);
                generated.tag("new");
            },
            beforeAppend(draft) { draft.setMeta("business", true); },
            async afterCommit(message) {
                assert.strictEqual(message, original);
                assert.equal(message.text, "first second");
                assert.equal(commitNumber, 1);
                const saved = (await store.read(session.id))!;
                assert.equal(saved.revision, 2);
                assert.deepEqual(saved.data.session.messages.find(item => item.id === original.id), original.toJSON());
            },
        } });
        const result = await agent.runFrom({ from: { kind: "reply", position: position(session) }, store });
        assert.strictEqual(result.message, original);
        assert.equal(original.parts[0].id, firstPart.id);
        assert.equal(original.metadata.business, true);
        assert.equal(session.history().length, 3);
        assert.equal(session.trace.records.contributions.at(-1)?.operation, "append");
    });

    it("replays the selected turn as one temporary User message and supports detached context and commit callbacks", async () => {
        const session = TreeSession.create("system");
        session.addUser("old input");
        session.addMessage(Message.assistant("old answer").appendThinking("outside the turn"));
        const input = session.addUser("current input");
        session.addMessage(callMessage().appendThinking("before the tool"));
        session.addMessage(Message.tool("call-1", "tool result", "lookup"));
        const target = session.addMessage(Message.assistant("original").appendThinking("after the tool"));
        const targetPosition = position(session);
        const builder = new PromptBuilder().use(messages => messages.map(message => {
            if (message.text === "callback draft") message.setText("builder draft");
            return message;
        }));
        const agent = new Agent({ model: "test", session, promptBuilder: builder, provider: { async generate(request) {
            const temporary = request.messages.filter(message => message.hasTag("agent-engine:continue-thinking"));
            assert.equal(temporary.length, 1);
            assert.equal(temporary[0].role, Role.User);
            assert.match(temporary[0].text, /before the tool[\s\S]*after the tool[\s\S]*finish this/);
            assert.doesNotMatch(temporary[0].text, /outside the turn/);
            assert.equal(request.messages.find(message => message.id === input.id)?.text, "builder draft");
            assert.equal(request.messages.find(message => message.role === Role.Tool)?.text, "tool result");
            return { message: Message.assistant("new answer") };
        } } });
        const result = await agent.runFrom({
            from: { kind: "reply", position: targetPosition },
            context: {
                instruction: "finish this", replayThinking: { scope: "turn", role: "user" },
                build({ draft, history, source, thinkingParts, stepIndex }) {
                    assert.equal(stepIndex, 0);
                    assert.deepEqual(source.position, targetPosition);
                    assert.deepEqual(thinkingParts.map(part => part.text), ["before the tool", "after the tool"]);
                    assert.ok(thinkingParts.every(part => part.partId));
                    history.find(message => message.id === input.id)!.setText("history only");
                    draft.messages.find(message => message.id === input.id)!.setText("callback draft");
                    return draft;
                },
            },
            commit({ generated, currentEnd, partial }) {
                assert.equal(partial, false);
                assert.deepEqual(currentEnd, targetPosition);
                generated.setText("callback snapshot only");
                return { mode: "create", at: currentEnd };
            },
        });
        assert.equal(result.message?.text, "new answer");
        assert.equal(input.text, "current input");
        assert.equal(target.text, "original");
        assert.equal(session.history().some(message => message.hasTag("agent-engine:temporary")), false);
    });

    it("checks tool pairs after beforeRequest has transformed the model context", async () => {
        const session = TreeSession.create();
        session.addUser("question");
        session.addMessage(callMessage());
        session.addMessage(Message.tool("call-1", "result"));
        session.addMessage(Message.assistant("reply"));
        let calls = 0;
        const agent = new Agent({ model: "test", session, provider: { async generate() { calls++; return { message: Message.assistant("unexpected") }; } },
            hooks: { beforeRequest(context) { context.messages = context.messages.filter(message => message.role !== Role.Tool); } } });
        await assert.rejects(agent.runFrom({ from: { kind: "reply", position: position(session) } }), failure("invalid_context", error => {
            assert.equal(error.result?.status, "failed");
            assert.equal(error.recovery?.phase, "model");
        }));
        assert.equal(calls, 0);
        assert.equal(session.history().at(-1)?.text, "reply");
    });

    it("anchors turn replay to the latest occurrence of a reused user message", async () => {
        const session = TreeSession.create();
        const sharedInput = session.addUser("question");
        session.addMessage(Message.assistant("previous answer").appendThinking("previous thinking"));
        session.addMessage(sharedInput);
        session.addMessage(Message.assistant("current answer").appendThinking("current thinking"));
        const agent = new Agent({ model: "test", session, provider: { async generate(request) {
            assert.match(request.messages.at(-1)!.text, /current thinking/);
            assert.doesNotMatch(request.messages.at(-1)!.text, /previous thinking/);
            return { message: Message.assistant(" completed") };
        } } });
        await agent.runFrom({ from: { kind: "reply", position: position(session) }, context: { replayThinking: { scope: "turn", role: "user" } } });
    });

    it("validates fixed write decisions and scope before sending a request or saving a run", async () => {
        const session = ListSession.create();
        session.addUser("question");
        const shared = session.addMessage(Message.assistant("shared"));
        const rowId = session.rows.at(-1)!.id;
        session.addCandidate(rowId, [shared]);
        const anchor = position(session);
        const store = new MemoryRunFromStore();
        const before = session.toJSON();
        let calls = 0;
        const agent = new Agent({ model: "test", session, provider: { async generate() { calls++; return { message: Message.assistant("ok") }; } } });
        await assert.rejects(agent.runFrom({ from: { kind: "reply", position: anchor }, store }), failure("invalid_commit"));
        await assert.rejects(agent.runFrom({ from: { kind: "input", input: "should not be saved" }, execution: { maxSteps: -1 }, store }), failure("invalid_options"));
        await assert.rejects(agent.runFrom({ from: { kind: "input", input: Message.assistant("invalid") }, store }), failure("invalid_options"));
        assert.deepEqual(session.toJSON(), before);
        assert.equal(await store.read(session.id), undefined);
        assert.equal(calls, 0);
        const result = await agent.runFrom({ from: { kind: "reply", position: anchor }, commit: { mode: "create" }, store });
        assert.equal(result.message?.text, "ok");
        assert.equal(shared.text, "shared");
    });

    it("forks from an older model step and preserves the old suffix", async () => {
        const session = TreeSession.create("system");
        const agent = new Agent({ model: "test", session, provider: { async generate(request) {
            return { message: Message.assistant(textOf(request.messages).includes("second question") ? "second answer" : "first answer") };
        } } });
        const first = await agent.runFrom({ from: { kind: "input", input: "first question" } });
        const second = await agent.runFrom({ from: { kind: "input", input: "second question" } });
        const fork = await agent.runFrom({ from: { kind: "run", runId: first.runId, afterStepId: first.recovery.stepId, fork: true } });
        assert.equal(fork.recovery.rootRunId, fork.runId);
        assert.equal(fork.turnId, first.turnId);
        assert.equal(session.trace.records.runs.at(-1)?.resumedFrom, first.runId);
        assert.equal(session.history().some(message => message.text === "second question"), false);
        assert.equal(session.getMessage(second.message!.id)?.text, "second answer");
        assert.equal(session.nodeFor(fork.message!.id)?.parentId, session.nodeFor(first.message!.id)?.id);
    });

    it("blocks a historical step fork when later messages contain an executed tool result", async () => {
        const session = TreeSession.create();
        let requests = 0;
        const agent = new Agent({ model: "test", session, provider: { async generate() {
            requests++;
            return { message: Message.assistant("answer") };
        } } });
        const first = await agent.runFrom({ from: { kind: "input", input: "question" } });
        session.addMessage(callMessage());
        session.addMessage(Message.tool("call-1", "effect recorded"));
        const before = session.toJSON();
        await assert.rejects(agent.runFrom({ from: { kind: "run", runId: first.runId, afterStepId: first.recovery.stepId, fork: true } }),
            failure("later_tool_activity"));
        assert.deepEqual(session.toJSON(), before);
        assert.equal(requests, 1);
    });
});

describe("runFrom durability and failures", () => {
    it("saves a usable partial and its usage, then resumes with a new Agent and the same Turn", async () => {
        const session = AgentSession.create({ systemPrompt: "system" });
        const store = new MemoryRunFromStore();
        const callbacks: string[] = [];
        const agent = new Agent({ model: "test", session, provider: { async generate() {
            throw new GenerationError(new Error("stream ended"), { message: callMessage("partial").appendThinking("draft thinking"), usage });
        } }, hooks: { afterCommit(message) { callbacks.push(message.text); } } });
        let runId = "";
        let turnId: string | undefined;
        await assert.rejects(agent.runFrom({ from: { kind: "input", input: "question" }, store }), failure("generation_failed", error => {
            const result = error.result!;
            runId = result.runId;
            turnId = result.turnId;
            assert.equal(result.recovery.phase, "model");
            assert.deepEqual(result.usage, usage);
            assert.equal(result.message?.text, "partial");
            assert.equal(result.message?.toolCalls.length, 0);
            assert.equal(result.message?.thinking, "draft thinking");
        }));
        assert.deepEqual(callbacks, ["partial"]);
        const restored = restoreRunFromSaveData((await store.read(session.id))!.data).session;
        const newAgent = new Agent({ model: "test", session: restored, provider: { async generate(request) {
            assert.deepEqual(textOf(request.messages.slice(0, -1)), ["system", "question", "partial"]);
            assert.match(request.messages.at(-1)!.text, /Continue the interrupted task/);
            return { message: Message.assistant("finished") };
        } } });
        const resumed = await newAgent.runFrom({ from: { kind: "run", runId }, store });
        assert.equal(resumed.turnId, turnId);
        assert.equal(resumed.recovery.rootRunId, runId);
        assert.equal(restored.trace.records.runs.at(-1)?.resumedFrom, runId);
        assert.equal(restored.trace.records.turns.length, 1);
        assert.deepEqual(textOf(restored.history()), ["system", "question", "partial", "finished"]);
        assert.equal(resumed.usage.totalTokens, 0);
    });

    it("retains an aborted reply with the commit callback and snapshot hooks", async () => {
        const session = TreeSession.create();
        const target = session.addMessage(Message.assistant("original"));
        let after = false;
        const agent = new Agent({ model: "test", session, provider: { async generate(_request, _options, emit) {
            await emit?.({ type: "textDelta", delta: " retained", snapshot: " retained" });
            return new Promise(() => {});
        } }, hooks: { afterCommit() { after = true; } } });
        agent.on("textDelta", () => { agent.abort(); });
        await assert.rejects(agent.runFrom({ from: { kind: "reply", position: position(session) }, commit(input) {
            assert.equal(input.partial, true);
            assert.equal(input.signal, undefined);
            return { mode: "append" };
        } }), failure("abort", error => {
            assert.equal(error.result?.status, "interrupted");
            assert.strictEqual(error.result?.message, target);
            assert.equal(target.text, "original retained");
        }));
        assert.equal(after, true);
        assert.equal(agent.isRunning, false);
    });

    it("applies request timeout precedence and preserves emitted text", async () => {
        const session = TreeSession.create();
        const agent = new Agent({ model: "test", session, requestTimeoutMs: 5000, provider: { async generate(_request, _options, emit) {
            await emit?.({ type: "textDelta", delta: "slow", snapshot: "slow" });
            return new Promise(() => {});
        } } });
        await assert.rejects(agent.runFrom({ from: { kind: "input", input: "question" }, requestTimeoutMs: 20 }), failure("timeout", error => {
            assert.equal(error.result?.message?.text, "slow");
            assert.equal(error.result?.stopReason, "timeout");
            assert.equal(error.recovery?.phase, "model");
        }));
        assert.equal(session.isGenerating, false);
    });

    it("lets total timeout interrupt a stalled notification and releases the legacy entry", async () => {
        const session = TreeSession.create();
        let calls = 0;
        const agent = new Agent({ model: "test", session, provider: { async generate() { calls++; return { message: Message.assistant("answer") }; } } });
        const on = agent.on("runStarted", () => new Promise(() => {}));
        await assert.rejects(agent.runFrom({ from: { kind: "input", input: "question" }, execution: { timeoutMs: 25 } }), failure("timeout"));
        on();
        assert.equal(calls, 0);
        assert.equal(session.isGenerating, false);
        await agent.chat("legacy");
        assert.equal(agent.lastRunState?.message?.text, "answer");
    });

    it("shares the session guard with legacy generation and recovers after cancellation", { timeout: 3000 }, async () => {
        const session = TreeSession.create();
        let entered!: () => void;
        const modelStarted = new Promise<void>(resolve => { entered = resolve; });
        const agent = new Agent({ model: "test", session, provider: { async generate() {
            entered();
            return new Promise(() => {});
        } } });
        const other = new Agent({ model: "test", session, provider: { async generate() { return { message: Message.assistant("legacy answer") }; } } });
        const pending = agent.runFrom({ from: { kind: "input", input: "question" } });
        const finished = assert.rejects(pending, failure("abort"));
        await modelStarted;
        await assert.rejects(other.chat("busy"), /active run/);
        await assert.rejects(other.runFrom({ from: { kind: "input", input: "busy" } }), failure("session_busy"));
        assert.equal(agent.abort(), true);
        await finished;
        await other.chat("free again");
        assert.deepEqual(textOf(session.history()), ["", "question", "free again", "legacy answer"]);
    });

    it("retains a finite prompt injection when its detached transform is cancelled", { timeout: 3000 }, async () => {
        let entered!: () => void;
        let resume!: () => void;
        const started = new Promise<void>(resolve => { entered = resolve; });
        const gate = new Promise<void>(resolve => { resume = resolve; });
        const builder = new PromptBuilder();
        builder.injectSystem("one-use context", { life: 1 });
        let builds = 0;
        builder.use(async messages => {
            if (++builds === 1) {
                entered();
                await gate;
            }
            return messages;
        });
        const agent = new Agent({ model: "test", mode: "tree", promptBuilder: builder, provider: { async generate(request) {
            assert.equal(request.messages[0].text, "one-use context");
            return { message: Message.assistant("answer") };
        } } });
        const failed = assert.rejects(agent.runFrom({ from: { kind: "input", input: "aborted" } }), failure("abort"));
        await started;
        agent.abort();
        await failed;
        resume();
        await agent.runFrom({ from: { kind: "input", input: "later" } });
    });

    it("cancels a pending claim and releases ownership if an adapter grants it late", { timeout: 3000 }, async () => {
        let requested!: () => void;
        let allow!: () => void;
        let released!: () => void;
        const asking = new Promise<void>(resolve => { requested = resolve; });
        const gate = new Promise<void>(resolve => { allow = resolve; });
        const done = new Promise<void>(resolve => { released = resolve; });
        class DelayedStore extends MemoryRunFromStore {
            override async acquire(...args: Parameters<MemoryRunFromStore["acquire"]>) {
                requested();
                await gate;
                return super.acquire(...args);
            }
            override async release(...args: Parameters<MemoryRunFromStore["release"]>) {
                await super.release(...args);
                released();
            }
        }
        const store = new DelayedStore();
        const session = TreeSession.create();
        const agent = new Agent({ model: "test", session, provider: { async generate() { throw new Error("unexpected model call"); } } });
        const failed = assert.rejects(agent.runFrom({ from: { kind: "input", input: "aborted" }, store }), failure("abort"));
        await asking;
        agent.abort();
        await failed;
        assert.equal(session.isGenerating, false);
        allow();
        await done;
        assert.equal(await store.read(session.id), undefined);
        assert.deepEqual(textOf(session.history()), [""]);
        await store.release(await store.acquire(session.id, null));
    });

    it("never schedules truncated tool calls", async () => {
        let invoked = 0;
        const toolkit = new ToolKit().add(new Tool({ name: "lookup", description: "lookup", parameters: { type: "object" }, execute: () => { invoked++; } }));
        const truncated = new Agent({ model: "test", mode: "tree", toolkit, provider: { async generate() {
            return { message: callMessage("truncated"), finishReason: "length" };
        } } });
        await assert.rejects(truncated.runFrom({ from: { kind: "input", input: "cut" }, execution: { lengthPolicy: "complete" } }),
            failure("generation_failed", error => {
                assert.equal(error.recovery?.phase, "model");
                assert.equal(error.result?.message?.text, "truncated");
                assert.equal(error.result?.message?.toolCalls.length, 0);
            }));
        assert.equal(invoked, 0);
    });

    it("honors lengthPolicy for a plain reply", async () => {
        const agent = new Agent({ model: "test", mode: "tree", provider: { async generate() {
            return { message: Message.assistant("cut"), finishReason: "length" };
        } } });
        const result = await agent.runFrom({ from: { kind: "input", input: "question" }, execution: { lengthPolicy: "complete" } });
        assert.equal(result.status, "completed");
        assert.equal(result.stopReason, "length");
        assert.equal(result.recovery.phase, "closed");
    });

    it("fails an unconfirmed output write with an unapplied message and no live publication", async () => {
        class FailingStore extends MemoryRunFromStore {
            override async write(request: RunFromStoreWrite) {
                if (request.expectedRevision === 1) throw new Error("disk write failed");
                return super.write(request);
            }
        }
        const store = new FailingStore();
        const session = TreeSession.create();
        const original = session.addMessage(Message.assistant("old"));
        const agent = new Agent({ model: "test", session, provider: { async generate() { return { message: Message.assistant(" new") }; } } });
        await assert.rejects(agent.runFrom({ from: { kind: "reply", position: position(session) }, store }), failure("storage_failed", error => {
            assert.equal(error.result?.unapplied?.text, " new");
            assert.equal(error.recovery?.phase, "model");
        }));
        assert.equal(original.text, "old");
        assert.equal((await store.read(session.id))?.revision, 1);
    });

    it("confirms a lost write response without duplicating a reply", async () => {
        class LostResponse extends MemoryRunFromStore {
            override async write(request: RunFromStoreWrite): Promise<RunFromStoredSession> {
                await super.write(request);
                throw new Error("lost write response");
            }
        }
        const store = new LostResponse();
        const session = TreeSession.create();
        const agent = new Agent({ model: "test", session, provider: { async generate() { return { message: Message.assistant("answer") }; } } });
        const result = await agent.runFrom({ from: { kind: "input", input: "question" }, store });
        assert.equal(result.message?.text, "answer");
        assert.equal((await store.read(session.id))?.revision, 2);
        assert.deepEqual(textOf(session.history()), ["", "question", "answer"]);
    });

    it("rebases a metadata-only version race and retains concurrent live annotations", async () => {
        const session = TreeSession.create();
        const original = session.addMessage(Message.assistant("old"));
        let raced = false;
        class ConcurrentBusinessStore extends MemoryRunFromStore {
            override async write(request: RunFromStoreWrite) {
                if (request.expectedRevision === 1 && !raced) {
                    raced = true;
                    const current = (await this.read(session.id))!;
                    current.data.session.metadata = { fromStore: true };
                    await super.write({ ...request, writeId: "business-write", data: current.data });
                    original.setMeta("late", true);
                }
                return super.write(request);
            }
        }
        const store = new ConcurrentBusinessStore();
        const agent = new Agent({ model: "test", session, provider: { async generate() { return { message: Message.assistant(" new") }; } },
            hooks: { beforeAppend(draft) { draft.setMeta("planned", true); } } });
        const result = await agent.runFrom({ from: { kind: "reply", position: position(session) }, store });
        assert.strictEqual(result.message, original);
        assert.equal(original.text, "old new");
        assert.deepEqual(original.metadata, { late: true, planned: true });
        assert.equal(session.metadata.fromStore, true);
        assert.equal((await store.read(session.id))?.revision, 3);
    });

    it("preserves a concurrent edit if the durable result arrived before local publication", async () => {
        const session = TreeSession.create("old system");
        class EditDuringWrite extends MemoryRunFromStore {
            override async write(request: RunFromStoreWrite) {
                const result = await super.write(request);
                if (result.revision === 2) session.systemPrompt = "edited system";
                return result;
            }
        }
        const store = new EditDuringWrite();
        const agent = new Agent({ model: "test", session, provider: { async generate() { return { message: Message.assistant("saved answer") }; } } });
        await assert.rejects(agent.runFrom({ from: { kind: "input", input: "question" }, store }), failure("session_conflict", error => {
            assert.equal(error.recovery?.phase, "closed");
            assert.equal(error.result?.unapplied?.text, "saved answer");
        }));
        assert.deepEqual(textOf(session.history()), ["edited system", "question"]);
        assert.equal((await store.read(session.id))?.revision, 2);
    });
});
