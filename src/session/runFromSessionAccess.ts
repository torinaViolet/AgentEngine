import type { Message } from "../message";
import type { BaseSession } from "./BaseSession";
import type { TreeNode } from "./structures";

export type RunFromPosition =
    | { type: "tree"; nodeId: string }
    | { type: "list" | "agent"; rowId: string; candidateId: string; messageIndex: number; messageId: string };

export interface RunFromRowReference {
    rowId: string;
    candidateId: string;
}

export type RunFromSelection =
    | { type: "tree"; nodes: readonly Pick<TreeNode, "id" | "messageId">[] }
    | { type: "list" | "agent"; rows: readonly (RunFromRowReference & { messageIds: readonly string[] })[] };

export interface RunFromSessionAccess {
    system: Message;
    acquire(): () => void;
    selection(): RunFromSelection;
    isShared(messageId: string): boolean;
    fork(position: RunFromPosition): void;
    append(message: Message, candidateAt?: RunFromPosition): void;
    publish(draft: BaseSession): void;
}

/** Session internals for runFrom. This symbol is intentionally outside the package entry points. */
export const runFromSessionAccess = Symbol("runFromSessionAccess");
export const applyRunFromTrace = Symbol("applyRunFromTrace");
export const appendRunFromTurnInput = Symbol("appendRunFromTurnInput");
