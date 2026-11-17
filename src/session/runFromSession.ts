import { assert, copy } from "../core/data";
import { Message, Role } from "../message";
import { ListSession } from "./ListSession";
import { TreeSession } from "./TreeSession";
import { prepareContinuation, rebaseContinuationDraft } from "./continuation";
import { SessionConflictError, type ContinuationCommitOptions, type SessionLike } from "./types";
import {
    runFromSessionAccess,
    type RunFromPosition,
    type RunFromRowReference,
    type RunFromSelection,
    type RunFromSessionAccess,
} from "./runFromSessionAccess";

export type { RunFromPosition } from "./runFromSessionAccess";

export interface RunFromSessionOptions {
    position?: RunFromPosition;
    fork?: boolean;
    excludedRows?: readonly RunFromRowReference[];
    verifyFork?: (snapshot: RunFromSessionSnapshot, suffix: readonly RunFromHistoryEntry[]) => void;
}

export type RunFromCommitDecision =
    | { mode: "append"; at?: RunFromPosition }
    | { mode: "create"; at?: RunFromPosition };

interface RunFromHistoryEntry {
    position: RunFromPosition;
    messageId: string;
    requestRevision: number;
}

export interface RunFromSessionSnapshot {
    sessionId: string;
    position?: RunFromPosition;
    systemMessageId: string;
    systemRequestRevision: number;
    entries: readonly RunFromHistoryEntry[];
    excludedRows: readonly RunFromRowReference[];
}

type BuiltInSession = TreeSession | ListSession;

interface PathState {
    history: Message[];
    snapshot: RunFromSessionSnapshot;
}

export function samePosition(left: RunFromPosition, right: RunFromPosition): boolean {
    if (left.type === "tree" || right.type === "tree")
        return left.type === "tree" && right.type === "tree" && left.nodeId === right.nodeId;
    return left.type === right.type && left.rowId === right.rowId && left.candidateId === right.candidateId
        && left.messageIndex === right.messageIndex && left.messageId === right.messageId;
}

function readPath(
    session: BuiltInSession,
    system: Message,
    selection: RunFromSelection,
    excludedRows: readonly RunFromRowReference[],
): PathState {
    const history = [system];
    const entries: RunFromHistoryEntry[] = [];
    const include = (position: RunFromPosition, messageId: string) => {
        const message = session.getMessage(messageId);
        if (!message) throw new SessionConflictError();
        entries.push({ position, messageId, requestRevision: message.requestRevision });
        history.push(message);
    };

    if (selection.type === "tree") {
        if (excludedRows.length) throw new SessionConflictError();
        for (const node of selection.nodes) include({ type: "tree", nodeId: node.id }, node.messageId);
    } else {
        const end = selection.rows.length - excludedRows.length;
        if (end < 0 || excludedRows.some((excluded, index) => {
            const row = selection.rows[end + index];
            return row.rowId !== excluded.rowId || row.candidateId !== excluded.candidateId;
        })) throw new SessionConflictError();

        for (const row of selection.rows.slice(0, end)) {
            row.messageIds.forEach((messageId, messageIndex) => {
                include({ type: selection.type, rowId: row.rowId, candidateId: row.candidateId, messageId, messageIndex }, messageId);
            });
        }
    }

    return {
        history,
        snapshot: {
            sessionId: session.id,
            position: entries.at(-1)?.position,
            systemMessageId: system.id,
            systemRequestRevision: system.requestRevision,
            entries,
            excludedRows,
        },
    };
}

export function assertCompleteToolHistory(history: readonly Message[]): void {
    const pending = new Set<string>();
    const error = "A fork requires a complete tool-call history";
    for (const message of history) {
        if (message.role === Role.Tool) {
            const results = message.parts.filter(part => part.type === "tool_result");
            assert(results.length > 0 && results.every(result => pending.delete(result.toolCallId)), error);
            continue;
        }
        assert(!pending.size, error);
        for (const call of message.toolCalls) {
            assert(message.role === Role.Assistant && !pending.has(call.toolCallId), error);
            pending.add(call.toolCallId);
        }
    }
    assert(!pending.size, error);
}

/** Owns the selected path for one runFrom attempt. Legacy generation has its own write path. */
export class RunFromSession {
    private closed = false;
    private committing = false;

    private constructor(
        private readonly session: BuiltInSession,
        private readonly access: RunFromSessionAccess,
        private readonly release: () => void,
        private readonly excludedRows: readonly RunFromRowReference[],
        private readonly keepCandidate: boolean,
        private baseline: RunFromSessionSnapshot,
    ) {}

    static open(session: SessionLike, options: RunFromSessionOptions = {}): RunFromSession {
        assert(session instanceof TreeSession || session instanceof ListSession, "runFrom requires a built-in session");
        const access = session[runFromSessionAccess]();
        const release = access.acquire();
        try {
            const position = options.position;
            assert(position || !(options.fork || options.excludedRows?.length), "A bounded path requires a session position");
            let excludedRows = copy(options.excludedRows ?? []);
            const selection = access.selection();
            let initial = readPath(session, access.system, selection, excludedRows);
            const entries = initial.snapshot.entries;
            const end = position ? entries.findIndex(entry => samePosition(entry.position, position)) : entries.length - 1;
            if (position && (end < 0 || (end !== entries.length - 1 && !options.fork))) throw new SessionConflictError();

            if (session instanceof ListSession) {
                const stale = new Set(session.staleRowIds);
                if (entries.slice(0, end + 1).some(({ position }) => position.type !== "tree" && stale.has(position.rowId)))
                    throw new SessionConflictError();
            }

            if (options.fork && position) {
                options.verifyFork?.({ ...initial.snapshot, position: entries[end].position, entries: entries.slice(0, end + 1) }, entries.slice(end + 1));
                assertCompleteToolHistory(initial.history.slice(0, end + 2));
                if (selection.type !== "tree" && position.type !== "tree") {
                    const rowIndex = selection.rows.findIndex(row => row.rowId === position.rowId);
                    excludedRows = selection.rows.slice(rowIndex + 1).map(({ rowId, candidateId }) => ({ rowId, candidateId }));
                }
                access.fork(position);
                initial = readPath(session, access.system, access.selection(), excludedRows);
            }

            return new RunFromSession(session, access, release, excludedRows, !!position, initial.snapshot);
        } catch (error) {
            release();
            throw error;
        }
    }

    history(): Message[] {
        return this.checkedPath().history.map(message => message.snapshot());
    }

    snapshot(): RunFromSessionSnapshot {
        return copy(this.checkedPath().snapshot);
    }

    assertUnchanged(): void {
        this.checkedPath();
    }

    assertCommit(decision: RunFromCommitDecision): void {
        this.commitTarget(this.checkedPath(), decision);
    }

    appendInstruction(message: Message): void {
        const current = this.checkedPath();
        assert(message.role === Role.User && !this.session.getMessage(message.id), "Expected a new user instruction");
        assertCompleteToolHistory(current.history);
        this.access.append(message, current.snapshot.position);
        this.baseline = this.readPath().snapshot;
    }

    commit(generated: Message, decision: RunFromCommitDecision, options: ContinuationCommitOptions = {}): { message: Message; created: Message[] } {
        assert(!this.committing, "A runFrom commit is already in progress");
        const current = this.checkedPath();
        const target = this.commitTarget(current, decision);

        if (!target) {
            assert(generated.role === Role.Assistant || generated.role === Role.Tool, "Expected an assistant or tool message");
            this.append(generated, current);
            this.baseline = this.readPath().snapshot;
            return { message: generated, created: [generated] };
        }

        const { draft: prepared, toolMessage } = prepareContinuation(target, generated);
        const draft = options.draft ? rebaseContinuationDraft(prepared, options.draft, options.baseline ?? prepared) : prepared;
        assert(!draft.toolCalls.length, "Tool calls belong to the generated step, not the merged continuation draft");

        this.committing = true;
        try {
            // Write the carrier at the verified tail before updating the target's synchronous observers.
            if (toolMessage) this.append(toolMessage, current);
            this.baseline = this.readPath().snapshot;
            this.baseline.entries[current.snapshot.entries.length - 1].requestRevision++;
            target.update({ parts: draft.parts, metadata: copy(draft.metadata), tags: draft.tags, requestMetadataKeys: draft.requestMetadataKeys });
            this.assertUnchanged();
            return { message: target, created: toolMessage ? [toolMessage] : [] };
        } finally {
            this.committing = false;
        }
    }

    close(): void {
        this.closed = true;
        this.release();
    }

    private commitTarget(current: PathState, decision: RunFromCommitDecision): Message | undefined {
        const end = current.snapshot.position;
        if (decision.at && (!end || !samePosition(decision.at, end))) throw new SessionConflictError();
        if (decision.mode === "create") return;
        assert(decision.mode === "append", "Invalid runFrom commit mode");
        const target = current.history.at(-1)!;
        assert(end && target.role === Role.Assistant && !target.toolCalls.length, "Append requires a final assistant reply");
        assert(!this.access.isShared(target.id), "Cannot append to a shared message; create a reply at this position instead");
        return target;
    }

    private append(message: Message, current: PathState): void {
        assert(!this.session.getMessage(message.id), "Generated message identity already exists");
        const end = current.snapshot.position;
        // Fresh sequence inputs keep their own row. Continuations stay on their resolved candidate.
        const candidate = this.keepCandidate || current.history.at(-1)!.role !== Role.User ? end : undefined;
        this.access.append(message, candidate);
    }

    private readPath(): PathState {
        return readPath(this.session, this.access.system, this.access.selection(), this.excludedRows);
    }

    private checkedPath(): PathState {
        assert(!this.closed, "The runFrom session is closed");
        const current = this.readPath();
        const { sessionId, systemMessageId, systemRequestRevision, entries } = current.snapshot;
        const baseline = this.baseline;
        if (baseline.sessionId !== sessionId || baseline.systemMessageId !== systemMessageId || baseline.systemRequestRevision !== systemRequestRevision
            || baseline.entries.length !== entries.length || baseline.entries.some((entry, i) => {
                const other = entries[i];
                return entry.messageId !== other.messageId || entry.requestRevision !== other.requestRevision
                    || !samePosition(entry.position, other.position);
            })) throw new SessionConflictError();
        return current;
    }
}
