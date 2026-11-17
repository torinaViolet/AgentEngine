import { abortable, copy, errorOf } from "../core/data";
import { Message, Role } from "../message";
import type { PromptBuilder, PromptContext, PromptSourceInput } from "../prompt";
import { assertCompleteToolHistory, samePosition, type RunFromSession } from "../session/runFromSession";
import type { TurnRecord } from "../session/trace";
import { RunFromError, type RunFromContextOptions, type RunFromResolvedSource, type RunFromThinkingPart } from "./runFromOptions";

const replyInstruction = "Continue the previous response without repeating it.";
const runInstruction = "Continue the interrupted task using the existing results. Do not repeat completed operations.";
export const runFromInstructionTag = "agent-engine:continue-instruction";

export function runFromInstruction(kind: RunFromResolvedSource["kind"], options?: RunFromContextOptions): string {
    return options?.instruction ?? (kind === "reply" ? replyInstruction : kind === "run" ? runInstruction : "");
}

export function runFromThinkingParts(
    source: RunFromResolvedSource, path: RunFromSession, turn: TurnRecord | undefined, options?: RunFromContextOptions,
): RunFromThinkingPart[] {
    const replay = options?.replayThinking ?? (source.kind === "reply" ? { scope: "reply", role: "assistant" } : false);
    if (!replay) return [];
    const history = path.history();
    const entries = path.snapshot().entries;
    let start: number;
    let end = history.length;
    if (replay.scope === "reply") {
        const entry = entries.findIndex(item => samePosition(item.position, source.position));
        if (entry < 0) throw new RunFromError("invalid_context", "The selected reply is absent from this history");
        start = entry + 1;
        end = start + 1;
    } else {
        const inputs = new Set(turn?.inputMessageIds);
        start = -1;
        for (let index = history.length - 1; index > 0; index--) {
            const message = history[index];
            if (message.role !== Role.User) continue;
            if (!inputs.delete(message.id)) break;
            start = index;
            if (!inputs.size) break;
        }
        if (start < 0) throw new RunFromError("invalid_context", "The selected history has no input for this turn");
    }
    return history.slice(start, end).flatMap((message, index) => message.parts.flatMap(part => part.type === "thinking"
        ? [{ messageId: message.id, position: entries[start + index - 1].position, partId: part.id!, text: part.text }]
        : []));
}

export async function buildRunFromContext(
    builder: PromptBuilder, source: RunFromResolvedSource, path: RunFromSession, thinkingParts: readonly RunFromThinkingPart[],
    options: RunFromContextOptions | undefined, instruction: { text: string; messageId?: string }, stepIndex: number, signal: AbortSignal,
): Promise<PromptContext> {
    signal.throwIfAborted();
    const history = path.history();
    let messages = history.map(message => message.snapshot());
    let sources: PromptSourceInput[] = [];
    if (stepIndex === 0) {
        const temporaryInstruction = instruction.messageId ? "" : instruction.text;
        const replay = options?.replayThinking;
        const role = replay && replay.role === "user" ? Role.User : Role.Assistant;
        const thinking = thinkingParts.map(part => part.text).join("\n\n");
        if (thinking) {
            const together = role === Role.User && !!temporaryInstruction;
            const content = together ? `Previous thinking:\n${thinking}\n\n${temporaryInstruction}` : thinking;
            const temporary = new Message(role, content).tag("agent-engine:temporary", "agent-engine:continue-thinking");
            if (together) temporary.tag(runFromInstructionTag);
            const position = messages.at(-1)?.id === instruction.messageId ? messages.length - 1 : messages.length;
            messages.splice(position, 0, temporary);
            const sourceMessageId = thinkingParts.every(part => part.messageId === thinkingParts[0].messageId) ? thinkingParts[0].messageId : undefined;
            sources.push({ messageId: temporary.id, sourceMessageId, injected: true, source: "runFrom.thinking" });
        }
        if (temporaryInstruction && !(thinking && role === Role.User)) {
            const temporary = Message.user(temporaryInstruction).tag("agent-engine:temporary", runFromInstructionTag);
            messages.push(temporary);
            sources.push({ messageId: temporary.id, injected: true, source: "runFrom.instruction" });
        }
    }

    try {
        if (options?.build) {
            const origins = new Map(history.map(message => [message.id, message.revision]));
            const draft: PromptContext = { messages, sources: [
                ...history.map(message => ({ messageId: message.id, sourceMessageId: message.id, sourceRevision: message.revision, injected: false })),
                ...sources.map(label => ({ ...label, injected: true })),
            ] };
            const built = await abortable(Promise.resolve(options.build({
                source: copy(source), history, thinkingParts: copy(thinkingParts), draft, stepIndex, signal,
            })), signal);
            messages = Array.isArray(built) ? built : built.messages;
            if (!Array.isArray(messages) || messages.some(message => !(message instanceof Message)))
                throw new Error("A runFrom context builder must return Message instances");
            const messageIds = new Set(messages.map(message => message.id));
            const keep = new Map(sources.filter(label => messageIds.has(label.messageId)).map(label => [label.messageId, label]));
            for (const label of Array.isArray(built) ? [] : built.sources ?? []) keep.set(label.messageId, { ...keep.get(label.messageId), ...label });
            for (const message of messages) {
                if (keep.has(message.id)) continue;
                const revision = origins.get(message.id);
                if (revision === undefined) keep.set(message.id, { messageId: message.id, injected: true });
                else if (revision !== message.revision) keep.set(message.id, { messageId: message.id, sourceMessageId: message.id, sourceRevision: revision });
            }
            sources = [...keep.values()];
        }
        signal.throwIfAborted();
        return await abortable(builder.buildContext(messages, { sources, get consume() { return !signal.aborted; } }), signal);
    } catch (error) {
        signal.throwIfAborted();
        throw new RunFromError("invalid_context", errorOf(error).message, { cause: error });
    }
}

export function validateRunFromContext(context: PromptContext): void {
    try {
        assertCompleteToolHistory(context.messages);
    } catch (error) {
        throw new RunFromError("invalid_context", errorOf(error).message, { cause: error });
    }
}
