import { abortable, canonicalJson, id } from "../core/data";
import { PROTOCOL_METADATA_KEYS, type MessageData } from "../message";
import { ListSession } from "../session/ListSession";
import { TreeSession } from "../session/TreeSession";
import { restoreSession } from "../session/restoreSession";
import { runFromSessionAccess, type RunFromSessionAccess } from "../session/runFromSessionAccess";
import { SessionConflictError, type SessionData, type SessionLike } from "../session/types";
import type { RunFromSaveData, SavedRunFromTask } from "./runFromRecovery";
import { RunFromError } from "./runFromOptions";
import { RunFromStoreError, validateRunFromStoredSession, type RunFromLease, type RunFromStore, type RunFromStoredSession } from "./runFromStore";

function sameValue(left: unknown, right: unknown): boolean {
    return left === right || canonicalJson(left) === canonicalJson(right);
}

function requestKeys(message: MessageData): string[] {
    return [...new Set([...PROTOCOL_METADATA_KEYS, ...(message.requestMetadataKeys ?? [])])].sort();
}

/** Compare the data that an atomic publication might overwrite, ignoring business annotations. */
function sameRequestState(left: SessionData, right: SessionData): boolean {
    const state = (data: SessionData) => ({
        id: data.id, type: data.type, structure: data.structure, trace: data.trace, system: data.systemMessageId,
        messages: data.messages.map(message => [message.id, message.role, message.requestRevision ?? message.revision, message.parts,
            requestKeys(message).map(key => [key, message.metadata[key]])]),
    });
    return sameValue(state(left), state(right));
}

function mergeMetadata(
    baseline: Record<string, unknown> = {}, edited: Record<string, unknown> = {}, planned: Record<string, unknown> = {},
    protectedKeys: readonly string[] = [],
): Record<string, unknown> {
    const merged = new Map(Object.entries(planned));
    for (const key of new Set([...Object.keys(baseline), ...Object.keys(edited)])) {
        if (protectedKeys.includes(key) || !sameValue(baseline[key], planned[key]) || sameValue(baseline[key], edited[key])) continue;
        if (Object.hasOwn(edited, key)) merged.set(key, edited[key]);
        else merged.delete(key);
    }
    return Object.fromEntries(merged);
}

/** Carry independent edits into a draft, giving explicit draft changes precedence. */
function mergeAnnotations(baseline: SessionData, edited: SessionData, planned: SessionData): SessionData {
    const oldMessages = new Map(baseline.messages.map(message => [message.id, message]));
    const edits = new Map(edited.messages.map(message => [message.id, message]));
    return {
        ...planned,
        title: planned.title === baseline.title ? edited.title : planned.title,
        metadata: mergeMetadata(baseline.metadata, edited.metadata, planned.metadata),
        messages: planned.messages.map(message => {
            const old = oldMessages.get(message.id);
            const edit = edits.get(message.id);
            if (!old || !edit || (old.revision === edit.revision && sameValue(old.tags, edit.tags) && sameValue(old.metadata, edit.metadata)))
                return message;
            const tags = new Set(message.tags);
            for (const tag of old.tags) if (!edit.tags.includes(tag)) tags.delete(tag);
            for (const tag of edit.tags) if (!old.tags.includes(tag)) tags.add(tag);
            return {
                ...message,
                metadata: mergeMetadata(old.metadata, edit.metadata, message.metadata, requestKeys(message)),
                tags: [...tags],
                revision: message.revision + Math.max(0, edit.revision - old.revision),
                requestRevision: message.requestRevision ?? message.revision,
            };
        }),
    };
}

export function runFromStorageError(error: unknown): RunFromError {
    if (error instanceof RunFromStoreError && error.code === "session_busy")
        return new RunFromError("session_busy", error.message, { cause: error });
    return new RunFromError("storage_failed", "Could not confirm the recovery store operation", { cause: error });
}

/** Holds both the live-session reservation and the store lease through publication. */
export class RunFromPersistence {
    private readonly access: RunFromSessionAccess;
    private readonly releaseLocal: () => void;
    private baseline: SessionData;
    private lease?: RunFromLease;
    private heartbeat?: ReturnType<typeof setTimeout>;
    private leaseError?: RunFromError;
    private closed = false;
    stored?: RunFromStoredSession;

    constructor(private readonly live: SessionLike, private readonly store: RunFromStore, private readonly controller: AbortController) {
        if (!(live instanceof TreeSession || live instanceof ListSession))
            throw new RunFromError("unsupported_session", "runFrom requires a built-in session");
        this.access = live[runFromSessionAccess]();
        this.releaseLocal = this.access.acquire();
        try {
            this.access.selection();
            this.baseline = live.toJSON();
        } catch (error) {
            this.releaseLocal();
            throw error;
        }
    }

    async load(): Promise<void> {
        this.stored = await abortable(this.read(), this.controller.signal);
    }

    draft(usePersistedAnnotations: boolean) {
        const current = this.assertLive();
        if (usePersistedAnnotations && this.stored) {
            const saved = this.stored.data.session;
            if (!sameRequestState(this.baseline, saved)) throw new SessionConflictError();
            return restoreSession(mergeAnnotations(this.baseline, saved, current));
        }
        return restoreSession(current);
    }

    async acquire(): Promise<void> {
        const signal = this.controller.signal;
        signal.throwIfAborted();
        const pending = storeOperation(() => this.store.acquire(this.live.id, this.stored?.revision ?? null));
        try {
            this.lease = await abortable(pending, signal);
        } catch (error) {
            if (signal.aborted) void pending.then(lease => this.store.release(lease)).catch(() => undefined);
            throw error;
        }
        signal.throwIfAborted();
        this.scheduleRenewal();
    }

    assertLive(): SessionData {
        this.access.selection();
        const current = this.live.toJSON();
        if (!sameRequestState(this.baseline, current)) throw new SessionConflictError();
        return current;
    }

    assertExecutionPath(): void {
        if (this.leaseError) throw this.leaseError;
        this.assertLive();
        if (this.stored && !sameRequestState(this.baseline, this.stored.data.session)) throw new SessionConflictError();
    }

    get leaseToken(): string {
        if (this.leaseError) throw this.leaseError;
        if (!this.lease) throw new RunFromError("storage_failed", "Missing recovery store lease");
        return this.lease.token;
    }

    async confirmLease(signal: AbortSignal): Promise<void> {
        if (this.leaseError) throw this.leaseError;
        signal.throwIfAborted();
        const renewed = await abortable(storeOperation(() => this.store.renew(this.lease!)), signal);
        this.lease = renewed;
    }

    async save(session: SessionLike, tasks: readonly SavedRunFromTask[]): Promise<void> {
        if (this.leaseError) throw this.leaseError;
        const liveAtWrite = this.assertLive();
        await this.commit({
            format: "agent-engine-run-from", version: 1, tasks,
            session: mergeAnnotations(this.baseline, liveAtWrite, session.toJSON()),
        });

        const published = mergeAnnotations(liveAtWrite, this.assertLive(), this.stored!.data.session);
        this.access.publish(restoreSession(published));
        this.baseline = published;
        this.assertLive();
    }

    /** Tool facts can be saved to the original batch even if its live branch has changed. */
    async journalTools(tasks: readonly SavedRunFromTask[], allowSessionEdits: boolean): Promise<void> {
        if (!allowSessionEdits) this.assertExecutionPath();
        await this.commit({ ...this.stored!.data, tasks }, allowSessionEdits);
    }

    private async commit(proposed: RunFromSaveData, allowSessionEdits = false): Promise<void> {
        const writeId = id("run-from-write");
        const previous = this.stored;
        try {
            this.stored = await this.write(writeId, proposed);
        } catch (error) {
            // A failed response can follow a successful database commit.
            const actual = await this.read().catch(() => undefined);
            if (actual?.lastWriteId === writeId && actual.revision > (previous?.revision ?? 0) && sameValue(actual.data, proposed)) {
                this.stored = actual;
            } else if (error instanceof RunFromStoreError && error.code === "version_conflict" && previous && actual) {
                if (!sameValue(previous.data.tasks, actual.data.tasks)
                    || !allowSessionEdits && !sameRequestState(previous.data.session, actual.data.session))
                    throw new SessionConflictError();
                this.stored = actual;
                proposed.session = allowSessionEdits ? actual.data.session : mergeAnnotations(previous.data.session, actual.data.session, proposed.session);
                try {
                    this.stored = await this.write(writeId, proposed);
                } catch (retryError) {
                    const confirmed = await this.read().catch(() => undefined);
                    if (confirmed?.lastWriteId !== writeId || !sameValue(confirmed.data, proposed)) throw runFromStorageError(retryError);
                    this.stored = confirmed;
                }
            } else {
                throw runFromStorageError(error);
            }
        }
    }

    async close(): Promise<void> {
        this.closed = true;
        clearTimeout(this.heartbeat);
        try {
            if (this.lease) await storeOperation(() => this.store.release(this.lease!));
        } finally {
            this.releaseLocal();
        }
    }

    private async read(): Promise<RunFromStoredSession | undefined> {
        const value = await storeOperation(() => this.store.read(this.live.id));
        return value && validateRunFromStoredSession(value, this.live.id);
    }

    private async write(writeId: string, data: RunFromSaveData): Promise<RunFromStoredSession> {
        if (this.leaseError) throw this.leaseError;
        const expectedRevision = this.stored?.revision ?? null;
        const receipt = await this.store.write({ lease: this.lease!, writeId, expectedRevision, data });
        if (!Number.isSafeInteger(receipt.revision) || receipt.revision <= (expectedRevision ?? 0)
            || receipt.lastWriteId !== writeId || !sameValue(receipt.data, data))
            throw new RunFromError("storage_failed", "The recovery store returned a different write receipt");
        return receipt;
    }

    private scheduleRenewal(): void {
        if (this.closed) return;
        const lease = this.lease!;
        const delay = Math.max(1, Math.min(10_000, Math.floor((lease.expiresAt - Date.now()) / 2)));
        this.heartbeat = setTimeout(async () => {
            try {
                this.lease = await this.store.renew(lease);
                this.scheduleRenewal();
            } catch (error) {
                if (!this.closed) {
                    this.leaseError = runFromStorageError(error);
                    this.controller.abort(this.leaseError);
                }
            }
        }, delay);
    }
}

async function storeOperation<T>(action: () => Promise<T>): Promise<T> {
    try {
        return await action();
    } catch (error) {
        throw runFromStorageError(error);
    }
}
