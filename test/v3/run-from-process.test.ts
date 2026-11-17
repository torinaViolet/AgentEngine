import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { Message, Role, TreeSession, restoreRunFromSaveData, type RunFromLease, type RunFromToolResolution } from "../../src";
import {
    headPoint, usage, workerEvents, workerStore, type WorkerMessage, type WorkerRequest,
} from "./fixtures/run-from-worker";

function startWorker(directory: string, request: WorkerRequest) {
    const worker = fork(join(__dirname, "fixtures", "run-from-worker.js"), [directory], {
        stdio: ["ignore", "ignore", "pipe", "ipc"], execArgv: [],
    });
    let stderr = "";
    worker.stderr!.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const exit = once(worker, "close").then(([code, signal]) => ({ code, signal }));
    const receive = (): Promise<WorkerMessage> => Promise.race([
        once(worker, "message").then(([message]) => message as WorkerMessage),
        exit.then(({ code, signal }) => assert.fail(`Worker exited before its next message (${code ?? signal})\n${stderr}`)),
    ]);
    const first = receive();
    worker.send(request);
    return { worker, exit, first, receive, diagnostics: () => stderr };
}

type Worker = ReturnType<typeof startWorker>;

async function paused(child: Worker, at: NonNullable<WorkerRequest["pause"]>["at"]) {
    const message = await child.first;
    assert(message.type === "paused", JSON.stringify(message));
    assert.equal(message.at, at);
    assert.equal(message.pid, child.worker.pid);
    return message;
}

async function kill(child: Worker) {
    assert.equal(child.worker.exitCode, null);
    assert(child.worker.kill("SIGKILL"));
    assert.deepEqual(await child.exit, { code: null, signal: "SIGKILL" }, child.diagnostics());
}

async function finish(child: Worker, message = child.first) {
    const result = await message;
    assert(result.type !== "paused", JSON.stringify(result));
    assert.deepEqual(await child.exit, { code: 0, signal: null }, child.diagnostics());
    assert.equal(result.pid, child.worker.pid);
    return result;
}

function releasePause(child: Worker) {
    const next = child.receive();
    child.worker.send("continue");
    return finish(child, next);
}

function fixture(t: TestContext) {
    const directory = mkdtempSync(join(__dirname, "run-from-process-"));
    const clock = join(directory, "clock");
    writeFileSync(clock, String(Date.now()));
    const children: Worker[] = [];
    t.after(async () => {
        for (const child of children) {
            if (child.worker.exitCode === null && child.worker.signalCode === null && !child.worker.killed) child.worker.kill("SIGKILL");
        }
        await Promise.allSettled(children.map(child => child.exit));
        for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
        rmdirSync(directory);
    });
    return {
        directory, store: workerStore(directory),
        advanceClock(to: number) { writeFileSync(clock, String(to)); },
        lease() {
            const { lease } = JSON.parse(readFileSync(join(directory, "checkpoint.json"), "utf8")) as { lease?: RunFromLease };
            assert(lease, "Missing active lease");
            return lease;
        },
        start(request: WorkerRequest) {
            const child = startWorker(directory, request);
            children.push(child);
            return child;
        },
        events: () => workerEvents(directory),
    };
}

function requests(f: ReturnType<typeof fixture>, pid?: number) {
    return f.events().flatMap(event => event.type === "request" && (pid === undefined || event.pid === pid)
        ? [event.messages.map(message => Message.fromJSON(message))] : []);
}

function operations(f: ReturnType<typeof fixture>, type: "invoked" | "effect") {
    return f.events().flatMap(event => event.type === type ? [[event.key, event.executionId]] : []);
}

function assertResumeRequest(history: Message[], expected: string[]) {
    assert.deepEqual(history.slice(0, -1).map(message => message.text), expected);
    assert.equal(history.at(-1)?.role, Role.User);
    assert.match(history.at(-1)?.text ?? "", /Continue the interrupted task/);
}

describe("runFrom after process termination", () => {
    const models: { description: string; replies: WorkerRequest["replies"]; pause: NonNullable<WorkerRequest["pause"]>; history: string[] }[] = [
        { description: "the first model request", replies: [], pause: { at: "request", value: 0 }, history: ["system", "test task"] },
        { description: "a committed partial reply", replies: [{ text: "saved partial", partial: true }],
            pause: { at: "commit" }, history: ["system", "test task", "saved partial"] },
        { description: "the model checkpoint after a completed tool batch", replies: [{ tools: ["finished"] }],
            pause: { at: "request", value: 1 }, history: ["system", "test task", "", "FINISHED"] },
    ];
    for (const scenario of models) {
        it(`resumes from ${scenario.description}`, { timeout: 15_000 }, async t => {
            const f = fixture(t);
            const first = f.start({ replies: scenario.replies, pause: scenario.pause });
            const { sessionId } = await paused(first, scenario.pause.at);
            const saved = (await f.store.read(sessionId))!;
            const point = headPoint(saved.data);
            assert.equal(point.phase, "model");
            const originalTrace = saved.data.session.trace;
            assert.equal(originalTrace.turns.length, 1);
            if (scenario.pause.at === "commit") {
                assert.equal(originalTrace.steps[0].status, "interrupted");
                assert.deepEqual(originalTrace.steps[0].usage, usage);
            } else {
                assert.equal(originalTrace.steps.at(-1)?.status, "running");
            }
            await kill(first);
            f.advanceClock(f.lease().expiresAt);
            const result = await finish(f.start({ sessionId, runId: point.runId, replies: [{ text: "finished in new process" }] }));
            assert(result.type === "completed", JSON.stringify(result));
            const [request, ...rest] = requests(f, result.pid);
            assert.deepEqual(rest, []);
            assertResumeRequest(request, scenario.history);
            if (scenario.pause.at === "commit")
                assert(request[2].parts.some(part => part.type === "thinking" && part.text === "saved thought"));
            assert.equal(operations(f, "invoked").length, scenario.pause.value === 1 ? 1 : 0);
            const final = (await f.store.read(sessionId))!;
            assert.equal(final.revision, saved.revision + 2);
            assert.equal(headPoint(final.data).phase, "closed");
            const { trace } = final.data.session;
            assert.equal(trace.runs[0].status, "interrupted");
            assert.equal(trace.runs[1].resumedFrom, point.runId);
            assert.equal(trace.runs[1].turnId, point.turnId);
            assert.equal(trace.steps[originalTrace.steps.length - 1].status, "interrupted");
            assert.equal(trace.steps.at(-1)?.runId, result.runId);
            assert.deepEqual(trace.steps.at(-1)?.usage, usage);
            assert.equal(final.data.session.messages.filter(message => message.role === Role.User).length, 1);
        });
    }

    it("starts a fresh approval for a pending tool after the approval process is killed", { timeout: 15_000 }, async t => {
        const f = fixture(t);
        const first = f.start({ replies: [{ tools: ["approval"] }], manualApproval: true, pause: { at: "approval" } });
        const { sessionId } = await paused(first, "approval");
        const point = headPoint((await f.store.read(sessionId))!.data);
        assert.equal(point.phase, "tools");
        assert.equal(point.tools[0].progress.state, "pending");
        assert.deepEqual(operations(f, "invoked"), []);
        await kill(first);
        f.advanceClock(f.lease().expiresAt);
        const result = await finish(f.start({ sessionId, runId: point.runId, manualApproval: true, replies: [{ text: "done" }] }));
        assert(result.type === "completed", JSON.stringify(result));
        const approvals = f.events().flatMap(event => event.type === "approval" ? [event.request] : []);
        assert.equal(approvals.length, 2);
        assert.notEqual(approvals[0].approvalId, approvals[1].approvalId);
        assert.deepEqual(approvals.map(item => item.toolExecutionId), [point.tools[0].executionId, point.tools[0].executionId]);
        assert.deepEqual(operations(f, "invoked"), [["approval", point.tools[0].executionId]]);
        assertResumeRequest(requests(f, result.pid)[0], ["system", "test task", "", "APPROVAL"]);
    });

    it("saves a continuation instruction after a recovered tool batch and reuses it after another crash", { timeout: 15_000 }, async t => {
        const f = fixture(t);
        const first = f.start({ replies: [{ tools: ["lookup"] }], manualApproval: true, pause: { at: "approval" } });
        const { sessionId } = await paused(first, "approval");
        const original = headPoint((await f.store.read(sessionId))!.data);
        await kill(first);
        f.advanceClock(f.lease().expiresAt);
        const instruction = "Use the receipt in the reply.";
        const resume = { sessionId, runId: original.runId };
        const second = f.start({ ...resume, replies: [], context: { instruction, persistInstruction: true }, pause: { at: "request", value: 0 } });
        const resumed = await paused(second, "request");
        const saved = (await f.store.read(sessionId))!.data;
        const point = headPoint(saved);
        assert.equal(point.phase, "model");
        assert(saved.tasks[0].points.some(item => item.phase === "model" && item.stepId === original.stepId && item.tools.length === 1));
        const [history] = requests(f, resumed.pid);
        const prompt = history.at(-1)!;
        assert.equal(prompt.role, Role.User);
        assert.equal(prompt.id, point.instructionMessageId);
        assert.deepEqual(history.map(message => message.text), ["system", "test task", "", "LOOKUP", instruction]);
        assert.deepEqual(saved.session.trace.turns[0].inputMessageIds, [history[1].id, prompt.id]);
        await kill(second);
        f.advanceClock(f.lease().expiresAt);

        const result = await finish(f.start({ ...resume, replies: [{ text: "done" }] }));
        assert(result.type === "completed", JSON.stringify(result));
        const [restartedHistory] = requests(f, result.pid);
        assert.deepEqual(restartedHistory.map(message => message.id), history.map(message => message.id));
        const persisted = restoreRunFromSaveData((await f.store.read(sessionId))!.data).session.history();
        assert.deepEqual(persisted.map(message => message.text), ["system", "test task", "", "LOOKUP", instruction, "done"]);
        assert.deepEqual(operations(f, "invoked"), [["lookup", original.tools[0].executionId]]);
    });

    for (const action of ["record", "retry"] as const) {
        it(`reconciles a half-executed batch after a forced exit using ${action}`, { timeout: 15_000 }, async t => {
            const f = fixture(t);
            const first = f.start({ replies: [{ tools: ["completed", "uncertain", "pending"] }], pause: { at: "effect", value: "uncertain" } });
            const { sessionId } = await paused(first, "effect");
            const saved = (await f.store.read(sessionId))!;
            const point = headPoint(saved.data);
            const [completed, uncertain, pending] = point.tools;
            assert.deepEqual(point.tools.map(tool => tool.progress.state), ["settled", "started", "pending"]);
            const oldLease = f.lease();
            assert.deepEqual(uncertain.progress, { state: "started", leaseToken: oldLease.token });
            assert.deepEqual(operations(f, "effect"), [["completed", completed.executionId], ["uncertain", uncertain.executionId]]);
            await kill(first);

            const resume = { sessionId, runId: point.runId, replies: [] };
            f.advanceClock(oldLease.expiresAt - 1);
            const busy = await finish(f.start(resume));
            assert(busy.type === "rejected" && busy.code === "session_busy", JSON.stringify(busy));
            f.advanceClock(oldLease.expiresAt);
            const blocked = await finish(f.start(resume));
            assert(blocked.type === "rejected" && blocked.code === "tool_outcome_unknown", JSON.stringify(blocked));
            assert.deepEqual(blocked.toolIds, [uncertain.executionId]);
            assert.equal(blocked.recovery?.id, point.id);
            assert.equal(requests(f).length, 1);
            assert.deepEqual(await f.store.read(sessionId), saved);

            const resolution: RunFromToolResolution = action === "retry" ? { action, executionId: uncertain.executionId } : {
                action, status: "completed", executionId: uncertain.executionId,
                value: readFileSync(join(f.directory, `${uncertain.executionId}.receipt`), "utf8"),
            };
            const finished = await finish(f.start({
                ...resume, replies: [{ text: "continued" }], toolResolutions: [resolution],
                loseAcknowledgements: action === "retry" ? ["started", "settled"] : [],
            }));
            assert(finished.type === "completed", JSON.stringify(finished));
            const [history] = requests(f, finished.pid);
            assertResumeRequest(history, ["system", "test task", "", "COMPLETED", "UNCERTAIN", "PENDING"]);
            assert.deepEqual(history.filter(message => message.role === Role.Tool).map(message => message.parts[0]).map(part =>
                part.type === "tool_result" && part.toolCallId), point.tools.map(tool => tool.toolCallId));
            assert.deepEqual(operations(f, "invoked"), [
                ["completed", completed.executionId], ["uncertain", uncertain.executionId],
                ...(action === "retry" ? [["uncertain", uncertain.executionId]] : []), ["pending", pending.executionId],
            ]);
            assert.deepEqual(operations(f, "effect"), [
                ["completed", completed.executionId], ["uncertain", uncertain.executionId], ["pending", pending.executionId],
            ]);
            const done = (await f.store.read(sessionId))!;
            const lost = f.events().flatMap(event => event.type === "lost_ack" ? [[event.stage, event.revision, event.writeId]] as const : []);
            assert.deepEqual(lost.map(([stage, revision]) => [stage, revision]),
                action === "retry" ? [["started", saved.revision + 2], ["settled", saved.revision + 3]] : []);
            assert.equal(new Set(lost.map(([, , writeId]) => writeId)).size, lost.length);
            assert.equal(done.revision, saved.revision + (action === "retry" ? 7 : 5));
            assert.deepEqual(done.data.session.trace.tools.map(tool => [tool.id, tool.runId, tool.stepId, tool.status]),
                point.tools.map(tool => [tool.executionId, tool.runId, tool.stepId, "completed"]));
            assert.equal(done.data.session.trace.runs[1].resumedFrom, point.runId);
            assert.equal(headPoint(done.data).phase, "closed");
        });
    }

    it("rejects a different saved branch and applies the journal when the original branch is reselected", { timeout: 15_000 }, async t => {
        const f = fixture(t);
        const first = f.start({
            replies: [{ tools: ["first", "second"] }], otherBranch: true, switchBranchDuringTool: "first",
            pause: { at: "result", value: "call-0" },
        });
        const { sessionId, cursor: other } = await paused(first, "result");
        const saved = (await f.store.read(sessionId))!;
        const point = headPoint(saved.data);
        assert(point.position.type === "tree" && other && other !== point.position.nodeId);
        const originalNode = point.position.nodeId;
        assert.deepEqual(point.tools.map(tool => tool.progress.state), ["settled", "pending"]);
        await kill(first);
        f.advanceClock(f.lease().expiresAt);

        const select = async (nodeId: string, writeId: string) => {
            const current = (await f.store.read(sessionId))!;
            const session = restoreRunFromSaveData(current.data).session;
            assert(session instanceof TreeSession);
            session.select(nodeId);
            const lease = await f.store.acquire(sessionId, current.revision);
            try {
                await f.store.write({ lease, expectedRevision: current.revision, writeId,
                    data: { ...current.data, session: session.toJSON() } });
            } finally {
                await f.store.release(lease);
            }
        };
        await select(other, "select-alternate-branch");
        const branchB = await f.store.read(sessionId);
        const source = { sessionId, runId: point.runId };
        const blocked = await finish(f.start({ ...source, replies: [] }));
        assert(blocked.type === "rejected" && blocked.code === "session_conflict", JSON.stringify(blocked));
        assert.deepEqual(blocked.recovery?.position, point.position);
        assert.deepEqual(await f.store.read(sessionId), branchB);
        assert.deepEqual(operations(f, "invoked").map(([key]) => key), ["first"]);
        assert.equal(requests(f).length, 1);

        await select(originalNode, "select-original-branch");
        const result = await finish(f.start({ ...source, replies: [{ text: "done" }] }));
        assert(result.type === "completed", JSON.stringify(result));
        assertResumeRequest(requests(f, result.pid)[0], ["system", "test task", "", "FIRST", "SECOND"]);
        assert.deepEqual(operations(f, "invoked").map(([key]) => key), ["first", "second"]);
        const final = restoreRunFromSaveData((await f.store.read(sessionId))!.data).session;
        assert(final instanceof TreeSession);
        assert(final.nodes.some(node => node.id === originalNode && node.children.length > 0));
        final.select(other);
        assert.deepEqual(final.history().map(message => message.text), ["system", "alternate branch"]);
    });

    it("detects a closed checkpoint after the process dies before receiving the final write response", { timeout: 15_000 }, async t => {
        const f = fixture(t);
        const first = f.start({ replies: [{ text: "already durable" }], pause: { at: "write", value: "closed" } });
        const { sessionId } = await paused(first, "write");
        const saved = (await f.store.read(sessionId))!;
        const point = headPoint(saved.data);
        assert.equal(point.phase, "closed");
        assert.equal(f.events().some(event => event.type === "committed"), false);
        assert.equal(restoreRunFromSaveData(saved.data).session.history().at(-1)?.text, "already durable");
        await kill(first);
        f.advanceClock(f.lease().expiresAt);
        const result = await finish(f.start({ sessionId, runId: point.runId, replies: [] }));
        assert(result.type === "rejected" && result.code === "recovery_closed", JSON.stringify(result));
        assert.equal(result.recovery?.id, point.id);
        assert.deepEqual(await f.store.read(sessionId), saved);
        assert.equal(requests(f).length, 1);
        assert.deepEqual(operations(f, "invoked"), []);
    });

    it("fences a live old worker after expiry while a successor owns the lease", { timeout: 15_000 }, async t => {
        const f = fixture(t);
        const first = f.start({ replies: [{ tools: ["fenced"] }], pause: { at: "write", value: "started" } });
        const { sessionId } = await paused(first, "write");
        const saved = (await f.store.read(sessionId))!;
        const point = headPoint(saved.data);
        const executionId = point.tools[0].executionId;
        assert.deepEqual(operations(f, "invoked"), []);
        const oldLease = f.lease();
        f.advanceClock(oldLease.expiresAt);

        const next = f.start({ sessionId, runId: point.runId, replies: [{ text: "new owner" }],
            toolResolutions: [{ action: "retry", executionId }], pause: { at: "request", value: 0 } });
        await paused(next, "request");
        const newLease = f.lease();
        assert.notEqual(newLease.token, oldLease.token);
        const successor = (await f.store.read(sessionId))!;
        const lost = await releasePause(first);
        assert(lost.type === "rejected" && lost.code === "storage_failed", JSON.stringify(lost));
        assert.deepEqual(await f.store.read(sessionId), successor);
        assert.equal(f.lease().token, newLease.token);
        await assert.rejects(f.store.renew(oldLease), { code: "lease_lost" });
        await assert.rejects(f.store.write({
            data: saved.data, lease: oldLease, expectedRevision: successor.revision, writeId: "expired-owner-write",
        }), { code: "lease_lost" });
        const competing = await finish(f.start({ sessionId, runId: point.runId, replies: [] }));
        assert(competing.type === "rejected" && competing.code === "session_busy", JSON.stringify(competing));

        const finished = await releasePause(next);
        assert(finished.type === "completed", JSON.stringify(finished));
        assert.deepEqual(operations(f, "invoked"), [["fenced", executionId]]);
        assert.deepEqual(operations(f, "effect"), [["fenced", executionId]]);
        assert.equal(requests(f).length, 2);
        assert.equal(headPoint((await f.store.read(sessionId))!.data).phase, "closed");
    });
});
