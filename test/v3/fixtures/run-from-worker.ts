import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
    Agent, GenerationError, Message, RunFromError, Tool, ToolKit, TreeSession, restoreRunFromSaveData,
    type ApprovalRequest, type ChatProvider, type MessageData, type RunFromContextOptions, type RunFromErrorCode, type RunFromRecovery,
    type RunFromSaveData, type RunFromStore, type RunFromToolResolution,
} from "../../../src";
import { fileRunFromStore } from "./run-from-file-store";

type ModelReply = { text: string; partial?: boolean } | { tools: string[] };
type JournalWrite = "started" | "settled" | "closed";
type Pause = { at: "request" | "commit" | "approval" | "effect" | "result" | "write"; value?: string | number };

export interface WorkerRequest {
    sessionId?: string;
    runId?: string;
    replies: ModelReply[];
    pause?: Pause;
    otherBranch?: boolean;
    switchBranchDuringTool?: string;
    manualApproval?: boolean;
    context?: Omit<RunFromContextOptions, "build">;
    toolResolutions?: RunFromToolResolution[];
    loseAcknowledgements?: JournalWrite[];
}

export type WorkerMessage = { pid: number; sessionId: string } & (
    | { type: "paused"; at: Pause["at"]; cursor: string | null; value?: Pause["value"] }
    | { type: "completed"; runId: string }
    | { type: "rejected"; code: RunFromErrorCode; recovery?: RunFromRecovery; toolIds?: string[] }
);

type EventData =
    | { type: "request"; messages: MessageData[] }
    | { type: "approval"; request: ApprovalRequest }
    | { type: "invoked" | "effect"; key: string; executionId: string }
    | { type: "lost_ack"; stage: JournalWrite; writeId: string; revision: number }
    | { type: "committed"; messageId: string };

export type WorkerEvent = EventData & { pid: number };

export const leaseMs = 30_000;
export const usage = { inputTokens: 4, outputTokens: 2, totalTokens: 6 };

export function workerStore(directory: string) {
    return fileRunFromStore(join(directory, "checkpoint.json"), () => Number(readFileSync(join(directory, "clock"), "utf8")), leaseMs);
}

export function headPoint(data: RunFromSaveData) {
    assert.equal(data.tasks.length, 1);
    const [task] = data.tasks;
    const point = task.points.find(point => point.id === task.headPointId);
    assert(point);
    return point;
}

export function workerEvents(directory: string): WorkerEvent[] {
    const file = join(directory, "events.jsonl");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
}

async function send(message: WorkerMessage): Promise<void> {
    assert(process.send);
    await new Promise<void>((resolve, reject) => process.send!(message, error => error ? reject(error) : resolve()));
}

async function run(directory: string, options: WorkerRequest): Promise<void> {
    const storage = workerStore(directory);
    const saved = options.sessionId ? await storage.read(options.sessionId) : undefined;
    if (options.sessionId) assert(saved, "Missing saved session");
    const session = saved ? restoreRunFromSaveData(saved.data, options.sessionId).session : TreeSession.create("system");
    assert(session instanceof TreeSession);
    const identity = { pid: process.pid, sessionId: session.id };
    const log = (event: EventData) => appendFileSync(join(directory, "events.jsonl"), JSON.stringify({ ...event, pid: process.pid }) + "\n");
    let otherBranch: string | null = null;
    if (options.otherBranch) {
        session.addUser("alternate branch");
        otherBranch = session.cursorNodeId;
        session.select(null);
    }

    const pause = async (at: Pause["at"], value?: Pause["value"]) => {
        if (options.pause?.at !== at || options.pause.value !== value) return;
        const next = once(process, "message");
        await send({ type: "paused", ...identity, at, value, cursor: session.cursorNodeId });
        const [instruction] = await next;
        assert.equal(instruction, "continue");
    };

    let previous = saved && headPoint(saved.data);
    const faults = new Set(options.loseAcknowledgements);
    const store: RunFromStore = {
        read: sessionId => storage.read(sessionId), acquire: (sessionId, revision) => storage.acquire(sessionId, revision),
        renew: lease => storage.renew(lease), release: lease => storage.release(lease),
        async write(input) {
            const receipt = await storage.write(input);
            const point = headPoint(receipt.data);
            const changed = point.phase === "tools" && point.tools.find(tool => {
                if (tool.progress.state !== "started" && tool.progress.state !== "settled") return false;
                return previous?.tools.find(old => old.executionId === tool.executionId)?.progress.state !== tool.progress.state;
            });
            previous = point;
            const stage = point.phase === "closed" ? "closed" : changed && changed.progress.state;
            if (stage === "started" || stage === "settled" || stage === "closed") {
                await pause("write", stage);
                if (faults.delete(stage)) {
                    log({ type: "lost_ack", stage, revision: receipt.revision, writeId: receipt.lastWriteId });
                    throw new Error("Response lost after committing the transaction");
                }
            }
            return receipt;
        },
    };

    let requestCount = 0;
    const provider: ChatProvider = { async generate({ messages }) {
        const index = requestCount++;
        log({ type: "request", messages: messages.map(message => message.toJSON()) });
        await pause("request", index);
        const reply = options.replies[index];
        assert(reply, "No scripted reply for the received request");
        if ("tools" in reply) {
            return { usage, finishReason: "tool_calls", message: Message.assistant(reply.tools.map((key, index) => ({
                type: "tool_call", name: "lookup", toolCallId: `call-${index}`, arguments: JSON.stringify({ key }),
            }))) };
        }
        const message = Message.assistant(reply.text);
        if (reply.partial) {
            message.appendThinking("saved thought");
            throw new GenerationError(new DOMException("Interrupted stream", "AbortError"), { message, usage });
        }
        return { message, usage, finishReason: "stop" };
    } };
    const toolkit = new ToolKit().add(Tool.define<{ key: string }>({
        name: "lookup", description: "Save a test receipt",
        parameters: { type: "object", required: ["key"], properties: { key: { type: "string" } } },
        async execute({ key }, { toolExecutionId: executionId }) {
            log({ type: "invoked", key, executionId });
            const file = join(directory, `${executionId}.receipt`);
            try {
                writeFileSync(file, key.toUpperCase(), { flag: "wx" });
                log({ type: "effect", key, executionId });
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            }
            if (options.switchBranchDuringTool === key) {
                assert(otherBranch);
                session.select(otherBranch);
            }
            await pause("effect", key);
            return readFileSync(file, "utf8");
        },
    }));
    const agent = new Agent({ session, provider, toolkit, model: "test",
        tools: { approval: options.manualApproval ? "manual" : "auto" },
        hooks: { afterCommit: () => pause("commit") },
    });
    agent.on("approvalRequired", async event => {
        if (event.type !== "approvalRequired") return;
        log({ type: "approval", request: event.request });
        await pause("approval");
        agent.approve(event.request.approvalId);
    });
    agent.on("toolUpdated", async event => {
        if (event.type === "toolUpdated" && event.record.status === "completed")
            await pause("result", event.record.toolCallId);
    });
    agent.on("messageCommitted", event => {
        if (event.type === "messageCommitted") log({ type: "committed", messageId: event.message.id });
    });
    try {
        const result = await agent.runFrom({
            store, from: options.runId ? { kind: "run", runId: options.runId } : { kind: "input", input: "test task" },
            context: options.context, toolResolutions: options.toolResolutions,
        });
        await send({ ...identity, type: "completed", runId: result.runId });
    } catch (error) {
        if (!(error instanceof RunFromError)) throw error;
        await send({ ...identity, type: "rejected", code: error.code, recovery: error.recovery, toolIds: error.tools?.map(tool => tool.executionId) });
    }
}

if (require.main === module) {
    process.once("message", (request: WorkerRequest) => {
        void run(process.argv[2], request).catch(error => {
            console.error(error);
            process.exitCode = 1;
        }).finally(() => process.disconnect?.());
    });
}
