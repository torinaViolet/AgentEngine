import { errorOf } from "../core/data";
import type { ToolCallPart } from "../message";
import type { ToolExecutionRecord } from "../session/trace";
import type { ToolEvent, ToolOutcome } from "./ToolExecutor";

interface RunFromToolContext {
    executionId: string;
    runId: string;
    stepId: string;
    signal: AbortSignal;
    startSignal: AbortSignal;
    assertCanStart(): void;
    beforeStart(): Promise<void>;
    confirmLease(): Promise<void>;
    onEvent(event: ToolEvent): Promise<void>;
}

export interface RunFromToolAccess {
    execute(call: ToolCallPart, context: RunFromToolContext): Promise<ToolOutcome>;
    emit(event: ToolEvent, signal: AbortSignal, forward: (event: ToolEvent) => Promise<void>): Promise<void>;
}

/** A handler was invoked but no serializable result was obtained. */
export class ToolOutcomeUnknown extends Error {
    constructor(cause: unknown, readonly record: ToolExecutionRecord) {
        super(errorOf(cause).message, { cause });
        this.name = "ToolOutcomeUnknown";
    }
}

export const runFromToolAccess = Symbol("runFromToolAccess");
