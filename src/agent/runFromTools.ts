import { assert, assertJson, errorOf } from "../core/data";
import { Message } from "../message";
import type { BaseSession } from "../session/BaseSession";
import type { RunFromSession } from "../session/runFromSession";
import { SessionConflictError } from "../session/types";
import type { ToolEvent, ToolExecutor, ToolOutcome } from "../tool";
import { runFromToolAccess, ToolOutcomeUnknown } from "../tool/runFromToolAccess";
import type { AgentExecutionConfig } from "./Agent";
import { RunFromError, type RunFromToolResolution } from "./runFromOptions";
import type { RunFromPersistence } from "./runFromPersistence";
import { tasksWithPoint, type SavedRunFromPoint, type SavedRunFromTool, type SavedRunFromToolState } from "./runFromRecovery";

export function resolveRunFromToolBatch(point: SavedRunFromPoint, resolutions: readonly RunFromToolResolution[]): readonly SavedRunFromTool[] {
    // The caller has acquired the session's store lease. Any previous started entry now has an unknown outcome.
    const unknown = point.tools.filter(tool => tool.progress.state === "unknown" || tool.progress.state === "started");
    const expected = new Set(unknown.map(tool => tool.executionId));
    const decisions = new Map<string, RunFromToolResolution>();
    try {
        assert(Array.isArray(resolutions), "Expected an array of tool resolutions");
        for (const resolution of resolutions) {
            assert(resolution && expected.has(resolution.executionId) && !decisions.has(resolution.executionId),
                "Each resolution must identify a different unresolved execution in this batch");
            assert(resolution.action === "record" || resolution.action === "retry", "Invalid tool resolution action");
            if (resolution.action === "record") {
                assert(["completed", "failed", "rejected"].includes(resolution.status) && resolution.value !== undefined,
                    "An outcome requires a terminal status and JSON value");
                assertJson(resolution.value);
            }
            decisions.set(resolution.executionId, resolution);
        }
    } catch (error) {
        throw new RunFromError("invalid_tool_resolution", errorOf(error).message, { cause: error, recovery: point, tools: unknown });
    }
    const unresolved = unknown.filter(tool => !decisions.has(tool.executionId));
    if (unresolved.length) throw new RunFromError("tool_outcome_unknown", "Resolve the unknown tool outcomes before continuing this batch", {
        recovery: point, tools: unresolved,
    });
    return point.tools.map(tool => {
        const decision = decisions.get(tool.executionId);
        if (!decision) return tool;
        const progress: SavedRunFromToolState = decision.action === "retry" ? { state: "pending" } : {
            state: "settled", status: decision.status, result: Message.tool(tool.toolCallId, decision.value, tool.name).toJSON(),
        };
        return { ...tool, progress };
    });
}

interface BatchOptions {
    persistence: RunFromPersistence;
    executor: ToolExecutor;
    signal: AbortSignal;
    concurrency: AgentExecutionConfig["toolConcurrency"];
    errorPolicy: AgentExecutionConfig["toolErrorPolicy"];
    notify(event: ToolEvent): Promise<void>;
}

interface BatchResult {
    failure?: RunFromError;
    point: SavedRunFromPoint;
    unpublished: Message[];
}

function executionFailure(error: unknown, signal: AbortSignal): RunFromError {
    if (error instanceof RunFromError) return error;
    if (error instanceof SessionConflictError) return new RunFromError("session_conflict", error.message, { cause: error });
    if (signal.aborted) {
        const reason = signal.reason;
        if (reason instanceof RunFromError) return reason;
        const cause = errorOf(reason);
        return new RunFromError(cause.name === "TimeoutError" ? "timeout" : "abort", cause.message, { cause: reason });
    }
    return new RunFromError(error instanceof ToolOutcomeUnknown ? "tool_outcome_unknown" : "tool_failed", errorOf(error).message, { cause: error });
}

export async function executeRunFromTools(point: SavedRunFromPoint, options: BatchOptions): Promise<BatchResult> {
    const { persistence, signal, executor } = options;
    const access = executor[runFromToolAccess]();
    // A batch stop cancels approvals and guards, while already invoked siblings can still settle.
    const starts = new AbortController();
    const abortStarts = () => starts.abort(signal.reason);
    signal.addEventListener("abort", abortStarts, { once: true });
    if (signal.aborted) abortStarts();
    let failure: RunFromError | undefined;
    let tail = Promise.resolve();
    const observed = new Map<string, Message>();

    const stop = (error: unknown) => {
        failure ??= executionFailure(error, signal);
        starts.abort(failure);
    };
    const guard = () => {
        starts.signal.throwIfAborted();
        persistence.assertExecutionPath();
    };
    const serialize = (action: () => Promise<void>) => {
        const next = tail.then(action);
        tail = next.catch(() => undefined);
        return next;
    };
    const current = () => persistence.stored!.data.tasks.find(task => task.rootRunId === point.rootRunId)!
        .points.find(item => item.id === point.id)!;
    const journal = async (tool: SavedRunFromTool, progress: SavedRunFromToolState, start = false) => {
        if (start) guard();
        const head = current();
        const tools = head.tools.map(item => item.executionId === tool.executionId ? { ...item, progress } : item);
        await persistence.journalTools(tasksWithPoint(persistence.stored!.data.tasks, { ...head, tools }), !start);
    };

    const executeOne = async (tool: SavedRunFromTool) => {
        if (starts.signal.aborted) return;
        let outcome: ToolOutcome;
        try {
            outcome = await access.execute({ type: "tool_call", toolCallId: tool.toolCallId, name: tool.name, arguments: tool.arguments }, {
                executionId: tool.executionId, runId: tool.runId, stepId: tool.stepId,
                signal, startSignal: starts.signal, assertCanStart: guard,
                onEvent: options.notify,
                beforeStart: () => serialize(() => journal(tool, { state: "started", leaseToken: persistence.leaseToken }, true)),
                confirmLease: () => serialize(async () => { guard(); await persistence.confirmLease(starts.signal); }),
            });
        } catch (error) {
            stop(error);
            try {
                await serialize(async () => {
                    const saved = current().tools[tool.ordinal];
                    if (error instanceof ToolOutcomeUnknown) {
                        await journal(tool, { state: "unknown" });
                    } else if (saved.progress.state === "started") {
                        // A final guard failed before invocation, including after a successful started write.
                        await journal(tool, { state: "pending" });
                    }
                });
            } catch {
                // The last confirmed started entry remains recoverable as an unknown outcome.
            }
            if (error instanceof ToolOutcomeUnknown) {
                await access.emit({ type: "toolUpdated", record: { ...error.record, status: "interrupted", error: error.message } },
                    starts.signal, options.notify);
            }
            return;
        }

        const status = outcome.record.status;
        assert(status === "completed" || status === "failed" || status === "rejected", "Invalid terminal tool status");
        observed.set(tool.executionId, outcome.message);
        if (status === "failed" && options.errorPolicy && options.errorPolicy !== "return")
            stop(new RunFromError("tool_failed", outcome.record.error ?? "Tool execution failed"));
        try {
            await serialize(() => journal(tool, { state: "settled", status, result: outcome.message.toJSON() }));
            await access.emit({ type: "toolUpdated", record: outcome.record }, starts.signal, options.notify);
            persistence.assertExecutionPath();
        } catch (error) {
            stop(error);
        }
    };

    try {
        const pending = point.tools.filter(tool => tool.progress.state === "pending");
        if (options.concurrency === "parallel") {
            const outcomes = await Promise.allSettled(pending.map(executeOne));
            for (const outcome of outcomes) if (outcome.status === "rejected") stop(outcome.reason);
        } else {
            for (const tool of pending) {
                if (starts.signal.aborted) break;
                await executeOne(tool);
            }
        }
        if (signal.aborted) stop(signal.reason);
        const head = current();
        const unpublished = head.tools.flatMap(tool => {
            const message = tool.progress.state === "settled" ? Message.fromJSON(tool.progress.result) : observed.get(tool.executionId);
            return message ? [message] : [];
        });
        if (failure) {
            const tools = failure.code === "tool_outcome_unknown" ? head.tools.filter(tool =>
                tool.progress.state === "unknown" || tool.progress.state === "started") : head.tools;
            failure = new RunFromError(failure.code, failure.message, { cause: failure.cause, tools, recovery: head });
        }
        return { point: head, failure, unpublished };
    } finally {
        signal.removeEventListener("abort", abortStarts);
    }
}

export function appendSettledRunFromTools(session: BaseSession, path: RunFromSession, point: SavedRunFromPoint): void {
    for (const tool of point.tools) {
        const progress = tool.progress;
        assert(progress.state === "settled", "All tool outcomes must be known before appending a batch");
        const message = Message.fromJSON(progress.result);
        path.commit(message, { mode: "create" });
        let args: unknown;
        try { args = JSON.parse(tool.arguments); } catch { args = undefined; }
        session.trace.tool({
            id: tool.executionId, runId: tool.runId, stepId: tool.stepId, toolCallId: tool.toolCallId, name: tool.name,
            status: progress.status, arguments: args && typeof args === "object" && !Array.isArray(args) ? args as Record<string, unknown> : {},
            resultMessageId: message.id, error: progress.status === "completed" ? undefined : message.text,
        });
    }
}
