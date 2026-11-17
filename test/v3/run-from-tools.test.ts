import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    Agent, AgentSession, ListSession, MemoryRunFromStore, Message, Role, RunFromError, Tool, ToolKit, TreeSession, restoreRunFromSaveData,
    type ApprovalRequest, type ChatProvider, type RunFromLease, type RunFromResult, type RunFromSaveData, type RunFromStoreWrite, type ToolContext,
} from "../../src";

const usage = { inputTokens: 2, outputTokens: 3, totalTokens: 5 };

function calls(...keys: string[]): Message {
    return Message.assistant(keys.map((key, index) => ({
        type: "tool_call", toolCallId: `call-${index}`, name: "lookup", arguments: JSON.stringify({ key }),
    })));
}

function lookup(execute: (key: string, context: ToolContext) => unknown) {
    return new ToolKit().add(Tool.define<{ key: string }>({
        name: "lookup", description: "Read a named value",
        parameters: { type: "object", required: ["key"], properties: { key: { type: "string" } } },
        execute: ({ key }, context) => execute(key, context),
    }));
}

function head(data: RunFromSaveData) {
    const task = data.tasks.at(-1)!;
    const point = task.points.find(point => point.id === task.headPointId);
    assert(point);
    return point;
}

function states(data: RunFromSaveData) {
    return head(data).tools.map(tool => tool.progress.state);
}

function results(messages: readonly Message[]) {
    return messages.filter(message => message.role === Role.Tool).map(message => message.text);
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(done => { resolve = done; });
    return { promise, resolve };
}

async function stopped(promise: Promise<RunFromResult>, code: RunFromError["code"]): Promise<RunFromError> {
    try {
        await promise;
    } catch (error) {
        assert(error instanceof RunFromError);
        assert.equal(error.code, code, error.message);
        return error;
    }
    return assert.fail(`Expected runFrom to stop with ${code}`);
}

describe("runFrom tool batches", () => {
    const sessions = [
        ["tree", () => TreeSession.create("system")],
        ["sequence list", () => ListSession.create({ candidateUnit: "sequence" })],
        ["turn list", () => ListSession.create({ candidateUnit: "turn" })],
        ["agent session", () => AgentSession.create()],
    ] as const;

    for (const [name, create] of sessions) {
        it(`checks the start journal and completes multiple batches in ${name}`, async () => {
            const session = create();
            const store = new MemoryRunFromStore();
            const invoked: string[] = [];
            const contexts: ToolContext[] = [];
            const toolkit = lookup(async (key, context) => {
                invoked.push(key);
                contexts.push(context);
                const point = head((await store.read(session.id))!.data);
                const tool = point.tools.find(item => item.executionId === context.toolExecutionId);
                assert(tool?.progress.state === "started" && tool.progress.leaseToken);
                assert.equal(tool.stepId, context.stepId);
                assert.equal(tool.runId, context.runId);
                if (key === "b") assert.equal(point.tools[0].progress.state, "settled");
                return key.toUpperCase();
            });
            const requests: string[][] = [];
            const provider: ChatProvider = { async generate(request) {
                requests.push(results(request.messages));
                const message = requests.length === 1 ? calls("a", "b") : requests.length === 2 ? calls("c") : Message.assistant("done");
                return { message, usage };
            } };
            const stepIndices: number[] = [];
            const commitIndices: number[] = [];
            const events: string[] = [];
            const agent = new Agent({ model: "test", session, toolkit, provider });
            for (const event of ["runStarted", "messageCommitted", "runFinished"] as const)
                agent.on(event, () => { events.push(event); });
            const result = await agent.runFrom({
                from: { kind: "input", input: "Read all three values" }, store,
                context: { instruction: "only on the first request", build({ draft, stepIndex }) {
                    stepIndices.push(stepIndex);
                    assert.equal(draft.messages.some(message => message.text === "only on the first request"), stepIndex === 0);
                    return draft;
                } },
                commit({ stepIndex }) { commitIndices.push(stepIndex); return { mode: "create" }; },
            });
            assert.equal(result.message?.text, "done");
            assert.equal(result.recovery.phase, "closed");
            assert.deepEqual(result.usage, { inputTokens: 6, outputTokens: 9, totalTokens: 15 });
            assert.deepEqual(requests, [[], ["A", "B"], ["A", "B", "C"]]);
            assert.deepEqual(stepIndices, [0, 1, 2]);
            assert.deepEqual(commitIndices, stepIndices);
            assert.deepEqual(events, ["runStarted", "messageCommitted", "messageCommitted", "messageCommitted", "runFinished"]);
            assert.deepEqual(invoked, ["a", "b", "c"]);
            assert.equal(new Set(contexts.map(context => context.toolExecutionId)).size, 3);
            assert.equal(contexts[0].toolCallId, contexts[2].toolCallId);
            assert.notEqual(contexts[0].stepId, contexts[2].stepId);
            const trace = session.trace.records;
            assert.deepEqual(trace.steps.map(step => [step.index, step.status]), [[0, "completed"], [1, "completed"], [2, "completed"]]);
            assert.deepEqual(trace.tools.map(tool => [tool.id, tool.stepId, tool.runId]),
                contexts.map(context => [context.toolExecutionId, context.stepId, result.runId]));
            assert.deepEqual(trace.tools.map(tool => session.getMessage(tool.resultMessageId!)?.text), ["A", "B", "C"]);
            assert.equal(agent.lastRunState, undefined);
            const earlier = await stopped(agent.runFrom({ from: { kind: "run", runId: result.runId, afterStepId: trace.steps[0].id, fork: true }, store }),
                "later_tool_activity");
            assert.deepEqual(earlier.tools?.map(tool => tool.executionId), [contexts[2].toolExecutionId]);
            assert.equal(requests.length, 3);
        });
    }

    it("appends the first reply while sending the separate tool carrier and results to the next step", async () => {
        const session = AgentSession.create();
        session.addUser("question");
        const original = session.addMessage(Message.assistant("partial").appendThinking("original thinking"));
        const row = session.rows.at(-1)!;
        const candidate = row.candidates.find(candidate => candidate.id === row.selectedCandidateId)!;
        let requests = 0;
        const response = Message.assistant([
            { type: "text", text: " more" }, { type: "thinking", text: "lookup thinking" }, ...calls("a").toolCalls,
        ]);
        const agent = new Agent({ model: "test", session, toolkit: lookup(key => key), provider: { async generate(request) {
            if (++requests === 1) return { message: response };
            const carrier = request.messages.find(message => message.toolCalls.length);
            assert.deepEqual(carrier?.parts.map(part => part.type), ["thinking", "tool_call"]);
            assert.deepEqual(results(request.messages), ["a"]);
            assert(!request.messages.some(message => message.text === "Continue the previous response without repeating it."));
            return { message: Message.assistant("final") };
        } } });
        const result = await agent.runFrom({
            from: { kind: "reply", position: { type: "agent", rowId: row.id, candidateId: candidate.id,
                messageId: original.id, messageIndex: candidate.messageIds.indexOf(original.id) } },
            commit: { mode: "append" },
            context: { build({ draft, thinkingParts }) {
                assert.deepEqual(thinkingParts.map(part => part.text), ["original thinking"]);
                return draft;
            } },
        });
        assert.equal(requests, 2);
        assert.equal(original.text, "partial more");
        assert.equal(original.toolCalls.length, 0);
        assert.equal(result.message?.text, "final");
        assert.notEqual(result.message?.id, original.id);
    });

    it("saves each parallel result as it finishes and publishes in original order", { timeout: 3000 }, async t => {
        const store = new MemoryRunFromStore();
        const session = TreeSession.create();
        const entered = deferred<void>();
        const laterSaved = deferred<void>();
        const gates = { a: deferred<string>(), b: deferred<string>() };
        let started = 0;
        const toolkit = lookup(key => {
            if (++started === 2) entered.resolve();
            return gates[key as "a" | "b"].promise;
        });
        let requests = 0;
        const agent = new Agent({ model: "test", session, toolkit, provider: { async generate(request) {
            if (++requests === 1) return { message: calls("a", "b") };
            assert.deepEqual(results(request.messages), ["first", "second"]);
            return { message: Message.assistant("done") };
        } } });
        t.after(() => { agent.abort(); });
        agent.on("toolUpdated", event => {
            if (event.type === "toolUpdated" && event.record.status === "completed" && event.record.toolCallId === "call-1") laterSaved.resolve();
        });
        const running = agent.runFrom({ from: { kind: "input", input: "question" }, store, execution: { toolConcurrency: "parallel" } });
        const finishedEarly = running.then(() => assert.fail("The batch should still have an outstanding result"));
        await Promise.race([entered.promise, finishedEarly]);
        gates.b.resolve("second");
        await Promise.race([laterSaved.promise, finishedEarly]);
        assert.deepEqual(states((await store.read(session.id))!.data), ["started", "settled"]);
        assert.deepEqual(results(session.history()), []);
        assert.equal(requests, 1);
        gates.a.resolve("first");
        await running;
        assert.deepEqual(results(session.history()), ["first", "second"]);
    });

    it("reopens an interrupted manual approval when a new Agent resumes", async () => {
        const store = new MemoryRunFromStore();
        const session = TreeSession.create();
        const invoked: string[] = [];
        const toolkit = lookup((key, context) => { invoked.push(context.toolExecutionId); return key; });
        const initial = new Agent({ model: "test", session, toolkit, tools: { approval: "manual" },
            provider: { async generate() { return { message: calls("a") }; } } });
        const waitingObserver = deferred<void>();
        initial.toolExecutor.on("approvalRequired", () => waitingObserver.promise);
        const requests: ApprovalRequest[] = [];
        initial.on("approvalRequired", event => {
            if (event.type === "approvalRequired") {
                requests.push(event.request);
                initial.abort();
            }
        });
        const interrupted = await stopped(initial.runFrom({ from: { kind: "input", input: "question" }, store,
            execution: { timeoutMs: 2000 } }), "abort");
        const before = (await store.read(session.id))!;
        assert.deepEqual(states(before.data), ["pending"]);
        assert.deepEqual(initial.pendingApprovals, []);
        assert.deepEqual(invoked, []);
        const restored = restoreRunFromSaveData(before.data).session;
        const next = new Agent({ model: "test", session: restored, toolkit, tools: { approval: "manual" },
            provider: { async generate(request) {
                assert.deepEqual(results(request.messages), ["a"]);
                return { message: Message.assistant("done"), usage };
            } } });
        next.on("approvalRequired", event => {
            if (event.type === "approvalRequired") {
                requests.push(event.request);
                next.approve(event.request.approvalId);
            }
        });
        const runId = interrupted.result!.runId;
        const result = await next.runFrom({ from: { kind: "run", runId }, store, execution: { timeoutMs: 2000 } });
        assert.equal(requests.length, 2);
        assert.notEqual(requests[0].approvalId, requests[1].approvalId);
        assert.equal(requests[0].toolExecutionId, requests[1].toolExecutionId);
        assert.deepEqual(invoked, [requests[0].toolExecutionId]);
        assert.deepEqual(next.pendingApprovals, []);
        const trace = restored.trace.records;
        assert.equal(trace.runs.at(-1)?.resumedFrom, runId);
        assert.equal(trace.tools[0].runId, runId);
        assert.equal(trace.tools[0].stepId, trace.steps[0].id);
        assert.equal(trace.steps.at(-1)?.runId, result.runId);
        assert.equal(trace.steps.at(-1)?.index, 0);
        assert.equal(result.turnId, interrupted.result?.turnId);
        assert.deepEqual(result.usage, usage);
    });

    it("settles an approval timeout without executing a tool", async () => {
        const session = TreeSession.create();
        let requests = 0;
        let callsMade = 0;
        const agent = new Agent({ model: "test", session, toolkit: lookup(() => { callsMade++; }),
            tools: { approval: "manual", approvalTimeoutMs: 10 },
            provider: { async generate(request) {
                if (++requests === 1) return { message: calls("a") };
                assert.deepEqual(results(request.messages).map(value => JSON.parse(value)), [{ error: "Approval timed out", rejected: true }]);
                return { message: Message.assistant("done") };
            } } });
        const never = deferred<void>();
        agent.on("approvalRequired", () => never.promise);
        await agent.runFrom({ from: { kind: "input", input: "question" }, execution: { timeoutMs: 2000 } });
        assert.equal(callsMade, 0);
        assert.deepEqual(agent.pendingApprovals, []);
        assert.equal(session.trace.records.tools[0].status, "rejected");
    });
});

describe("runFrom tool recovery", () => {
    it("keeps known results and runs only pending calls after the missing result is recorded", async () => {
        const store = new MemoryRunFromStore();
        const session = TreeSession.create();
        const invoked: string[] = [];
        const toolkit = lookup(key => {
            invoked.push(key);
            if (key === "b") throw new Error("The remote outcome is unavailable");
            return key.toUpperCase();
        });
        const initial = new Agent({ model: "test", session, toolkit,
            provider: { async generate() { return { message: calls("a", "b", "c") }; } } });
        const interrupted = await stopped(initial.runFrom({ from: { kind: "input", input: "question" }, store }), "tool_outcome_unknown");
        const saved = (await store.read(session.id))!;
        const point = head(saved.data);
        const [, unknown, pending] = point.tools;
        assert.deepEqual(states(saved.data), ["settled", "unknown", "pending"]);
        assert.deepEqual(interrupted.tools?.map(tool => tool.executionId), [unknown.executionId]);
        assert.deepEqual(results(interrupted.result!.unappliedToolResults!), ["A"]);
        assert.deepEqual(results(session.history()), []);
        const restored = restoreRunFromSaveData(saved.data).session;
        let requests = 0;
        const next = new Agent({ model: "test", session: restored, toolkit, provider: { async generate(request) {
            requests++;
            assert.deepEqual(results(request.messages), ["A", '{"value":"verified B"}', "C"]);
            return { message: Message.assistant("done") };
        } } });
        const resume = { from: { kind: "run", runId: interrupted.result!.runId } as const, store };
        const blocked = await stopped(next.runFrom(resume), "tool_outcome_unknown");
        assert.equal(blocked.result, undefined);
        assert.equal(blocked.recovery?.id, point.id);
        assert.deepEqual(blocked.tools?.map(tool => tool.executionId), [unknown.executionId]);
        await stopped(next.runFrom({ ...resume, toolResolutions: [{ executionId: pending.executionId, action: "retry" }] }),
            "invalid_tool_resolution");
        await stopped(next.runFrom({ ...resume, toolResolutions: [
            { executionId: unknown.executionId, action: "retry" }, { executionId: unknown.executionId, action: "retry" },
        ] }), "invalid_tool_resolution");
        await stopped(next.runFrom({ ...resume, toolResolutions: [
            { executionId: unknown.executionId, action: "record", status: "completed", value: NaN },
        ] }), "invalid_tool_resolution");
        assert.equal((await store.read(session.id))!.revision, saved.revision);
        assert.equal(requests, 0);
        assert.deepEqual(invoked, ["a", "b"]);
        const result = await next.runFrom({ ...resume, toolResolutions: [
            { executionId: unknown.executionId, action: "record", status: "completed", value: { value: "verified B" } },
        ] });
        assert.equal(result.message?.text, "done");
        assert.deepEqual(invoked, ["a", "b", "c"]);
        const original = restored.trace.records.tools;
        assert.deepEqual(original.map(tool => [tool.id, tool.runId, tool.stepId]),
            point.tools.map(tool => [tool.executionId, tool.runId, tool.stepId]));
        assert.equal(original[0].resultMessageId, point.tools[0].progress.state === "settled" ? point.tools[0].progress.result.id : undefined);
        assert.equal(requests, 1);
    });

    it("requires a decision for every unknown tool before saving any of the decisions", { timeout: 3000 }, async t => {
        const store = new MemoryRunFromStore();
        const session = TreeSession.create();
        const entered = deferred<void>();
        let invocations = 0;
        const toolkit = lookup(async () => {
            if (++invocations === 2) entered.resolve();
            await entered.promise;
            throw new Error("Unknown");
        });
        const agent = new Agent({ model: "test", session, toolkit, provider: {
            async generate() { return { message: calls("a", "b") }; },
        } });
        t.after(() => { agent.abort(); });
        const failure = await stopped(agent.runFrom({ from: { kind: "input", input: "question" }, store,
            execution: { toolConcurrency: "parallel" } }), "tool_outcome_unknown");
        const saved = (await store.read(session.id))!;
        const [first, second] = head(saved.data).tools;
        assert.deepEqual(states(saved.data), ["unknown", "unknown"]);
        const blocked = await stopped(agent.runFrom({
            from: { kind: "run", runId: failure.result!.runId }, store,
            toolResolutions: [{ executionId: first.executionId, action: "record", status: "rejected", value: "verified rejection" }],
        }), "tool_outcome_unknown");
        assert.deepEqual(blocked.tools?.map(tool => tool.executionId), [second.executionId]);
        assert.equal((await store.read(session.id))!.revision, saved.revision);
        assert.equal(invocations, 2);
    });

    for (const retry of ["approve", "reject", "unavailable"] as const) {
        it(`reconciles an explicit retry with the current tool and approval policy (${retry})`, async () => {
            const session = TreeSession.create();
            const store = new MemoryRunFromStore();
            const invocations: string[] = [];
            const receipts = new Map<string, string>();
            let effects = 0;
            const dispatch = (context: ToolContext) => {
                invocations.push(context.toolExecutionId);
                if (!receipts.has(context.toolExecutionId)) {
                    effects++;
                    receipts.set(context.toolExecutionId, "accepted");
                }
                return receipts.get(context.toolExecutionId);
            };
            const previous = new Agent({ model: "test", session, toolkit: lookup((_key, context) => {
                dispatch(context);
                throw new Error("Connection lost after dispatch");
            }), provider: { async generate() { return { message: calls("a") }; } } });
            const interrupted = await stopped(previous.runFrom({ from: { kind: "input", input: "question" }, store }), "tool_outcome_unknown");
            const executionId = interrupted.tools![0].executionId;
            const approvals: ApprovalRequest[] = [];
            const newToolkit = lookup((_key, context) => dispatch(context));
            if (retry === "unavailable") newToolkit.disable("lookup");
            const next = new Agent({ model: "test", session, toolkit: newToolkit, tools: { approval: "manual" },
                provider: { async generate(request) {
                    const [result] = results(request.messages);
                    if (retry === "approve") assert.equal(result, "accepted");
                    else assert.match(result, retry === "reject" ? /Current approval declined/ : /Unavailable tool/);
                    return { message: Message.assistant("done") };
                } } });
            next.on("approvalRequired", event => {
                if (event.type !== "approvalRequired") return;
                approvals.push(event.request);
                if (retry === "approve") next.approve(event.request.approvalId);
                else next.reject(event.request.approvalId, "Current approval declined");
            });
            await next.runFrom({
                from: { kind: "run", runId: interrupted.result!.runId }, store,
                toolResolutions: [{ executionId, action: "retry" }], execution: { timeoutMs: 2000 },
            });
            assert.deepEqual(approvals.map(approval => approval.toolExecutionId), retry === "unavailable" ? [] : [executionId]);
            assert.deepEqual(invocations, retry === "approve" ? [executionId, executionId] : [executionId]);
            assert.equal(effects, 1);
            const [tool] = session.trace.records.tools;
            assert.equal(tool.id, executionId);
            assert.equal(tool.status, retry === "approve" ? "completed" : retry === "reject" ? "rejected" : "failed");
        });
    }

    it("keeps a confirmed result with the original branch when the user switches during execution", async () => {
        const session = TreeSession.create();
        session.addUser("branch B");
        const branchB = session.cursorNodeId;
        session.select(null);
        const store = new MemoryRunFromStore();
        const invocations: string[] = [];
        const toolkit = lookup(key => {
            invocations.push(key);
            if (key === "a") session.select(branchB);
            return key.toUpperCase();
        });
        let requests = 0;
        const agent = new Agent({ model: "test", session, toolkit, provider: { async generate(request) {
            if (++requests === 1) return { message: calls("a", "b") };
            assert.deepEqual(results(request.messages), ["A", "B"]);
            return { message: Message.assistant("done") };
        } } });
        const conflict = await stopped(agent.runFrom({ from: { kind: "input", input: "branch A" }, store }), "session_conflict");
        const orig = conflict.recovery!.position;
        assert(orig.type === "tree");
        assert.equal(session.cursorNodeId, branchB);
        assert.deepEqual(session.history().map(message => message.text), ["", "branch B"]);
        assert.deepEqual(conflict.result!.unappliedToolResults?.map(message => message.text), ["A"]);
        const saved = (await store.read(session.id))!;
        assert.deepEqual(states(saved.data), ["settled", "pending"]);
        assert.deepEqual(invocations, ["a"]);
        const resume = { from: { kind: "run", runId: conflict.result!.runId } as const, store };
        await stopped(agent.runFrom(resume), "session_conflict");
        assert.equal(requests, 1);
        assert.equal((await store.read(session.id))!.revision, saved.revision);
        session.select(orig.nodeId);
        const result = await agent.runFrom(resume);
        assert.equal(result.message?.text, "done");
        assert.deepEqual(invocations, ["a", "b"]);
        assert.deepEqual(results(session.history()), ["A", "B"]);
    });
});

describe("runFrom tool execution boundaries", () => {
    it("never invokes a tool when its started write fails", async () => {
        class FailingStart extends MemoryRunFromStore {
            fail = true;
            override async write(input: RunFromStoreWrite) {
                if (this.fail && states(input.data).includes("started")) throw new Error("Started write failed");
                return super.write(input);
            }
        }
        const store = new FailingStart();
        const session = TreeSession.create();
        let callsMade = 0;
        let requests = 0;
        const agent = new Agent({ model: "test", session, toolkit: lookup(() => { callsMade++; return "success"; }),
            provider: { async generate() { return { message: ++requests === 1 ? calls("a") : Message.assistant("done") }; } } });
        const failure = await stopped(agent.runFrom({ from: { kind: "input", input: "question" }, store }), "storage_failed");
        assert.equal(callsMade, 0);
        assert.equal(failure.recovery?.phase, "tools");
        assert.deepEqual(states((await store.read(session.id))!.data), ["pending"]);
        store.fail = false;
        await agent.runFrom({ from: { kind: "run", runId: failure.result!.runId }, store });
        assert.equal(callsMade, 1);
        assert.equal(requests, 2);
    });

    it("confirms lost responses on both the started and settled writes", async () => {
        class LostAcknowledgements extends MemoryRunFromStore {
            lost = new Set<string>();
            override async write(input: RunFromStoreWrite) {
                const saved = await super.write(input);
                const point = head(input.data);
                const state = point.phase === "tools" ? point.tools[0].progress.state : undefined;
                if (state && state !== "pending" && !this.lost.has(state)) {
                    this.lost.add(state);
                    throw new Error("Write acknowledgement lost");
                }
                return saved;
            }
        }
        const store = new LostAcknowledgements();
        const session = TreeSession.create();
        let callsMade = 0;
        let requests = 0;
        const agent = new Agent({ model: "test", session, toolkit: lookup(() => { callsMade++; return "success"; }),
            provider: { async generate(request) {
                if (++requests === 1) return { message: calls("a") };
                assert.deepEqual(results(request.messages), ["success"]);
                return { message: Message.assistant("done") };
            } } });
        await agent.runFrom({ from: { kind: "input", input: "question" }, store });
        assert.deepEqual([...store.lost], ["started", "settled"]);
        assert.equal(callsMade, 1);
        assert.equal(session.trace.records.tools.length, 1);
    });

    it("preserves persisted and live annotations when the result journal rebases", async () => {
        const session = TreeSession.create();
        class AnnotationStore extends MemoryRunFromStore {
            raced = false;
            override async write(input: RunFromStoreWrite) {
                const point = head(input.data);
                if (!this.raced && point.phase === "tools" && states(input.data).includes("settled")) {
                    this.raced = true;
                    const current = (await this.read(session.id))!;
                    current.data.session.metadata = { reviewed: true };
                    await super.write({ ...input, writeId: "application-annotation", data: current.data });
                    session.setMeta("displayed", true);
                }
                return super.write(input);
            }
        }
        const store = new AnnotationStore();
        let requests = 0;
        const agent = new Agent({ model: "test", session, toolkit: lookup(key => key),
            provider: { async generate() { return { message: ++requests === 1 ? calls("a") : Message.assistant("done") }; } } });
        await agent.runFrom({ from: { kind: "input", input: "question" }, store });
        assert.equal(store.raced, true);
        assert.deepEqual(session.metadata, { reviewed: true, displayed: true });
        assert.deepEqual((await store.read(session.id))!.data.session.metadata, session.metadata);
    });

    it("returns a started entry to pending if a final guard prevents invocation", async () => {
        const store = new MemoryRunFromStore();
        const session = TreeSession.create();
        let callsMade = 0;
        let requests = 0;
        const toolkit = lookup(() => { callsMade++; return "success"; });
        const agent = new Agent({ model: "test", session, toolkit,
            provider: { async generate() { return { message: ++requests === 1 ? calls("a") : Message.assistant("done") }; } } });
        const disable = agent.on("toolUpdated", async event => {
            if (event.type !== "toolUpdated" || event.record.status !== "running") return;
            if (states((await store.read(session.id))!.data)[0] === "started") toolkit.disable("lookup");
        });
        const failure = await stopped(agent.runFrom({ from: { kind: "input", input: "question" }, store }), "tool_failed");
        assert.equal(callsMade, 0);
        assert.equal(toolkit.isEnabled("lookup"), false);
        assert.deepEqual(states((await store.read(session.id))!.data), ["pending"]);
        disable();
        toolkit.enable("lookup");
        await agent.runFrom({ from: { kind: "run", runId: failure.result!.runId }, store });
        assert.equal(callsMade, 1);
    });

    it("fences a crashed owner and resumes its archived started entry only after reconciliation", async () => {
        let now = Date.now();
        class UnavailableAfterStart extends MemoryRunFromStore {
            unavailable = false;
            override async write(input: RunFromStoreWrite) {
                if (this.unavailable) throw new Error("Lost access after dispatch");
                const saved = await super.write(input);
                if (states(saved.data).includes("started")) this.unavailable = true;
                return saved;
            }
            override async release(lease: RunFromLease) {
                if (!this.unavailable) await super.release(lease);
            }
        }
        const store = new UnavailableAfterStart({ now: () => now, leaseMs: 60_000 });
        const session = TreeSession.create();
        let callsMade = 0;
        const toolkit = lookup(() => { callsMade++; return "recorded externally"; });
        const agent = new Agent({ model: "test", session, toolkit, provider: {
            async generate() { return { message: calls("a") }; },
        } });
        const failure = await stopped(agent.runFrom({ from: { kind: "input", input: "question" }, store }), "storage_failed");
        assert.deepEqual(failure.result?.unappliedToolResults?.map(message => message.text), ["recorded externally"]);
        const saved = (await store.read(session.id))!;
        assert.deepEqual(states(saved.data), ["started"]);
        const restored = restoreRunFromSaveData(saved.data).session;
        const next = new Agent({ model: "test", session: restored, toolkit, provider: { async generate(request) {
            assert.deepEqual(results(request.messages), ["result verified by application"]);
            return { message: Message.assistant("done") };
        } } });
        const runId = failure.result!.runId;
        const resume = { from: { kind: "run", runId } as const, store };
        await stopped(next.runFrom(resume), "session_busy");
        now += 60_001;
        store.unavailable = false;
        const blocked = await stopped(next.runFrom(resume), "tool_outcome_unknown");
        assert.equal((await store.read(session.id))!.revision, saved.revision);
        const executionId = head(saved.data).tools[0].executionId;
        assert.equal(blocked.tools?.[0].executionId, executionId);
        await next.runFrom({ ...resume, toolResolutions: [
            { executionId, action: "record", status: "failed", value: "result verified by application" },
        ] });
        assert.equal(callsMade, 1);
        assert.equal(restored.trace.records.runs[0].status, "interrupted");
        assert.equal(restored.trace.records.runs[1].resumedFrom, runId);
        assert.equal(restored.trace.records.tools[0].id, executionId);
        assert.equal(restored.trace.records.tools[0].status, "failed");
    });

    it("marks a timed-out started tool unknown and preserves an earlier settled result", async () => {
        const store = new MemoryRunFromStore();
        const session = TreeSession.create();
        const never = deferred<string>();
        const invoked: string[] = [];
        const agent = new Agent({ model: "test", session, toolkit: lookup(key => {
            invoked.push(key);
            return key === "b" ? never.promise : key.toUpperCase();
        }), provider: { async generate() { return { message: calls("a", "b", "c") }; } } });
        const error = await stopped(agent.runFrom({ from: { kind: "input", input: "question" }, store,
            execution: { timeoutMs: 300 } }), "timeout");
        assert.deepEqual(invoked, ["a", "b"]);
        assert.deepEqual(states((await store.read(session.id))!.data), ["settled", "unknown", "pending"]);
        assert.equal(error.result?.status, "interrupted");
        assert.deepEqual(error.result?.unappliedToolResults?.map(message => message.text), ["A"]);
    });

    for (const policy of ["return", "pause", "throw"] as const) {
        it(`applies ${policy} to a known parameter failure and preserves pending calls`, async () => {
            const store = new MemoryRunFromStore();
            const session = TreeSession.create();
            const toolkitRuns: string[] = [];
            const toolkit = lookup(key => { toolkitRuns.push(key); return key.toUpperCase(); });
            const batch = Message.assistant([
                { type: "tool_call", toolCallId: "invalid", name: "lookup", arguments: "{}" },
                ...calls("b").toolCalls,
            ]);
            let requests = 0;
            const agent = new Agent({ model: "test", session, toolkit, provider: { async generate(request) {
                if (++requests === 1) return { message: batch };
                const [failure, second] = results(request.messages);
                assert.match(failure, /required property/);
                assert.equal(second, "B");
                return { message: Message.assistant("done") };
            } } });
            const run = agent.runFrom({ from: { kind: "input", input: "question" }, store, execution: { toolErrorPolicy: policy } });
            if (policy === "return") await run;
            else {
                const failure = await stopped(run, "tool_failed");
                assert.equal(failure.result?.status, policy === "pause" ? "interrupted" : "failed");
                assert.deepEqual(states((await store.read(session.id))!.data), ["settled", "pending"]);
                assert.deepEqual(toolkitRuns, []);
                assert.equal(requests, 1);
                await agent.runFrom({ from: { kind: "run", runId: failure.result!.runId }, store, execution: { toolErrorPolicy: policy } });
            }
            assert.equal(requests, 2);
            assert.deepEqual(toolkitRuns, ["b"]);
            assert.deepEqual(session.trace.records.tools.map(tool => tool.status), ["failed", "completed"]);
        });
    }

    it("settles a last-step batch and resumes from the resulting model point with a fresh budget", async () => {
        const store = new MemoryRunFromStore();
        const session = TreeSession.create();
        let requests = 0;
        let invoked = 0;
        const agent = new Agent({ model: "test", session, toolkit: lookup(key => { invoked++; return key; }),
            provider: { async generate(request) {
                if (++requests === 1) return { message: calls("a"), usage };
                assert.deepEqual(results(request.messages), ["a"]);
                return { message: Message.assistant("done"), usage };
            } } });
        const error = await stopped(agent.runFrom({ from: { kind: "input", input: "question" }, store, execution: { maxSteps: 1 } }),
            "max_steps");
        assert.equal(error.recovery?.phase, "model");
        assert.equal(error.result?.status, "interrupted");
        assert.equal(requests, 1);
        assert.equal(invoked, 1);
        assert.deepEqual(results(session.history()), ["a"]);
        assert.deepEqual(error.result?.usage, usage);
        assert.equal(session.trace.records.steps.length, 1);
        const run = await agent.runFrom({ from: { kind: "run", runId: error.result!.runId, afterStepId: error.recovery?.stepId },
            store, execution: { maxSteps: 1 } });
        assert.deepEqual(run.usage, usage);
        assert.equal(run.message?.text, "done");
        assert.equal(invoked, 1);
        assert.equal(requests, 2);
    });
});
