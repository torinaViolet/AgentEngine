import { assert, assertJson, copy, errorOf } from "../core/data";
import { Message, Role, type MessageData } from "../message";
import { restoreSession } from "../session/restoreSession";
import { RunFromSession, type RunFromPosition, type RunFromSessionSnapshot } from "../session/runFromSession";
import type { RunFromRowReference } from "../session/runFromSessionAccess";
import type { RunRecord } from "../session/trace";
import { SessionConflictError, type SessionData, type SessionLike } from "../session/types";

export type SavedRunFromPath =
    | { type: "tree"; cursor: string }
    | { type: "list" | "agent"; rows: readonly RunFromRowReference[]; excludedRows?: readonly RunFromRowReference[] };

export interface RunFromRecovery {
    id: string;
    rootRunId: string;
    runId: string;
    turnId?: string;
    stepId?: string;
    position: RunFromPosition;
    path: SavedRunFromPath;
    phase: "model" | "tools" | "closed";
}

export type SettledToolStatus = "completed" | "failed" | "rejected";

export type SavedRunFromToolState =
    | { state: "pending" }
    | { state: "started"; leaseToken: string }
    | { state: "unknown" }
    | { state: "settled"; status: SettledToolStatus; result: MessageData };

export interface SavedRunFromTool {
    executionId: string;
    runId: string;
    stepId: string;
    ordinal: number;
    toolCallId: string;
    name: string;
    arguments: string;
    progress: SavedRunFromToolState;
}

export interface SavedRunFromPoint extends RunFromRecovery {
    requestFingerprint: string;
    tools: readonly SavedRunFromTool[];
    instructionMessageId?: string;
}

export interface SavedRunFromTask {
    rootRunId: string;
    headPointId: string;
    points: readonly SavedRunFromPoint[];
}

export interface RunFromSaveData {
    format: "agent-engine-run-from";
    version: 1;
    session: SessionData;
    tasks: readonly SavedRunFromTask[];
}

export class InvalidRunFromRecoveryError extends Error {
    readonly code = "invalid_recovery";

    constructor(cause: unknown) {
        super(errorOf(cause).message, { cause });
        this.name = "InvalidRunFromRecoveryError";
    }
}

function rowKeys(rows: readonly RunFromRowReference[]): string[][] {
    return rows.map(({ rowId, candidateId }) => [rowId, candidateId]);
}

function pathKey(path: SavedRunFromPath): string {
    return JSON.stringify(path.type === "tree" ? [path.type, path.cursor]
        : [path.type, rowKeys(path.rows), rowKeys(path.excludedRows ?? [])]);
}

/** FNV-1a 64 over UTF-8 JSON tuples. The version covers both the tuple layout and the hash. */
export function runFromRequestFingerprint(snapshot: RunFromSessionSnapshot): string {
    const entries = snapshot.entries.map(({ position, messageId, requestRevision }) => position.type === "tree"
        ? [position.type, position.nodeId, messageId, requestRevision]
        : [position.type, position.rowId, position.candidateId, position.messageIndex, messageId, requestRevision]);
    const input = JSON.stringify([
        snapshot.sessionId, [snapshot.systemMessageId, snapshot.systemRequestRevision], entries, rowKeys(snapshot.excludedRows),
    ]);
    let hash = 0xcbf29ce484222325n;
    for (const byte of new TextEncoder().encode(input))
        hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
    return `v1:${hash.toString(16).padStart(16, "0")}`;
}

export function captureRunFromPosition(snapshot: RunFromSessionSnapshot): Pick<SavedRunFromPoint, "position" | "path" | "requestFingerprint"> {
    const position = copy(snapshot.position);
    assert(position, "A recovery point needs a session position");
    const path: SavedRunFromPath = position.type === "tree" ? { type: "tree", cursor: position.nodeId } : {
        type: position.type,
        rows: snapshot.entries.flatMap(({ position }) => position.type !== "tree" && position.messageIndex === 0
            ? [{ rowId: position.rowId, candidateId: position.candidateId }] : []),
        excludedRows: snapshot.excludedRows.length ? copy(snapshot.excludedRows) : undefined,
    };
    return { position, path, requestFingerprint: runFromRequestFingerprint(snapshot) };
}

export function assertRunFromPositionMatches(snapshot: RunFromSessionSnapshot, point: SavedRunFromPoint): void {
    const current = captureRunFromPosition(snapshot);
    if (current.requestFingerprint !== point.requestFingerprint || pathKey(current.path) !== pathKey(point.path))
        throw new SessionConflictError();
}

/** Reuses the position lease and releases it if the saved request no longer matches. */
export function openRunFromRecovery(session: SessionLike, point: SavedRunFromPoint): RunFromSession {
    const path = RunFromSession.open(session, {
        position: point.position,
        excludedRows: point.path.type === "tree" ? undefined : point.path.excludedRows,
    });
    try {
        const snapshot = path.snapshot();
        assertRunFromPositionMatches(snapshot, point);
        if (point.phase === "tools") {
            const last = snapshot.entries.at(-1);
            const carrier = last && session.getMessage(last.messageId);
            const trace = session.trace.records;
            const step = trace.steps.find(item => item.id === point.stepId);
            const validStep = step?.status === "completed" && step.finishReason !== "length";
            const ownsCarrier = carrier && step && (step.messageId === carrier.id || trace.contributions.some(item =>
                item.messageId === carrier.id && item.runId === step.runId && item.stepId === step.id));
            const calls = carrier?.toolCalls;
            if (carrier?.role !== Role.Assistant || !validStep || !ownsCarrier || calls?.length !== point.tools.length
                || calls.some((call, index) => {
                    const tool = point.tools[index];
                    return call.toolCallId !== tool.toolCallId || call.name !== tool.name || call.arguments !== tool.arguments;
                })) throw new InvalidRunFromRecoveryError("Saved tool batch does not match the committed assistant message");
        }
        return path;
    } catch (error) {
        path.close();
        throw error;
    }
}

function isId(value: unknown): value is string {
    return typeof value === "string" && value.length > 0;
}

function indexById<T extends { id: string }>(records: readonly T[], label: string): Map<string, T> {
    const index = new Map<string, T>();
    for (const record of records) {
        assert(record && isId(record.id) && !index.has(record.id), `Invalid or duplicate ${label} ID`);
        index.set(record.id, record);
    }
    return index;
}

function runLineage(runs: ReadonlyMap<string, RunRecord>, runId: string): Set<string> {
    const lineage = new Set<string>();
    let current: string | undefined = runId;
    while (current !== undefined) {
        const run = runs.get(current);
        assert(run && !lineage.has(current), "Invalid recovery run lineage");
        lineage.add(current);
        current = run.resumedFrom;
    }
    return lineage;
}

/** The closest registered root is used when a fork has its own recovery task. */
export function findRunFromTask(data: RunFromSaveData, runId: string): SavedRunFromTask | undefined {
    const runs = new Map(data.session.trace.runs.map(run => [run.id, run]));
    if (!runs.has(runId)) return undefined;
    const tasks = new Map(data.tasks.map(task => [task.rootRunId, task]));
    for (const id of runLineage(runs, runId)) {
        const task = tasks.get(id);
        if (task) return task;
    }
}

export function findRunFromRecovery(data: RunFromSaveData, runId: string): SavedRunFromPoint | undefined {
    const task = findRunFromTask(data, runId);
    return task?.points.find(point => point.id === task.headPointId);
}

export function tasksWithPoint(tasks: readonly SavedRunFromTask[], point: SavedRunFromPoint): SavedRunFromTask[] {
    const old = tasks.find(task => task.rootRunId === point.rootRunId);
    if (!old) return [...tasks, { rootRunId: point.rootRunId, headPointId: point.id, points: [point] }];
    const points = old.points.some(item => item.id === point.id)
        ? old.points.map(item => item.id === point.id ? point : item) : [...old.points, point];
    return tasks.map(task => task === old ? { ...task, headPointId: point.id, points } : task);
}

function validatePosition(point: SavedRunFromPoint, sessionType: SessionData["type"]): void {
    const { position, path } = point;
    assert(position && path && position.type === sessionType && path.type === position.type, "Invalid recovery position type");
    if (position.type === "tree") {
        assert(path.type === "tree" && isId(position.nodeId) && position.nodeId === path.cursor, "Invalid recovery tree position");
        return;
    }

    assert(path.type !== "tree" && Array.isArray(path.rows) && path.rows.length > 0
        && (path.excludedRows === undefined || Array.isArray(path.excludedRows)), "Invalid recovery list path");
    const rowIds = new Set<string>();
    const candidateIds = new Set<string>();
    for (const row of [...path.rows, ...(path.excludedRows ?? [])]) {
        assert(row && isId(row.rowId) && isId(row.candidateId) && !rowIds.has(row.rowId) && !candidateIds.has(row.candidateId),
            "Invalid or duplicate recovery row or candidate");
        rowIds.add(row.rowId);
        candidateIds.add(row.candidateId);
    }
    const end = path.rows[path.rows.length - 1];
    assert(position.rowId === end.rowId && position.candidateId === end.candidateId && isId(position.messageId)
        && Number.isSafeInteger(position.messageIndex) && position.messageIndex >= 0, "Invalid recovery list position");
}

function validateToolResult(tool: SavedRunFromTool): string | undefined {
    const { progress } = tool;
    assert(progress, "Missing saved tool state");
    switch (progress.state) {
        case "pending":
        case "unknown":
            return;
        case "started":
            assert(isId(progress.leaseToken), "A started tool requires its lease token");
            return;
        case "settled": {
            assert(["completed", "failed", "rejected"].includes(progress.status), "Invalid saved tool result status");
            const message = Message.fromJSON(progress.result);
            const results = message.parts.filter(part => part.type === "tool_result");
            assert(message.role === Role.Tool && results.length === 1 && results[0].toolCallId === tool.toolCallId
                && (results[0].name === undefined || results[0].name === tool.name), "Saved tool result does not match its call");
            return message.id;
        }
        default:
            throw new Error("Invalid saved tool state");
    }
}

export function validateRunFromSaveData(value: unknown, sessionId?: string): RunFromSaveData {
    try {
        const data = value as RunFromSaveData | undefined;
        assert(data?.format === "agent-engine-run-from" && data.version === 1, "Unsupported recovery save format or version");
        assertJson(data);
        const session = data.session;
        assert(session?.format === "agent-engine-session" && session.version === 3 && isId(session.id)
            && (sessionId === undefined || session.id === sessionId) && ["tree", "list", "agent"].includes(session.type),
            "Recovery save must contain the matching v3 session");
        assert(isId(session.systemMessageId) && Array.isArray(session.messages) && session.structure
            && (session.type === "tree" ? Array.isArray(session.structure.nodes) : Array.isArray(session.structure.rows)),
            "Invalid session records in recovery save");
        const messages = indexById(session.messages, "message");
        assert(messages.get(session.systemMessageId)?.role === Role.System, "Invalid recovery system message");
        const trace = session.trace;
        assert(trace && [trace.turns, trace.runs, trace.steps, trace.tools, trace.contributions, data.tasks].every(Array.isArray),
            "Invalid recovery save records");
        const turns = indexById(trace.turns, "turn");
        const runs = indexById(trace.runs, "run");
        const steps = indexById(trace.steps, "step");
        const executions = indexById(trace.tools, "tool execution");
        const roots = new Set<string>();
        for (const task of data.tasks) {
            assert(task && runs.has(task.rootRunId) && !roots.has(task.rootRunId) && Array.isArray(task.points), "Invalid recovery task");
            roots.add(task.rootRunId);
        }

        const pointIds = new Set<string>();
        const callByExecution = new Map<string, string>();
        const executionBySlot = new Map<string, string>();
        const resultOwners = new Map<string, string>();
        const resultByExecution = new Map<string, string>();
        for (const task of data.tasks) {
            assert(task.points.some(point => point?.id === task.headPointId), "Missing head recovery point");
            for (const point of task.points) {
                assert(point && isId(point.id) && !pointIds.has(point.id) && point.rootRunId === task.rootRunId && isId(point.runId),
                    "Invalid or duplicate recovery point");
                pointIds.add(point.id);
                const lineage = runLineage(runs, point.runId);
                const root = [...lineage].find(runId => roots.has(runId));
                assert(root === task.rootRunId, "Recovery point belongs to a different run lineage");
                const run = runs.get(point.runId)!;
                assert(point.turnId === run.turnId && (point.turnId === undefined || turns.has(point.turnId)), "Invalid recovery turn");
                const step = point.stepId === undefined ? undefined : steps.get(point.stepId);
                assert(point.stepId === undefined || step && lineage.has(step.runId), "Invalid recovery step");
                assert(["model", "tools", "closed"].includes(point.phase) && typeof point.requestFingerprint === "string"
                    && /^v1:[0-9a-f]{16}$/.test(point.requestFingerprint), "Invalid recovery phase or request fingerprint");
                validatePosition(point, session.type);
                if (point.instructionMessageId !== undefined) {
                    const instruction = messages.get(point.instructionMessageId);
                    assert(isId(point.instructionMessageId) && (!instruction || instruction.role === Role.User), "Invalid saved instruction");
                }
                assert(Array.isArray(point.tools), "Invalid recovery tool batch");
                if (point.phase === "tools")
                    assert(point.tools.length > 0 && step?.status === "completed" && step.finishReason !== "length",
                        "A recovery tool batch requires a complete model step");
                if (point.phase === "closed")
                    assert(run.status === "completed", "A closed recovery point requires a completed run");

                const toolCallIds = new Set<string>();
                point.tools.forEach((tool, ordinal) => {
                    assert(tool && step && tool.stepId === step.id && tool.runId === step.runId && tool.ordinal === ordinal
                        && isId(tool.executionId) && isId(tool.toolCallId) && !toolCallIds.has(tool.toolCallId)
                        && isId(tool.name) && typeof tool.arguments === "string", "Invalid saved tool call identity or order");
                    toolCallIds.add(tool.toolCallId);
                    const call = JSON.stringify([tool.stepId, ordinal, tool.toolCallId, tool.name, tool.arguments]);
                    const slot = JSON.stringify([tool.stepId, ordinal]);
                    assert((callByExecution.get(tool.executionId) ?? call) === call
                        && (executionBySlot.get(slot) ?? tool.executionId) === tool.executionId, "Saved tool execution identity changed");
                    callByExecution.set(tool.executionId, call);
                    executionBySlot.set(slot, tool.executionId);
                    const record = executions.get(tool.executionId);
                    assert(!record || record.runId === tool.runId && record.stepId === tool.stepId
                        && record.toolCallId === tool.toolCallId && record.name === tool.name, "Saved tool does not match its execution record");
                    const resultId = validateToolResult(tool);
                    assert(point.phase === "tools" || resultId !== undefined, "An unsettled tool requires a tools recovery point");
                    if (resultId !== undefined) {
                        const savedMessage = messages.get(resultId);
                        assert((resultOwners.get(resultId) ?? tool.executionId) === tool.executionId
                            && (resultByExecution.get(tool.executionId) ?? resultId) === resultId
                            && (!savedMessage || savedMessage.role === Role.Tool)
                            && (!record?.resultMessageId || record.resultMessageId === resultId), "Invalid saved tool result ownership");
                        resultOwners.set(resultId, tool.executionId);
                        resultByExecution.set(tool.executionId, resultId);
                    }
                });
            }
        }
        return data;
    } catch (error) {
        throw new InvalidRunFromRecoveryError(error);
    }
}

export function restoreRunFromSaveData(value: unknown, sessionId?: string) {
    const data = validateRunFromSaveData(value, sessionId);
    try {
        return { data, session: restoreSession(data.session) };
    } catch (error) {
        throw new InvalidRunFromRecoveryError(error);
    }
}
