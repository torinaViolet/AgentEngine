import assert from "node:assert/strict";
import { closeSync, existsSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { findRunFromRecovery, openRunFromRecovery, restoreRunFromSaveData, type RunFromSaveData } from "../../../src/agent/runFromRecovery";
import { TransactionalRunFromStore, validateRunFromStoredSession, type RunFromStoreRecord } from "../../../src/agent/runFromStore";

/** The fixture serializes transactions with a lock file and publishes whole records by rename. */
export function fileRunFromStore(filename: string, now: number | (() => number), leaseMs = 50) {
    return new TransactionalRunFromStore({
        async transaction(sessionId, apply) {
            const lockPath = `${filename}.lock`;
            const lock = await acquireLock(lockPath);
            try {
                const before = existsSync(filename) ? readFileSync(filename, "utf8") : "{}";
                const draft = JSON.parse(before) as RunFromStoreRecord;
                if (draft.stored) validateRunFromStoredSession(draft.stored, sessionId);
                if (draft.lease) assert.equal(draft.lease.sessionId, sessionId);
                const result = apply(draft);
                const after = JSON.stringify(draft);
                if (after !== before) {
                    const pending = `${filename}.tmp`;
                    writeFileSync(pending, after, "utf8");
                    renameSync(pending, filename);
                }
                return result;
            } finally {
                closeSync(lock);
                unlinkSync(lockPath);
            }
        },
    }, { now: typeof now === "function" ? now : () => now, leaseMs });
}

async function acquireLock(lockPath: string): Promise<number> {
    const deadline = Date.now() + 5_000;
    while (true) {
        try {
            return openSync(lockPath, "wx");
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST" || Date.now() >= deadline) throw error;
            await delay(10);
        }
    }
}

async function runWorker() {
    const [mode, filename, time] = process.argv.slice(2);
    const store = fileRunFromStore(filename, Number(time));
    const input = JSON.parse(readFileSync(0, "utf8"));
    if (mode === "save") {
        const data = input as RunFromSaveData;
        const lease = await store.acquire(data.session.id, null);
        for (const task of data.tasks) for (const point of task.points) for (const tool of point.tools) {
            if (tool.progress.state === "started") tool.progress.leaseToken = lease.token;
        }
        await store.write({ lease, expectedRevision: null, writeId: "before-restart", data });
        // End the original process without returning the confirmation or releasing the lease.
        process.exitCode = 17;
        return;
    }

    assert.equal(mode, "restore");
    const stored = await store.read(input.sessionId);
    assert(stored);
    const { data, session } = restoreRunFromSaveData(stored.data, input.sessionId);
    const point = findRunFromRecovery(data, input.runId);
    assert(point);
    const lease = await store.acquire(session.id, stored.revision);
    const path = openRunFromRecovery(session, point);
    try {
        const history = path.history().map(message => message.text);
        const oldOwner = point.tools.find(tool => tool.progress.state === "started")?.progress;
        assert(oldOwner?.state === "started");
        assert.notEqual(oldOwner.leaseToken, lease.token);
        session.setMeta("restoredInWorker", true);
        const published = await store.write({
            lease,
            expectedRevision: stored.revision,
            writeId: "after-restart",
            data: { ...data, session: session.toJSON() },
        });
        process.stdout.write(JSON.stringify({
            revision: published.revision,
            pointId: point.id,
            turnId: point.turnId,
            stepId: point.stepId,
            history,
            tools: point.tools.map(tool => [tool.executionId, tool.progress.state]),
        }));
    } finally {
        path.close();
        await store.release(lease);
    }
}

if (require.main === module) {
    runWorker().catch(error => {
        console.error(error);
        process.exitCode = 1;
    });
}
