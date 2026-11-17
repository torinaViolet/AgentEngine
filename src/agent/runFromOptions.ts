import type { Message, MessageContent } from "../message";
import type { PromptContext, PromptTransformResult } from "../prompt";
import type { RunFromCommitDecision, RunFromPosition } from "../session/runFromSession";
import type { AgentResult, RunOptions } from "./Agent";
import type { RunFromRecovery, SavedRunFromTool, SettledToolStatus } from "./runFromRecovery";
import type { RunFromStore } from "./runFromStore";

export type { RunFromCommitDecision, RunFromPosition } from "../session/runFromSession";

export type RunFromSource =
    | { kind: "input"; input: MessageContent | Message }
    | { kind: "reply"; position: RunFromPosition; fork?: boolean }
    | { kind: "run"; runId: string; afterStepId?: string; fork?: boolean };

export interface RunFromResolvedSource {
    kind: RunFromSource["kind"];
    position: RunFromPosition;
    turnId?: string;
    fromRunId?: string;
    fromStepId?: string;
}

export interface RunFromThinkingPart {
    position: RunFromPosition;
    messageId: string;
    partId: string;
    text: string;
}

export interface RunFromContextInput {
    source: RunFromResolvedSource;
    history: readonly Message[];
    thinkingParts: readonly RunFromThinkingPart[];
    draft: PromptContext;
    stepIndex: number;
    signal: AbortSignal;
}

export interface RunFromContextOptions {
    instruction?: string;
    /** Saves a nonempty instruction as a User message before the first new model request. */
    persistInstruction?: boolean;
    replayThinking?: false | { scope: "reply" | "turn"; role: "assistant" | "user" };
    build?: (input: RunFromContextInput) => Message[] | PromptTransformResult | Promise<Message[] | PromptTransformResult>;
}

export interface RunFromCommitInput {
    source: RunFromResolvedSource;
    currentEnd: RunFromPosition;
    generated: Message;
    stepIndex: number;
    partial: boolean;
    signal?: AbortSignal;
}

export type RunFromCommit = RunFromCommitDecision | ((input: RunFromCommitInput) =>
    RunFromCommitDecision | Promise<RunFromCommitDecision>);

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export type RunFromToolResolution =
    | { executionId: string; action: "record"; status: SettledToolStatus; value: JsonValue }
    | { executionId: string; action: "retry" };

export interface RunFromOptions extends RunOptions {
    from: RunFromSource;
    context?: RunFromContextOptions;
    commit?: RunFromCommit;
    /** Uses an Agent-local memory store when omitted. Use a persistent adapter for process recovery. */
    store?: RunFromStore;
    /** Resolves every unknown tool in the saved batch before any pending calls start. */
    toolResolutions?: readonly RunFromToolResolution[];
}

export interface RunFromResult extends AgentResult {
    /** The latest confirmed checkpoint for this run. */
    recovery: RunFromRecovery;
}

export type RunFromErrorCode =
    | "invalid_options" | "unsupported_session" | "session_busy" | "session_conflict"
    | "recovery_missing" | "recovery_closed" | "invalid_recovery" | "later_tool_activity"
    | "invalid_context" | "invalid_commit" | "invalid_tool_resolution" | "tool_outcome_unknown"
    | "storage_failed" | "abort" | "timeout" | "max_steps" | "generation_failed"
    | "tool_failed" | "hook_failed";

export class RunFromError extends Error {
    readonly result?: RunFromResult;
    readonly recovery?: RunFromRecovery;
    readonly tools?: readonly SavedRunFromTool[];

    constructor(readonly code: RunFromErrorCode, message: string, details: {
        result?: RunFromResult; recovery?: RunFromRecovery; tools?: readonly SavedRunFromTool[]; cause?: unknown;
    } = {}) {
        super(message, { cause: details.cause });
        this.name = "RunFromError";
        this.result = details.result;
        this.recovery = details.recovery;
        this.tools = details.tools;
    }
}
