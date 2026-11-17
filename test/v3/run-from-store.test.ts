import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AgentSession, ListSession, Message, SessionConflictError, TreeSession } from "../../src";
import {
    captureRunFromPosition, findRunFromRecovery, InvalidRunFromRecoveryError, openRunFromRecovery, restoreRunFromSaveData,
    runFromRequestFingerprint, validateRunFromSaveData, type RunFromSaveData, type SavedRunFromPoint,
} from "../../src/agent/runFromRecovery";
import { MemoryRunFromStore, validateRunFromStoredSession } from "../../src/agent/runFromStore";
import { RunFromSession, type RunFromSessionOptions, type RunFromSessionSnapshot } from "../../src/session/runFromSession";
import { fileRunFromStore } from "./fixtures/run-from-file-store";

function jsonCopy<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T;
}

function capture(session: TreeSession | ListSession, options?: RunFromSessionOptions) {
    const path = RunFromSession.open(session, options);
    try {
        return path.snapshot();
    } finally {
        path.close();
    }
}

function modelSave(session: TreeSession | ListSession = TreeSession.create("system")) {
    session.addUser("question");
    const run = session.trace.run("chat", session.currentTurnId);
    const point: SavedRunFromPoint = {
        id: "model-point",
        rootRunId: run.id,
        runId: run.id,
        turnId: run.turnId,
        ...captureRunFromPosition(capture(session)),
        phase: "model",
        tools: [],
    };
    const data: RunFromSaveData = {
        format: "agent-engine-run-from", version: 1, session: session.toJSON(),
        tasks: [{ rootRunId: run.id, headPointId: point.id, points: [point] }],
    };
    return { session, run, point, data };
}

function toolSave() {
    const { session, run, point: origin, data } = modelSave();
    const assistant = session.addMessage(Message.assistant(["first", "second", "third"].map(toolCallId => ({
        type: "tool_call", toolCallId, name: "lookup", arguments: "{}",
    }))));
    const step = session.trace.step(run.id);
    session.trace.updateStep(step.id, { status: "completed", messageId: assistant.id });
    const firstResult = Message.tool("first", "found", "lookup");
    const point: SavedRunFromPoint = {
        ...origin,
        ...captureRunFromPosition(capture(session)),
        id: "tools-point",
        stepId: step.id,
        phase: "tools",
        tools: assistant.toolCalls.map((call, ordinal) => ({
            executionId: `execution-${ordinal}`, runId: run.id, stepId: step.id, ordinal,
            toolCallId: call.toolCallId, name: call.name, arguments: call.arguments,
            progress: ordinal === 0 ? { state: "settled", status: "completed", result: firstResult.toJSON() }
                : ordinal === 1 ? { state: "pending" } : { state: "started", leaseToken: "prior-worker" },
        })),
    };
    data.session = session.toJSON();
    data.tasks = [{ rootRunId: run.id, headPointId: point.id, points: [origin, point] }];
    return { session, run, step, point, data, firstResult };
}

describe("runFrom recovery archive", () => {
    for (const create of [() => TreeSession.create(), () => ListSession.create(), () => AgentSession.create()]) {
        const type = create().type;
        it(`round trips a v1 recovery save with an unchanged ${type} v3 session`, () => {
            const { session, data, run, point } = modelSave(create());
            const restored = restoreRunFromSaveData(jsonCopy(data), session.id);
            assert.deepEqual(restored.session.toJSON(), data.session);
            assert.deepEqual(findRunFromRecovery(restored.data, run.id), jsonCopy(point));
            assert.equal(findRunFromRecovery(restored.data, "legacy-run"), undefined);
            const path = openRunFromRecovery(restored.session, point);
            try {
                assert.equal(path.history().at(-1)?.text, "question");
            } finally {
                path.close();
            }
        });
    }

    it("chooses the latest point for both the original run and a resumed run", () => {
        const { session, data, run, point } = modelSave();
        const step = session.trace.step(run.id);
        const resumed = session.trace.run("resume", run.turnId, undefined, run.id);
        const newer = { ...point, id: "newer", runId: resumed.id, stepId: step.id };
        const forked = session.trace.run("resume", run.turnId, undefined, resumed.id);
        const forkPoint = { ...newer, id: "forked", rootRunId: forked.id, runId: forked.id };
        data.session = session.toJSON();
        data.tasks = [
            { rootRunId: run.id, headPointId: newer.id, points: [point, newer] },
            { rootRunId: forked.id, headPointId: forkPoint.id, points: [forkPoint] },
        ];
        const restored = restoreRunFromSaveData(jsonCopy(data));
        assert.equal(findRunFromRecovery(restored.data, run.id)?.id, newer.id);
        assert.equal(findRunFromRecovery(restored.data, resumed.id)?.id, newer.id);
        assert.equal(findRunFromRecovery(restored.data, forked.id)?.id, forkPoint.id);
    });

    it("matches a saved bounded list path after restoring with its original suffix", () => {
        const session = AgentSession.create({ systemPrompt: "system" });
        session.addUser("first question");
        session.addMessage(Message.assistant("first answer"));
        const run = session.trace.run("continue", session.currentTurnId);
        const earlier = capture(session).position!;
        const laterUser = session.addUser("later question");
        session.addMessage(Message.assistant("later answer"));
        const fork = RunFromSession.open(session, { position: earlier, fork: true });
        let evidence: ReturnType<typeof captureRunFromPosition>;
        try {
            fork.commit(Message.assistant("forked answer"), { mode: "create" });
            evidence = captureRunFromPosition(fork.snapshot());
        } finally {
            fork.close();
        }
        const point: SavedRunFromPoint = {
            ...evidence, id: "fork", rootRunId: run.id, runId: run.id, turnId: run.turnId, phase: "model", tools: [],
        };
        const { session: restored } = restoreRunFromSaveData(jsonCopy({
            format: "agent-engine-run-from", version: 1, session: session.toJSON(),
            tasks: [{ rootRunId: run.id, headPointId: point.id, points: [point] }],
        }));
        const scoped = openRunFromRecovery(restored, point);
        try {
            assert.deepEqual(scoped.history().map(message => message.text), ["system", "first question", "first answer", "forked answer"]);
            assert.equal(restored.getMessage(laterUser.id)?.text, "later question");
        } finally {
            scoped.close();
        }
        assert(restored instanceof ListSession);
        restored.addCandidate(restored.rows.at(-1)!.id, [Message.assistant("a different later candidate")]);
        assert.throws(() => openRunFromRecovery(restored, point), SessionConflictError);
        assert.equal(restored.isGenerating, false);
    });

    it("checks the same reply occurrence rather than trusting a shared message ID", () => {
        const session = TreeSession.create("system");
        session.addUser("question");
        const userNode = session.cursorNodeId;
        const reply = session.addMessage(Message.assistant("shared reply"));
        const first = session.cursorNodeId;
        const evidence = captureRunFromPosition(capture(session));
        const run = session.trace.run("continue", session.currentTurnId);
        const point: SavedRunFromPoint = {
            ...evidence, id: "shared", rootRunId: run.id, runId: run.id, turnId: run.turnId, phase: "model", tools: [],
        };
        session.select(userNode);
        session.addMessage(reply);
        assert.notEqual(runFromRequestFingerprint(capture(session)), point.requestFingerprint);
        assert.throws(() => openRunFromRecovery(session, point), SessionConflictError);
        session.select(first);
        openRunFromRecovery(session, point).close();
    });

    it("uses ordered UTF-8 tuples to make the request digest round-trip stable", () => {
        const position = { type: "list" as const, rowId: "行", candidateId: "候选\\\"", messageIndex: 0, messageId: "msg-🎵" };
        const basis: RunFromSessionSnapshot = {
            sessionId: "会话", systemMessageId: "系统", systemRequestRevision: 0, position,
            entries: [{ position, messageId: position.messageId, requestRevision: 7 }],
            excludedRows: [{ rowId: "later", candidateId: "旧选择" }],
        };
        const digest = runFromRequestFingerprint(basis);
        assert.equal(digest, "v1:a9844718c0c38019");
        assert.equal(runFromRequestFingerprint(jsonCopy(basis)), digest);
        assert.notEqual(runFromRequestFingerprint({ ...basis, sessionId: "另一个会话" }), digest);
        assert.notEqual(runFromRequestFingerprint({ ...basis, excludedRows: [] }), digest);
        assert.notEqual(runFromRequestFingerprint({ ...basis, systemRequestRevision: 1 }), digest);
    });

    it("permits business annotations and rejects changed requests, session IDs and longer paths", () => {
        const { session, data, point } = modelSave();
        const foreign = restoreRunFromSaveData({ ...data, session: { ...data.session, id: "foreign" } }).session;
        assert.throws(() => openRunFromRecovery(foreign, point), SessionConflictError);
        session.history().at(-1)!.setMeta("annotation", true).tag("reviewed");
        openRunFromRecovery(session, point).close();
        session.history().at(-1)!.setMeta("routing", "changed", { affectsRequest: true });
        assert.throws(() => openRunFromRecovery(session, point), SessionConflictError);
        assert.equal(session.isGenerating, false);

        const restored = restoreRunFromSaveData(data).session;
        restored.addUser("new tail");
        assert.throws(() => openRunFromRecovery(restored, point), SessionConflictError);
        assert.equal(restored.isGenerating, false);
    });

    it("restores recorded tool progress and verifies the batch against the anchored assistant", () => {
        const { data, run, step, firstResult } = toolSave();
        const restored = restoreRunFromSaveData(jsonCopy(data));
        const point = findRunFromRecovery(restored.data, run.id)!;
        assert.deepEqual(point.tools.map(tool => tool.progress.state), ["settled", "pending", "started"]);
        const result = point.tools[0].progress;
        assert.equal(result.state, "settled");
        if (result.state === "settled") assert.equal(result.result.id, firstResult.id);
        openRunFromRecovery(restored.session, point).close();

        const changedCall = { ...point.tools[1], arguments: '{"unexpected":true}' };
        const tampered = { ...point, tools: [point.tools[0], changedCall, point.tools[2]] };
        assert.throws(() => openRunFromRecovery(restored.session, tampered), InvalidRunFromRecoveryError);
        assert.equal(restored.session.isGenerating, false);
        restored.session.trace.updateStep(step.id, { messageId: "wrong-assistant" });
        assert.throws(() => openRunFromRecovery(restored.session, point), InvalidRunFromRecoveryError);
        assert.equal(restored.session.isGenerating, false);
    });

    it("rejects unsupported versions, missing heads and dangling position or trace records", () => {
        const { data, point } = toolSave();
        for (const invalid of [data.session, { ...data, version: 2 }, { ...data, format: "wrong" }]) {
            assert.throws(() => validateRunFromSaveData(invalid), /format or version/);
        }
        assert.throws(() => validateRunFromSaveData(data, "other-session"), /matching v3 session/);
        assert.throws(() => validateRunFromSaveData({ ...data, session: { ...data.session, systemMessageId: "missing" } }),
            /Invalid recovery system message/);
        const damaged = (patch: Partial<SavedRunFromPoint>) => ({
            ...data, tasks: [{ rootRunId: point.rootRunId, headPointId: point.id, points: [{ ...point, ...patch }] }],
        });
        assert.throws(() => validateRunFromSaveData(damaged({ id: "other-point" })), /Missing head/);
        assert.throws(() => validateRunFromSaveData(damaged({ stepId: "missing" })), /Invalid recovery step/);
        assert.throws(() => validateRunFromSaveData(damaged({ turnId: "missing" })), /Invalid recovery turn/);
        assert.throws(() => validateRunFromSaveData(damaged({ path: { type: "tree", cursor: "unrelated" } })), /Invalid recovery tree position/);
        assert.throws(() => validateRunFromSaveData(damaged({ requestFingerprint: "v2:333" })), /request fingerprint/);
        assert.throws(() => validateRunFromStoredSession({ revision: 0, lastWriteId: "write", data }), InvalidRunFromRecoveryError);
    });

    it("rejects out-of-order tools, wrong result ownership and unsettled tools in a model point", () => {
        const { data, point } = toolSave();
        const damaged = (patch: Partial<SavedRunFromPoint>) => ({
            ...data, tasks: [{ rootRunId: point.rootRunId, headPointId: point.id, points: [{ ...point, ...patch }] }],
        });
        const [first, second, third] = point.tools;
        assert.throws(() => validateRunFromSaveData(damaged({ tools: [second, first, third] })), /identity or order/);
        assert.throws(() => validateRunFromSaveData(damaged({ phase: "model" })), /unsettled tool/);
        assert.throws(() => validateRunFromSaveData(damaged({ tools: [
            { ...first, progress: { state: "settled", status: "completed", result: Message.tool("other", "found").toJSON() } }, second, third,
        ] })), /result does not match/);
        data.session.trace.steps[0].finishReason = "length";
        assert.throws(() => validateRunFromSaveData(data), /complete model step/);
    });
});

describe("runFrom atomic store and leases", () => {
    it("allows just one concurrent claim and one write for the same expected revision", async () => {
        const { data, session } = modelSave();
        const store = new MemoryRunFromStore();
        const claimed = await Promise.allSettled([store.acquire(session.id, null), store.acquire(session.id, null)]);
        const granted = claimed.filter(result => result.status === "fulfilled");
        assert.equal(granted.length, 1);
        const denied = claimed.find(result => result.status === "rejected");
        assert.equal(denied?.reason.code, "session_busy");
        const lease = granted[0].value;
        const written = await Promise.allSettled([
            store.write({ lease, expectedRevision: null, writeId: "one", data }),
            store.write({ lease, expectedRevision: null, writeId: "two", data }),
        ]);
        assert.equal(written.filter(result => result.status === "fulfilled").length, 1);
        const conflicting = written.find(result => result.status === "rejected");
        assert.equal(conflicting?.reason.code, "version_conflict");
        await store.release(lease);
        await assert.rejects(store.acquire(session.id, null), { code: "version_conflict" });
        const next = await store.acquire(session.id, 1);
        const second = await store.write({ lease: next, expectedRevision: 1, writeId: "next", data });
        assert.equal(second.revision, 2);
    });

    it("confirms the last write by ID, even when the first response was lost", async () => {
        const { data, session } = modelSave();
        const store = new MemoryRunFromStore();
        const lease = await store.acquire(session.id, null);
        await store.write({ lease, expectedRevision: null, writeId: "lost-ack", data });
        const probed = await store.read(session.id);
        assert.equal(probed?.lastWriteId, "lost-ack");
        const reordered = { version: data.version, tasks: data.tasks, session: data.session, format: data.format };
        const same = await store.write({ lease, expectedRevision: null, writeId: "lost-ack", data: jsonCopy(reordered) });
        assert.deepEqual(same, probed);
        await assert.rejects(store.write({
            lease, expectedRevision: null, writeId: "lost-ack", data: { ...data, session: { ...data.session, title: "different" } },
        }), { code: "write_conflict" });
        assert.equal((await store.read(session.id))?.revision, 1);
    });

    it("keeps a committed snapshot detached and rejects invalid replacements atomically", async () => {
        const { data, session } = modelSave();
        const store = new MemoryRunFromStore();
        const lease = await store.acquire(session.id, null);
        const good = await store.write({ lease, expectedRevision: null, writeId: "valid", data });
        data.session.title = "caller edit";
        good.data.session.title = "response edit";
        await assert.rejects(store.write({
            lease, expectedRevision: 1, writeId: "foreign", data: { ...data, session: { ...data.session, id: "foreign" } },
        }), InvalidRunFromRecoveryError);
        await assert.rejects(store.write({
            lease, expectedRevision: 1, writeId: "damaged", data: { ...data, tasks: [{ ...data.tasks[0], headPointId: "absent" }] },
        }), InvalidRunFromRecoveryError);
        const saved = await store.read(session.id);
        assert.equal(saved?.data.session.title, undefined);
        assert.equal(saved?.revision, 1);
        assert.equal(saved?.lastWriteId, "valid");
        saved!.data.session.title = "reader edit";
        assert.equal((await store.read(session.id))?.data.session.title, undefined);
    });

    it("renews the owner, fences expired tokens, and ignores their releases", async () => {
        const { data, session } = modelSave();
        let now = 100;
        const store = new MemoryRunFromStore({ now: () => now, leaseMs: 20 });
        const lease = await store.acquire(session.id, null);
        assert.equal(lease.expiresAt, 120);
        await store.write({ lease, expectedRevision: null, writeId: "first", data });
        now = 119;
        const renewed = await store.renew(lease);
        assert.equal(renewed.token, lease.token);
        assert.equal(renewed.expiresAt, 139);
        now = 120;
        await assert.rejects(store.acquire(session.id, 1), { code: "session_busy" });
        now = 139;
        const takeover = await store.acquire(session.id, 1);
        assert.notEqual(takeover.token, renewed.token);
        await assert.rejects(store.renew(renewed), { code: "lease_lost" });
        const forgedExpiry = { ...renewed, expiresAt: 10_000 };
        await assert.rejects(store.write({ lease: forgedExpiry, expectedRevision: 1, writeId: "late", data }), { code: "lease_lost" });
        await assert.rejects(store.write({ lease: renewed, expectedRevision: null, writeId: "first", data }), { code: "lease_lost" });
        await store.release(renewed);
        await assert.rejects(store.acquire(session.id, 1), { code: "session_busy" });
        const saved = await store.write({ lease: takeover, expectedRevision: 1, writeId: "takeover", data });
        assert.equal(saved.revision, 2);
    });

    it("rejects expiry at the boundary before any successor takes over", async () => {
        const { data, session } = modelSave();
        let now = 0;
        const store = new MemoryRunFromStore({ now: () => now, leaseMs: 5 });
        const lease = await store.acquire(session.id, null);
        now = lease.expiresAt;
        await assert.rejects(store.renew(lease), { code: "lease_lost" });
        await assert.rejects(store.write({ lease, expectedRevision: null, writeId: "late", data }), { code: "lease_lost" });
        assert.equal(await store.read(session.id), undefined);
        assert.notEqual((await store.acquire(session.id, null)).token, lease.token);
    });

    it("reads and verifies a partially settled tool batch in a new process", async t => {
        const { data, session, run, step, point } = toolSave();
        const directory = mkdtempSync(join(__dirname, "run-from-store-"));
        const filename = join(directory, "checkpoint.json");
        t.after(() => {
            for (const path of [filename, `${filename}.lock`, `${filename}.tmp`]) {
                if (existsSync(path)) unlinkSync(path);
            }
            rmdirSync(directory);
        });
        const worker = join(__dirname, "fixtures", "run-from-file-store.js");
        const spawn = (mode: string, time: number, input: unknown) => spawnSync(process.execPath,
            [worker, mode, filename, String(time)], { input: JSON.stringify(input), encoding: "utf8", timeout: 10_000 });
        const original = spawn("save", 100, data);
        assert.ifError(original.error);
        assert.equal(original.status, 17, original.stderr);
        assert.equal(original.stdout, "");

        const reader = fileRunFromStore(filename, 149);
        const saved = await reader.read(session.id);
        assert.equal(saved?.lastWriteId, "before-restart");
        await assert.rejects(reader.acquire(session.id, null), { code: "version_conflict" });
        await assert.rejects(reader.acquire(session.id, 1), { code: "session_busy" });

        const restarted = spawn("restore", 150, { sessionId: session.id, runId: run.id });
        assert.ifError(restarted.error);
        assert.equal(restarted.status, 0, restarted.stderr);
        assert.deepEqual(JSON.parse(restarted.stdout), {
            revision: 2,
            pointId: point.id,
            turnId: run.turnId,
            stepId: step.id,
            history: ["system", "question", ""],
            tools: [["execution-0", "settled"], ["execution-1", "pending"], ["execution-2", "started"]],
        });
        const after = await reader.read(session.id);
        assert.equal(after?.lastWriteId, "after-restart");
        assert.equal(after?.data.session.metadata?.restoredInWorker, true);
    });
});
