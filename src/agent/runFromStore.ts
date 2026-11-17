import { assert, canonicalJson, copy, id } from "../core/data";
import { InvalidRunFromRecoveryError, validateRunFromSaveData, type RunFromSaveData } from "./runFromRecovery";

export interface RunFromStoredSession {
    revision: number;
    lastWriteId: string;
    data: RunFromSaveData;
}

export interface RunFromLease {
    sessionId: string;
    token: string;
    expiresAt: number;
}

export interface RunFromStoreWrite {
    lease: RunFromLease;
    expectedRevision: number | null;
    writeId: string;
    data: RunFromSaveData;
}

export interface RunFromStore {
    read(sessionId: string): Promise<RunFromStoredSession | undefined>;
    /** Checks the revision and grants exclusive ownership in one transaction. */
    acquire(sessionId: string, expectedRevision: number | null): Promise<RunFromLease>;
    renew(lease: RunFromLease): Promise<RunFromLease>;
    /** Atomically replaces the archive under an active lease and matching revision. */
    write(input: RunFromStoreWrite): Promise<RunFromStoredSession>;
    release(lease: RunFromLease): Promise<void>;
}

export type RunFromStoreErrorCode = "version_conflict" | "session_busy" | "lease_lost" | "write_conflict";

export class RunFromStoreError extends Error {
    constructor(readonly code: RunFromStoreErrorCode, message: string) {
        super(message);
        this.name = "RunFromStoreError";
    }
}

export interface RunFromStoreRecord {
    stored?: RunFromStoredSession;
    lease?: RunFromLease;
}

export interface RunFromStoreBackend {
    /** Read a draft under exclusive ownership, and commit it only if the synchronous callback completes. */
    transaction<T>(sessionId: string, apply: (draft: RunFromStoreRecord) => T): Promise<T>;
}

export interface RunFromStoreOptions {
    leaseMs?: number;
    now?: () => number;
}

function isRevision(value: unknown): value is number {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function assertRevision(stored: RunFromStoredSession | undefined, expectedRevision: number | null): void {
    if ((stored?.revision ?? null) !== expectedRevision)
        throw new RunFromStoreError("version_conflict", "The recovery save revision changed");
}

export function validateRunFromStoredSession(value: unknown, sessionId?: string): RunFromStoredSession {
    const record = value as RunFromStoredSession | undefined;
    if (!record || !isRevision(record.revision) || typeof record.lastWriteId !== "string" || !record.lastWriteId)
        throw new InvalidRunFromRecoveryError("Invalid saved revision or write ID");
    return { revision: record.revision, lastWriteId: record.lastWriteId, data: validateRunFromSaveData(record.data, sessionId) };
}

/** Shared compare-and-swap and lease rules for backends with atomic per-session transactions. */
export class TransactionalRunFromStore implements RunFromStore {
    private readonly leaseMs: number;
    private readonly now: () => number;

    constructor(private readonly backend: RunFromStoreBackend, options: RunFromStoreOptions = {}) {
        this.leaseMs = options.leaseMs ?? 30_000;
        assert(isRevision(this.leaseMs), "Lease duration must be a positive integer in milliseconds");
        this.now = options.now ?? Date.now;
    }

    async read(sessionId: string): Promise<RunFromStoredSession | undefined> {
        return this.backend.transaction(sessionId, record => copy(record.stored));
    }

    async acquire(sessionId: string, expectedRevision: number | null): Promise<RunFromLease> {
        assert(typeof sessionId === "string" && sessionId, "Expected a session ID");
        assert(expectedRevision === null || isRevision(expectedRevision), "Invalid expected revision");
        return this.backend.transaction(sessionId, record => {
            assertRevision(record.stored, expectedRevision);
            const now = this.currentTime();
            if (record.lease && now < record.lease.expiresAt)
                throw new RunFromStoreError("session_busy", "The session already has a recovery lease");
            record.lease = { sessionId, token: id("run-from-lease"), expiresAt: this.expiration(now) };
            return copy(record.lease);
        });
    }

    async renew(lease: RunFromLease): Promise<RunFromLease> {
        const { sessionId, token } = lease;
        return this.backend.transaction(sessionId, record => {
            const now = this.currentTime();
            this.assertOwner(record, token, now);
            record.lease = { sessionId, token, expiresAt: this.expiration(now) };
            return copy(record.lease);
        });
    }

    async write(input: RunFromStoreWrite): Promise<RunFromStoredSession> {
        const { lease: { sessionId, token }, expectedRevision, writeId } = input;
        assert(expectedRevision === null || isRevision(expectedRevision), "Invalid expected revision");
        assert(typeof writeId === "string" && writeId, "Expected a write ID");
        let detached: unknown;
        try {
            detached = copy(input.data);
        } catch (error) {
            throw new InvalidRunFromRecoveryError(error);
        }
        const data = validateRunFromSaveData(detached, sessionId);
        return this.backend.transaction(sessionId, record => {
            this.assertOwner(record, token, this.currentTime());
            const previous = record.stored;
            if (previous?.lastWriteId === writeId) {
                if (canonicalJson(previous.data) !== canonicalJson(data))
                    throw new RunFromStoreError("write_conflict", "The write ID already belongs to a different save");
                return copy(previous);
            }
            assertRevision(previous, expectedRevision);
            const revision = (previous?.revision ?? 0) + 1;
            assert(isRevision(revision), "Recovery save revision overflow");
            record.stored = { revision, lastWriteId: writeId, data };
            return copy(record.stored);
        });
    }

    async release(lease: RunFromLease): Promise<void> {
        const { sessionId, token } = lease;
        return this.backend.transaction(sessionId, record => {
            if (record.lease?.token === token) record.lease = undefined;
        });
    }

    private assertOwner(record: RunFromStoreRecord, token: string, now: number): void {
        if (!record.lease || record.lease.token !== token || now >= record.lease.expiresAt)
            throw new RunFromStoreError("lease_lost", "The recovery lease is no longer active");
    }

    private expiration(now: number): number {
        const expiresAt = now + this.leaseMs;
        assert(Number.isSafeInteger(expiresAt), "Invalid recovery lease expiration");
        return expiresAt;
    }

    private currentTime(): number {
        const now = this.now();
        assert(Number.isSafeInteger(now) && now >= 0, "Invalid recovery store time");
        return now;
    }
}

export class MemoryRunFromStore extends TransactionalRunFromStore {
    constructor(options?: RunFromStoreOptions) {
        const records = new Map<string, RunFromStoreRecord>();
        super({
            async transaction(sessionId, apply) {
                const draft = { ...records.get(sessionId) };
                const result = apply(draft);
                if (draft.lease || draft.stored) records.set(sessionId, draft);
                else records.delete(sessionId);
                return result;
            },
        }, options);
    }
}
