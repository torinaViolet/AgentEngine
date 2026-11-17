import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AgentSession, ListSession, Message, SessionConflictError, TreeSession, prepareContinuation, restoreSession } from "../../src";
import { RunFromSession, type RunFromPosition, type RunFromSessionOptions } from "../../src/session/runFromSession";
import type { SessionLike } from "../../src";

const lists = [
    { name: "sequence list", create: () => ListSession.create() },
    { name: "turn list", create: () => ListSession.create({ candidateUnit: "turn" }) },
    { name: "agent session", create: () => AgentSession.create() },
];
const sessions = [{ name: "tree", create: () => TreeSession.create() }, ...lists];

function withPath<T>(session: SessionLike, action: (path: RunFromSession) => T, options?: RunFromSessionOptions): T {
    const path = RunFromSession.open(session, options);
    try {
        return action(path);
    } finally {
        path.close();
    }
}

function tail(session: SessionLike): RunFromPosition {
    return withPath(session, path => {
        const position = path.snapshot().position;
        assert(position);
        return position;
    });
}

function toolRequest(...ids: string[]): Message {
    return Message.assistant(ids.map(toolCallId => ({ type: "tool_call", toolCallId, name: "lookup", arguments: "{}" })));
}

describe("runFrom session positions and writes", () => {
    for (const { name, create } of sessions) {
        it(`creates at the selected tail and appends in place in ${name}`, () => {
            const session = create();
            const input = session.addUser("question");
            const target = Message.assistant("first");
            withPath(session, path => {
                assert.deepEqual(path.history().map(message => message.text), ["", "question"]);
                assert.equal(path.snapshot().entries.at(-1)?.messageId, input.id);
                assert.throws(() => path.commit(target, { mode: "append" }), /final assistant reply/);
                assert.deepEqual(path.commit(target, { mode: "create" }).created, [target]);
                const position = path.snapshot().position;
                assert(position);

                const draftHistory = path.history();
                draftHistory[1].setText("request only");
                input.tag("visible").setMeta("owner", "business");
                assert.equal(path.history()[1].text, "question");
                assert.equal(path.history()[1].metadata.owner, "business");

                const result = path.commit(Message.assistant(" second"), { mode: "append", at: position });
                assert.strictEqual(result.message, target);
                assert.deepEqual(result.created, []);
                assert.equal(target.text, "first second");
                assert.deepEqual(path.snapshot().position, position);
                assert.equal(path.snapshot().entries.at(-1)?.requestRevision, target.requestRevision);
                assert.equal(session.trace.records.turns.length, 1);
            });
            if (session instanceof ListSession) assert.equal(session.rows.length, session.candidateUnit === "sequence" ? 2 : 1);
            assert.deepEqual(restoreSession(session.toJSON()).history().map(message => message.text), ["", "question", "first second"]);
        });

        it(`keeps the tool carrier and result after the reply in ${name}`, () => {
            const session = create();
            session.addUser("question");
            const target = session.addMessage(Message.assistant("first"));
            const position = tail(session);
            const generated = Message.assistant([
                { type: "text", text: " second" },
                { type: "thinking", text: "lookup reasoning", metadata: { thinkingSignature: "signed" } },
                { type: "tool_call", toolCallId: "lookup", name: "lookup", arguments: "{}" },
            ]);
            const toolResult = Message.tool("lookup", "found");
            withPath(session, path => {
                const result = path.commit(generated, { mode: "append" });
                assert.strictEqual(result.message, target);
                assert.equal(target.text, "first second");
                assert.equal(target.thinking, "");
                assert.equal(target.toolCalls.length, 0);
                assert.equal(result.created.length, 1);
                const [carrier] = result.created;
                assert.equal(carrier.id, generated.id);
                assert.equal(carrier.thinking, "lookup reasoning");
                const thinking = carrier.parts.find(part => part.type === "thinking");
                assert.equal(thinking?.metadata?.thinkingSignature, "signed");

                path.commit(toolResult, { mode: "create" });
                const answer = Message.assistant("done");
                path.commit(answer, { mode: "create" });
                assert.deepEqual(path.history().slice(-4).map(message => message.id), [target.id, carrier.id, toolResult.id, answer.id]);
                const end = path.snapshot().position!;
                if (position.type !== "tree" && end.type !== "tree") assert.equal(end.candidateId, position.candidateId);
            }, { position });
        });

        it(`rejects edits and a new tail before writing in ${name}`, () => {
            const session = create();
            const input = session.addUser("question");
            const target = session.addMessage(Message.assistant("original"));
            withPath(session, path => {
                const evidence = path.snapshot();
                evidence.entries[0].requestRevision = 999;
                path.assertUnchanged();
                input.setText("edited");
                assert.throws(() => path.commit(Message.assistant(" stale"), { mode: "append" }), SessionConflictError);
                assert.equal(target.text, "original");
            });
            if (session instanceof ListSession) session.acceptHistory();
            withPath(session, path => {
                session.systemPrompt = "new system prompt";
                assert.throws(() => path.assertUnchanged(), SessionConflictError);
            });
            if (session instanceof ListSession) session.acceptHistory();
            withPath(session, path => {
                session.addUser("new input");
                assert.throws(() => path.commit(Message.assistant("stale"), { mode: "create" }), SessionConflictError);
                assert.equal(session.history().at(-1)?.text, "new input");
            });
        });
    }

    it("rebases a staged continuation on business metadata without changing the target identity", () => {
        const session = TreeSession.create();
        const target = session.addMessage(Message.assistant("original"));
        const generated = Message.assistant(" more");
        const { draft } = prepareContinuation(target, generated);
        const baseline = draft.snapshot();
        draft.setText("formatted result").setMeta("layout", "compact");
        withPath(session, path => {
            target.setMeta("concurrent", true).tag("kept");
            const result = path.commit(generated, { mode: "append" }, { draft, baseline });
            assert.strictEqual(result.message, target);
            assert.equal(target.text, "formatted result");
            assert.deepEqual(target.metadata, { concurrent: true, layout: "compact" });
            assert.deepEqual(target.tags, ["kept"]);
        });
    });

    it("does not overwrite a second occurrence of the same tree message", () => {
        const session = TreeSession.create();
        session.addUser("question");
        const parent = session.cursorNodeId!;
        const shared = session.addMessage(Message.assistant("shared"));
        const first = tail(session);
        session.select(parent);
        session.addMessage(shared);
        const second = tail(session);
        assert.notDeepEqual(first, second);

        const response = Message.assistant("on the second node");
        withPath(session, path => {
            assert.throws(() => path.commit(response, { mode: "append" }), /shared message/);
            assert.throws(() => path.commit(response, { mode: "create", at: first }), SessionConflictError);
            assert.equal(session.getMessage(response.id), undefined);
            path.commit(response, { mode: "create", at: second });
        }, { position: second });
        assert.deepEqual(session.history().slice(-2).map(message => message.text), ["shared", "on the second node"]);
        assert.equal(first.type, "tree");
        session.select(first.nodeId);
        assert.equal(session.history().at(-1)?.text, "shared");
    });

    for (const { name, create } of lists) {
        it(`writes to the selected candidate when two candidates share a message in ${name}`, () => {
            const session = create();
            session.addUser("question");
            const shared = session.addMessage(Message.assistant("shared"));
            const row = session.rows.at(-1)!;
            const originalId = row.selectedCandidateId;
            const original = row.candidates.find(candidate => candidate.id === originalId)!;
            const first = tail(session);
            const selectedId = session.addCandidate(row.id, original.messageIds.map(id => session.getMessage(id)!));
            const second = tail(session);
            assert.notDeepEqual(first, second);
            const request = toolRequest("lookup");
            const result = Message.tool("lookup", "found");
            const final = Message.assistant("ready");

            withPath(session, path => {
                session.select(row.id, originalId);
                assert.throws(() => path.assertUnchanged(), SessionConflictError);
            }, { position: second });
            assert.throws(() => RunFromSession.open(session, { position: second }), SessionConflictError);
            session.select(row.id, selectedId);

            withPath(session, path => {
                assert.throws(() => path.commit(request, { mode: "append" }), /shared message/);
                assert.throws(() => path.commit(request, { mode: "create", at: first }), SessionConflictError);
                assert.equal(session.getMessage(request.id), undefined);
                path.commit(request, { mode: "create", at: second });
                path.commit(result, { mode: "create" });
                path.commit(final, { mode: "create" });
            }, { position: second });

            const updated = session.rows.find(item => item.id === row.id)!;
            assert.deepEqual(updated.candidates.find(candidate => candidate.id === originalId)?.messageIds, original.messageIds);
            assert.deepEqual(updated.candidates.find(candidate => candidate.id === selectedId)?.messageIds,
                [...original.messageIds, request.id, result.id, final.id]);
            assert.equal(shared.text, "shared");
        });
    }

    it("rejects a switched node even when both selections refer to the same message", () => {
        const session = TreeSession.create();
        const parent = session.addUser("question");
        const root = session.cursorNodeId!;
        const shared = session.addMessage(Message.assistant("shared"));
        const first = session.cursorNodeId!;
        session.select(root);
        session.addMessage(shared);
        const second = session.cursorNodeId!;

        const anchor: RunFromPosition = { type: "tree", nodeId: first };
        assert.throws(() => RunFromSession.open(session, { position: anchor, fork: true }), SessionConflictError);
        assert.equal(session.isGenerating, false);
        assert.equal(session.cursorNodeId, second);
        session.select(first);
        withPath(session, path => {
            assert.equal(path.history()[1].id, parent.id);
            session.select(second);
            assert.throws(() => path.assertUnchanged(), SessionConflictError);
        }, { position: anchor });
    });

    it("does not write a carrier onto a branch selected in a message observer", () => {
        const session = TreeSession.create();
        session.addUser("question");
        const parent = session.cursorNodeId!;
        const target = session.addMessage(Message.assistant("A"));
        const first = session.cursorNodeId!;
        const secondReply = Message.assistant("B");
        session.select(parent);
        session.addMessage(secondReply);
        const second = session.cursorNodeId!;
        session.select(first);
        const off = target.onChange(() => session.select(second));
        const generated = toolRequest("lookup");

        try {
            withPath(session, path => {
                assert.throws(() => path.commit(generated, { mode: "append" }), SessionConflictError);
                assert.strictEqual(session.history().at(-1), secondReply);
                assert.equal(session.nodeFor(generated.id)?.parentId, first);
            });
        } finally {
            off();
        }
    });

    it("shares the busy guard with existing generation and releases only its own handle", () => {
        const session = TreeSession.create();
        session.beginGeneration();
        assert.throws(() => RunFromSession.open(session), /active generation/);
        session.endGeneration();

        const first = RunFromSession.open(session);
        try {
            assert.equal(session.isGenerating, true);
            assert.throws(() => session.beginGeneration(), /active generation/);
        } finally {
            first.close();
        }
        withPath(session, second => {
            first.close();
            assert.equal(session.isGenerating, true);
            assert.throws(() => first.commit(Message.assistant("late"), { mode: "create" }), /closed/);
            second.assertUnchanged();
        });
        assert.equal(session.isGenerating, false);
    });
});

describe("runFrom forks and bounded history", () => {
    it("creates from an earlier tree node without replacing the old branch", () => {
        const session = TreeSession.create();
        session.addUser("question");
        session.addMessage(Message.assistant("first"));
        const position = tail(session);
        const old = session.addMessage(Message.assistant("old suffix"));
        const oldCursor = session.cursorNodeId;
        const before = session.toJSON();
        assert.throws(() => RunFromSession.open(session, { position }), SessionConflictError);
        assert.deepEqual(session.toJSON(), before);

        const forked = Message.assistant("new suffix");
        withPath(session, path => {
            assert.deepEqual(path.history().map(message => message.text), ["", "question", "first"]);
            path.commit(forked, { mode: "create" });
        }, { position, fork: true });
        assert.equal(position.type, "tree");
        assert.equal(session.nodeFor(forked.id)?.parentId, position.nodeId);
        assert.equal(session.nodeFor(old.id)?.parentId, position.nodeId);
        assert.strictEqual(session.history().at(-1), forked);
        session.select(oldCursor);
        assert.strictEqual(session.history().at(-1), old);
    });

    for (const { name, create } of lists) {
        it(`forks inside a candidate and preserves its suffix and downstream rows in ${name}`, () => {
            const session = create();
            session.addUser("first input");
            const reply = session.addMessage(Message.assistant("initial reply"));
            const position = tail(session);
            const oldSuffix = Message.assistant("old reply suffix");
            withPath(session, path => path.commit(oldSuffix, { mode: "create" }), { position });
            session.addUser("later input");
            session.addMessage(Message.assistant("later reply"));
            if (position.type === "tree") throw new Error("Expected a list position");
            const index = session.rows.findIndex(row => row.id === position.rowId);
            const before = session.rows;
            const previousCandidate = before[index].candidates.find(candidate => candidate.id === position.candidateId)!;

            const checkpoint = withPath(session, path => {
                assert.deepEqual(path.history().map(message => message.text), ["", "first input", "initial reply"]);
                assert.throws(() => path.commit(Message.assistant("invalid merge"), { mode: "append" }), /shared message/);
                path.commit(toolRequest("lookup"), { mode: "create" });
                path.commit(Message.tool("lookup", "found"), { mode: "create" });
                path.commit(Message.assistant("forked reply"), { mode: "create" });
                return path.snapshot();
            }, { position, fork: true });

            const after = session.rows;
            const forkId = after[index].selectedCandidateId;
            assert.notEqual(forkId, position.candidateId);
            assert.deepEqual(after[index].candidates.find(candidate => candidate.id === position.candidateId), previousCandidate);
            const fork = after[index].candidates.find(candidate => candidate.id === forkId)!;
            assert.equal(fork.turnId, previousCandidate.turnId);
            assert.equal(fork.messageIds.includes(reply.id), true);
            assert.equal(fork.messageIds.includes(oldSuffix.id), false);
            assert.deepEqual(after.slice(index + 1), before.slice(index + 1));
            assert.deepEqual(session.staleRowIds, before.slice(index + 1).map(row => row.id));

            const restored = restoreSession(JSON.parse(JSON.stringify(session.toJSON())));
            assert(restored instanceof ListSession);
            withPath(restored, path => {
                assert.deepEqual(path.snapshot(), checkpoint);
                assert.deepEqual(path.history().map(message => message.text), ["", "first input", "initial reply", "", "found", "forked reply"]);
                const excluded = checkpoint.excludedRows.at(-1)!;
                restored.addCandidate(excluded.rowId, [Message.assistant("different later choice")]);
                assert.throws(() => path.assertUnchanged(), SessionConflictError);
            }, { position: checkpoint.position, excludedRows: checkpoint.excludedRows });
        });
    }

    it("rejects a cut inside a tool batch and accepts a closed batch with reused IDs", () => {
        const session = TreeSession.create();
        session.addUser("question");
        session.addMessage(toolRequest("repeat", "other"));
        session.addMessage(Message.tool("repeat", "first result"));
        const open = tail(session);
        session.addMessage(Message.tool("other", "second result"));
        session.addMessage(toolRequest("repeat"));
        session.addMessage(Message.tool("repeat", "third result"));
        const closed = tail(session);
        session.addMessage(Message.assistant("old final"));
        const before = session.toJSON();

        assert.throws(() => RunFromSession.open(session, { position: open, fork: true }), /complete tool-call history/);
        assert.equal(session.isGenerating, false);
        assert.deepEqual(session.toJSON(), before);
        withPath(session, path => {
            assert.deepEqual(path.history().slice(-3).map(message => message.text), ["second result", "", "third result"]);
            path.commit(Message.assistant("new final"), { mode: "create" });
        }, { position: closed, fork: true });
        assert.equal(session.history().at(-1)?.text, "new final");
    });

    it("validates the position index and the chosen list prefix before any write", () => {
        const session = ListSession.create();
        const input = session.addUser("question");
        session.addMessage(Message.assistant("original"));
        const position = tail(session);
        if (position.type === "tree") throw new Error("Expected a list position");
        assert.throws(() => RunFromSession.open(session, { position: { ...position, messageIndex: 1 }, fork: true }), SessionConflictError);
        assert.equal(session.isGenerating, false);
        input.setText("changed");
        const before = session.toJSON();
        assert.throws(() => RunFromSession.open(session, { position, fork: true }), SessionConflictError);
        assert.deepEqual(session.toJSON(), before);
        assert.equal(session.isGenerating, false);
    });

    it("leaves a prepared legacy regeneration available to the legacy entry", () => {
        const session = ListSession.create();
        session.addUser("question");
        session.addMessage(Message.assistant("original"));
        const replyRow = session.rows.at(-1)!;
        session.regenerate(replyRow.id);
        assert.throws(() => RunFromSession.open(session), SessionConflictError);
        assert.equal(session.isGenerating, false);
        session.beginGeneration();
        try {
            assert.equal(session.history().at(-1)?.text, "question");
            session.appendGenerated(Message.assistant("regenerated"));
        } finally {
            session.endGeneration();
        }
        assert.equal(session.rows.at(-1)?.candidates.length, 2);
        assert.equal(session.history().at(-1)?.text, "regenerated");
    });
});
