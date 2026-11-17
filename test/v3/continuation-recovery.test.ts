import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Agent, AgentRunError, AgentSession, TreeSession, ListSession, Message, Role, ToolKit, Tool, GenerationError, ChatProvider, RunFromError, restoreSession, type AgentResult, type CommitContext } from "../../src";

const sessions = [() => TreeSession.create(), () => ListSession.create(), () => AgentSession.create()];
const toolCall = (index: number) => Message.assistant([
  { type: "text", text: `step ${index}` },
  { type: "tool_call", toolCallId: `lookup-${index}`, name: "lookup", arguments: "{}" },
]);

describe("continuation partial recovery", () => {
  for (const makeSession of sessions) {
    for (const failure of ["network", "abort", "conflict"] as const) {
      it(`retains later partials without appending to the original reply in ${makeSession().type}: ${failure}`, async () => {
        const session = makeSession();
        let requests = 0, executions = 0;
        let agent: Agent;
        const commits: CommitContext[] = [];
        const toolkit = new ToolKit().add(Tool.define({ name: "lookup", parameters: { type: "object" }, execute: () => { executions++; return "found"; } }));
        const provider: ChatProvider = { async generate() {
          requests++;
          if (requests === 1) return { message: Message.assistant("original") };
          if (requests === 2 || requests === 3) return { message: toolCall(requests) };
          if (failure === "abort") agent.abort();
          if (failure === "conflict") session.history().find(m => m.role === Role.User)!.setText("edited");
          throw new GenerationError(new Error("connection lost"), { message: Message.assistant([
            { type: "thinking", text: "partial reasoning" },
            { type: "text", text: "partial tail" },
          ]).setMeta("thinkingSignature", "signature") });
        } };
        agent = new Agent({ provider, model: "test", session, toolkit, hooks: { beforeCommit(_message, context) { commits.push(context); } } });
        const original = (await agent.chat("question")).message!;
        const originalPartId = original.parts[0].id;
        await assert.rejects(agent.continue(), AgentRunError);
        const result = agent.lastRunState!;
        assert.equal(requests, 4);
        assert.equal(executions, 2);
        assert.equal(original.id, session.getMessage(original.id)!.id);
        assert.equal(original.parts[0].id, originalPartId);
        assert.equal(original.text, "originalstep 2");
        assert.equal(result.stopReason, failure === "conflict" ? "conflict" : failure === "abort" ? "abort" : "error");
        assert.equal(result.status, failure === "abort" ? "interrupted" : "failed");
        const runSteps = session.trace.records.steps.filter(step => step.runId === result.runId);
        assert.deepEqual(runSteps.map(step => step.status), ["completed", "completed", failure === "abort" ? "interrupted" : "failed"]);
        assert.equal(session.trace.records.tools.filter(tool => tool.runId === result.runId && tool.status === "completed").length, 2);
        if (failure === "conflict") {
          assert.equal(result.unapplied!.text, "partial tail");
          assert.equal(session.history().at(-1)!.role, Role.Tool);
        } else {
          assert.equal(result.unapplied, undefined);
          const tail = session.history().at(-1)!;
          assert.equal(tail.id, result.message!.id);
          assert.notEqual(tail.id, original.id);
          assert.equal(tail.text, "partial tail");
          assert.equal(tail.thinking, "partial reasoning");
          assert.equal(tail.metadata.thinkingSignature, "signature");
          assert.equal(commits.at(-1)!.operation, "create");
          assert.equal(commits.at(-1)!.targetMessageId, undefined);
          assert.equal(commits.at(-1)!.targetMessage, undefined);
          assert.equal(runSteps.at(-1)!.messageId, tail.id);
          assert(session.trace.records.contributions.some(item => item.stepId === runSteps.at(-1)!.id && item.messageId === tail.id && item.operation === "create"));
          if (session instanceof ListSession) assert.equal(session.rows.at(-1)!.candidates[0].messageIds.at(-1), tail.id);
        }
        assert.equal(session.isGenerating, false);
        const saved = JSON.parse(JSON.stringify(session.toJSON()));
        assert.deepEqual(JSON.parse(JSON.stringify(restoreSession(saved).toJSON())), saved);
      });
    }
    for (const aborted of [false, true]) {
      it(`keeps the initial continuation failure policy in ${makeSession().type}: aborted=${aborted}`, async () => {
        const session = makeSession();
        session.addUser("question");
        const original = session.addMessage(Message.assistant("original"));
        let agent: Agent;
        const provider: ChatProvider = { async generate() {
          if (aborted) agent.abort();
          throw new GenerationError(new Error("connection lost"), { message: Message.assistant("partial") });
        } };
        agent = new Agent({ provider, model: "test", session });
        await assert.rejects(agent.continue(), AgentRunError);
        assert.equal(original.text, aborted ? "originalpartial" : "original");
        assert.equal(session.history().at(-1)!.id, original.id);
        assert.equal(agent.lastRunState!.unapplied?.text, aborted ? undefined : "partial");
      });
    }
  }
});

describe("persisted instructions through continue and resume", () => {
  for (const makeSession of sessions) {
    it(`uses continue options with a saved User instruction in ${makeSession().type}`, async () => {
      const session = makeSession();
      const user = session.addUser("question");
      const original = session.addMessage(Message.assistant("original").appendThinking("previous thought"));
      const carryThinking = session.type !== "list";
      const instruction = "Continue with an example.";
      let publishedInstructionId: string | undefined;
      let finished: AgentResult | undefined;
      const agent: Agent = new Agent({ model: "test", session, provider: { async generate({ messages }) {
        const saved = session.history().at(-1)!;
        assert.equal(saved.role, Role.User);
        assert.equal(saved.text, instruction);
        assert.equal(messages.at(-1)?.id, saved.id);
        assert.equal(messages.some(message => message.text === "previous thought"), carryThinking);
        publishedInstructionId = saved.id;
        return { message: Message.assistant("example") };
      } }, hooks: { afterRun(result) {
        assert.equal(agent.isRunning, false);
        assert.strictEqual(agent.lastRunState, result);
      } } });
      agent.on("runFinished", event => {
        if (event.type === "runFinished" && agent.lastRunState === event.result) finished = event.result;
      });
      const result = await agent.continue({ targetMessageId: original.id, instruction, carryThinking, persistInstruction: true });
      assert.strictEqual(result, finished);
      assert.strictEqual(result, agent.lastRunState);
      assert.strictEqual(result.message, session.history().at(-1));
      assert.deepEqual(session.history().slice(1).map(message => message.text), ["question", "original", instruction, "example"]);
      assert.strictEqual(session.getMessage(original.id), original);
      const [turn] = session.trace.records.turns;
      assert.deepEqual(turn.inputMessageIds, [user.id, publishedInstructionId]);
      const [run] = session.trace.records.runs;
      assert.equal(run.kind, "continue");
      assert.equal(run.targetMessageId, original.id);
      assert.equal(run.turnId, turn.id);
    });
  }

  it("uses an interrupted legacy run as the recovery root without repeating its tool call", async () => {
    const session = TreeSession.create();
    session.addUser("other branch");
    const other = session.cursorNodeId;
    session.select(null);
    let requests = 0;
    let executions = 0;
    const toolkit = new ToolKit().add(Tool.define({ name: "lookup", parameters: { type: "object" }, execute() {
      executions++;
      return "receipt";
    } }));
    const instruction = "Continue the interrupted task. Do not repeat completed tool operations.";
    const agent = new Agent({ model: "test", session, toolkit, provider: { async generate({ messages }) {
      if (++requests === 1) return { message: toolCall(1) };
      if (requests === 2) throw new Error("network");
      assert.deepEqual(messages.map(message => message.text), ["question", "step 1", "receipt", instruction]);
      assert.equal(messages.at(-1)?.id, session.history().at(-1)?.id);
      return { message: Message.assistant("resumed") };
    } } });
    await assert.rejects(agent.chat("question"), AgentRunError);
    const interrupted = agent.lastRunState!;
    const original = session.cursorNodeId;
    const resumeSource = { kind: "run", runId: interrupted.runId } as const;
    await assert.rejects(agent.runFrom({ from: resumeSource }), (error: unknown) =>
      error instanceof RunFromError && error.code === "recovery_missing");
    session.select(other);
    await assert.rejects(agent.resume({ persistInstruction: true }), (error: unknown) =>
      error instanceof RunFromError && error.code === "session_conflict");
    assert.equal(requests, 2);
    assert.strictEqual(agent.lastRunState, interrupted);
    assert.deepEqual(session.history().map(message => message.text), ["", "other branch"]);
    session.select(original);
    const result = await agent.resume({ persistInstruction: true });
    assert.equal(result.turnId, interrupted.turnId);
    assert.equal(result.message?.text, "resumed");
    assert.strictEqual(agent.lastRunState, result);
    assert.equal(executions, 1);
    assert.equal(requests, 3);
    assert.equal(session.trace.records.runs.at(-1)?.resumedFrom, interrupted.runId);
    assert.equal(session.history().at(-2)?.text, instruction);
    await assert.rejects(agent.runFrom({ from: resumeSource }), (error: unknown) =>
      error instanceof RunFromError && error.code === "recovery_closed");
  });

  it("can save a resume instruction when the original run has only a system message", async () => {
    const session = TreeSession.create("system");
    let requests = 0;
    const agent = new Agent({ model: "test", session, provider: { async generate({ messages }) {
      if (++requests === 1) throw new Error("network");
      assert.deepEqual(messages.map(message => message.role), [Role.System, Role.User]);
      assert.equal(messages.at(-1)?.id, session.history().at(-1)?.id);
      return { message: Message.assistant("resumed") };
    } } });
    await assert.rejects(agent.run(), AgentRunError);
    const originalRunId = agent.lastRunState?.runId;
    const result = await agent.resume({ persistInstruction: true });
    assert.equal(result.message?.text, "resumed");
    assert.equal(session.trace.records.runs.at(-1)?.resumedFrom, originalRunId);
    assert.deepEqual(session.history().map(message => message.role), [Role.System, Role.User, Role.Assistant]);
  });

  it("reuses a saved continue instruction when resume is called after a model failure", async () => {
    const session = TreeSession.create();
    session.addUser("question");
    session.addMessage(Message.assistant("original"));
    const instruction = "Continue the example.";
    let requests = 0;
    const agent = new Agent({ model: "test", session, provider: { async generate({ messages }) {
      assert.deepEqual(messages.map(message => message.text), ["question", "original", instruction]);
      if (++requests === 1) throw new Error("network");
      return { message: Message.assistant("resumed") };
    } } });
    await assert.rejects(agent.continue({ instruction, persistInstruction: true }), (error: unknown) => {
      assert(error instanceof AgentRunError);
      assert(error.cause instanceof RunFromError);
      assert.equal(error.cause.code, "generation_failed");
      assert.strictEqual(agent.lastRunState, error.result);
      return true;
    });
    const stoppedAt = session.history().at(-1)!;
    const result = await agent.resume();
    assert.equal(requests, 2);
    assert.equal(result.message?.text, "resumed");
    assert.strictEqual(session.history().at(-2), stoppedAt);
    assert.deepEqual(session.history().map(message => message.text), ["", "question", "original", instruction, "resumed"]);
  });

  it("resumes a pending approval through the saved batch before persisting a new instruction", { timeout: 3000 }, async () => {
    const session = TreeSession.create();
    session.addUser("question");
    session.addMessage(Message.assistant("original"));
    let requests = 0;
    let executions = 0;
    const approved: string[] = [];
    const toolkit = new ToolKit().add(Tool.define({ name: "lookup", parameters: { type: "object" }, execute() {
      executions++;
      return "receipt";
    } }));
    const agent = new Agent({ model: "test", session, toolkit, tools: { approval: "manual" }, provider: { async generate({ messages }) {
      if (++requests === 1) return { message: toolCall(1) };
      assert.equal(messages.at(-2)?.role, Role.Tool);
      assert.equal(messages.at(-2)?.text, "receipt");
      assert.equal(messages.at(-1)?.role, Role.User);
      assert.equal(messages.at(-1)?.id, session.history().at(-1)?.id);
      return { message: Message.assistant("done") };
    } } });
    agent.on("approvalRequired", event => {
      if (event.type !== "approvalRequired") return;
      approved.push(event.request.toolExecutionId);
      if (approved.length === 1) agent.abort();
      else agent.approve(event.request.approvalId);
    });
    await assert.rejects(agent.continue({ persistInstruction: true, execution: { timeoutMs: 2000 } }), (error: unknown) =>
      error instanceof AgentRunError && error.name === "AbortError" && error.result.status === "interrupted");
    const runId = agent.lastRunState?.runId;
    assert.equal(executions, 0);
    const result = await agent.resume({ persistInstruction: true, execution: { timeoutMs: 2000 } });
    assert.equal(result.message?.text, "done");
    assert.equal(executions, 1);
    assert.equal(approved.length, 2);
    assert.equal(approved[0], approved[1]);
    assert.equal(session.trace.records.tools[0].runId, runId);
    assert.equal(session.trace.records.runs.at(-1)?.resumedFrom, runId);
    assert.equal(session.history().filter(message => message.role === Role.User).length, 3);
  });
});

describe("zero step limit", () => {
  for (const override of [false, true]) {
    it(`allows more than the default step count with ${override ? "run" : "constructor"} maxSteps=0`, async () => {
      let requests = 0, executions = 0;
      const toolkit = new ToolKit().add(Tool.define({ name: "lookup", parameters: { type: "object" }, execute: () => { executions++; return "found"; } }));
      const provider: ChatProvider = { async generate() { return { message: ++requests <= 12 ? toolCall(requests) : Message.assistant("done") }; } };
      const agent = new Agent({ provider, model: "test", mode: "tree", toolkit, execution: { maxSteps: override ? 1 : 0 } });
      const result = await agent.chat("question", override ? { execution: { maxSteps: 0 } } : {});
      assert.equal(result.status, "completed");
      assert.equal(requests, 13);
      assert.equal(executions, 12);
    });
  }
  it("still permits cancellation during an unlimited loop", async () => {
    let requests = 0, executions = 0;
    const controller = new AbortController();
    const toolkit = new ToolKit().add(Tool.define({ name: "lookup", parameters: { type: "object" }, execute: () => { executions++; if (executions === 12) controller.abort(); return "found"; } }));
    const provider: ChatProvider = { async generate() { return { message: toolCall(++requests) }; } };
    const agent = new Agent({ provider, model: "test", mode: "tree", toolkit, execution: { maxSteps: 0 } });
    await assert.rejects(agent.chat("question", { signal: controller.signal }), (error: unknown) => error instanceof AgentRunError && error.result.status === "interrupted");
    assert.equal(requests, 12);
    assert.equal(executions, 12);
    assert.equal(agent.isRunning, false);
  });
  for (const limit of [-1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    it(`rejects invalid step limit ${limit}`, async () => {
      const provider: ChatProvider = { async generate() { assert.fail("should not request"); } };
      const agent = new Agent({ provider, model: "test", mode: "tree", execution: { maxSteps: limit } });
      await assert.rejects(agent.run(), /maxSteps/);
    });
  }
});
