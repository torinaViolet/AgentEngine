const assert = require("node:assert/strict");
const vm = require("node:vm");
const { buildSync } = require("esbuild");
const bundle = buildSync({ entryPoints: ["test/browser-smoke.ts"], bundle: true, platform: "browser", format: "cjs", write: false }).outputFiles[0].text;
const sandbox = { module: { exports: {} }, console, structuredClone, TextEncoder, TextDecoder, atob, btoa, URL, Headers, FormData, Blob, Response, ReadableStream, DOMException, AbortController, setTimeout, clearTimeout };
vm.runInNewContext(bundle, sandbox, { timeout: 10000 });
const api = sandbox.module.exports;
assert.equal(sandbox.Buffer, undefined);
(async () => {
  const resolver = { async resolve() { return { base64: btoa("browser document"), mimeType: "text/plain" }; } };
  class BrowserAudioProvider extends api.Provider {
    async generateAudio() {
      const response = await this.request("audio", { body: { text: "hello" } });
      return { artifacts: [{ kind: "audio", mimeType: "audio/wav", source: { type: "bytes", bytes: await this.readBytes(response) } }] };
    }
  }
  const audio = await new BrowserAudioProvider({ baseURL: "https://fake.test", transport: async () => new Response(new Uint8Array([1, 2])) }).generateAudio();
  assert.equal(audio.artifacts[0].source.bytes.length, 2);
  const search = new api.TavilySearchProvider({
    apiKey: "fixture-key",
    transport: async request => {
      assert.equal(request.url, "https://api.tavily.com/search");
      assert.equal(request.purpose, "search");
      assert.equal(request.body.query, "browser search");
      return new Response(JSON.stringify({
        results: [{ title: "Browser search result", url: "https://example.com/", content: "Example result" }],
      }), { headers: { "content-type": "application/json" } });
    },
  });
  assert.equal((await search.search({ query: "browser search" })).results[0].title, "Browser search result");
  const youSearch = new api.YouComSearchProvider({
    apiKey: "fixture-key",
    transport: async request => {
      assert.equal(request.headers["x-api-key"], "fixture-key");
      assert.equal(request.body.query, "browser search");
      return new Response(JSON.stringify({
        results: { web: [{ title: "You.com result", url: "https://example.com/", snippets: ["Example result"] }] },
      }));
    },
  });
  assert.equal((await youSearch.search({ query: "browser search" })).results[0].snippet, "Example result");
  const webPage = { url: "https://example.com/" };
  for (const [Search, payload] of [
    [api.BraveSearchProvider, { web: { results: [{ ...webPage, description: "Brave result" }] } }],
    [api.BochaSearchProvider, { code: 200, data: { webPages: { value: [{ ...webPage, summary: "Bocha result" }] } } }],
    [api.ExaSearchProvider, { results: [{ ...webPage, highlights: ["Exa result"] }] }],
  ]) {
    const search = new Search({ transport: async () => new Response(JSON.stringify(payload)) });
    assert.equal((await search.search({ query: "browser search" })).results[0].url, webPage.url);
  }
  assert(api.Message.assistant().addVideo("appfile://video").hasMedia);
  for (const Provider of [api.OpenAIProvider, api.AnthropicProvider, api.GeminiProvider]) {
    const provider = new Provider({ mediaResolver: resolver });
    const message = api.Message.user("").addFile("attachment://test", { mimeType: "text/plain" });
    const request = await provider.buildRequest({ model: "test", messages: [message] }, false);
    assert(JSON.stringify(request.body).includes("browser document"));
  }
  const session = api.TreeSession.create("system");
  session.addUser("recover in browser");
  const run = session.trace.run("chat", session.currentTurnId);
  const path = api.RunFromSession.open(session);
  const point = {
    ...api.captureRunFromPosition(path.snapshot()),
    id: "browser-point", rootRunId: run.id, runId: run.id, turnId: run.turnId, phase: "model", tools: [],
  };
  path.close();
  const store = new api.MemoryRunFromStore();
  const lease = await store.acquire(session.id, null);
  await store.write({ lease, expectedRevision: null, writeId: "browser-write", data: {
    format: "agent-engine-run-from", version: 1, session: session.toJSON(),
    tasks: [{ rootRunId: run.id, headPointId: point.id, points: [point] }],
  } });
  await store.release(lease);
  const saved = await store.read(session.id);
  const restored = api.restoreRunFromSaveData(JSON.parse(JSON.stringify(saved.data)), session.id);
  const resumed = api.openRunFromRecovery(restored.session, restored.data.tasks[0].points[0]);
  try {
    assert.equal(resumed.history().at(-1).text, "recover in browser");
  } finally {
    resumed.close();
  }
  let requested = false;
  let executionId;
  const toolkit = new api.ToolKit().add(new api.Tool({
    name: "lookup", description: "Look up a value", parameters: { type: "object" },
    execute(_args, context) { executionId = context.toolExecutionId; return "browser tool result"; },
  }));
  const agent = new api.Agent({ mode: "agent", model: "test", toolkit, provider: {
    async generate(request) {
      if (!requested) {
        requested = true;
        return { message: api.Message.assistant([{ type: "tool_call", name: "lookup", toolCallId: "browser-call", arguments: "{}" }]) };
      }
      assert.equal(request.messages.at(-1).text, "browser tool result");
      return { message: api.Message.assistant("browser answer") };
    },
  } });
  const completed = await agent.runFrom({ from: { kind: "input", input: "browser question" } });
  assert.equal(completed.message.text, "browser answer");
  assert.equal(completed.recovery.phase, "closed");
  assert(executionId);
  assert.equal(agent.session.trace.records.tools[0].id, executionId);
  console.log("PASS: browser runtime, search, text attachments, and runFrom without Buffer or Node builtins");
})().catch(error => { console.error(error); process.exitCode = 1; });
