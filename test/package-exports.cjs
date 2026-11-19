const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");

const root = require("@notic/agent-engine");
assert(!Object.keys(require.cache).some(path => /node_modules[\\/](openai|@anthropic-ai|@google|@modelcontextprotocol)[\\/]/.test(path)), "3.0 root loaded a vendor SDK");
const nodeEntry = require("@notic/agent-engine/node");

assert.equal(typeof root.Agent, "function");
assert.equal(typeof root.Agent.prototype.runFrom, "function");
const agentEntry = require("@notic/agent-engine/agent");
for (const name of ["MemoryRunFromStore", "RunFromError", "RunFromStoreError", "InvalidRunFromRecoveryError", "restoreRunFromSaveData"]) {
  assert.equal(typeof root[name], "function");
  assert.strictEqual(root[name], agentEntry[name]);
}
assert.throws(() => root.restoreRunFromSaveData(null), root.InvalidRunFromRecoveryError);
assert.equal(typeof root.Generator, "function");
assert.equal(typeof root.Provider, "function");
assert.equal(typeof root.supportsCapability, "function");
assert(new root.OpenAIProvider() instanceof root.Provider);
assert.equal(root.Session, undefined);
assert.equal(root.Message.assistant("hello").children, undefined);
for (const entry of ["agent", "generator", "provider", "message", "session", "tool", "prompt", "search"]) {
  const subpath = require(`@notic/agent-engine/${entry}`);
  assert(Object.keys(subpath).length > 0, `Empty module: ${entry}`);
}
assert.equal(typeof require("@notic/agent-engine/legacy").Session, "function");
assert.equal(typeof require("@notic/agent-engine/legacy/adapter").OpenAIAdapter, "function");
assert.equal(typeof root.BrowserMediaResolver, "function");
assert.equal(root.DefaultMediaResolver, undefined);
assert.equal(typeof nodeEntry.DefaultMediaResolver, "function");
const searchEntry = require("@notic/agent-engine/search");
const providerEntry = require("@notic/agent-engine/provider");
for (const name of [
  "SearchProvider", "SearchError", "BochaSearchProvider", "BraveSearchProvider", "ExaSearchProvider",
  "TavilySearchProvider", "YouComSearchProvider",
]) {
  assert.equal(typeof root[name], "function");
  assert.strictEqual(root[name], searchEntry[name]);
  assert.strictEqual(root[name], providerEntry[name]);
}
assert.strictEqual(Object.getPrototypeOf(root.SearchProvider.prototype), root.Provider.prototype);

const ts = require("typescript");
const docs = readFileSync(resolve(__dirname, "../docs/API.md"), "utf8");
const runFromDocs = docs.match(/^### `runFrom\(\)`\r?\n([\s\S]*?)^## /m)?.[1];
assert(runFromDocs, "Missing runFrom API section");
const examples = Array.from(runFromDocs.matchAll(/^```ts\r?\n([\s\S]*?)^```/gm), match => match[1]);
assert(examples.length, "Missing runFrom API examples");
const searchDocs = readFileSync(resolve(__dirname, "../docs/SEARCH.md"), "utf8");
const searchExamples = Array.from(searchDocs.matchAll(/^```ts\r?\n([\s\S]*?)^```/gm), match => match[1]);
assert(searchExamples.length, "Missing search provider examples");
const types = `
import type {
  Agent, ContinueOptions, ResumeOptions,
  RunFromCommitInput, RunFromContextInput, RunFromErrorCode, RunFromOptions, RunFromRecovery, RunFromResult,
  RunFromStoreErrorCode, RunFromStoreOptions, RunFromStoredSession, RunFromStoreWrite,
  RunFromLease, RunFromSaveData, SavedRunFromPath, SavedRunFromPoint, SavedRunFromTask, SavedRunFromTool, SavedRunFromToolState
} from "@notic/agent-engine/agent";
declare const agent: Agent;
const continuation: ContinueOptions = { persistInstruction: true };
const resumption: ResumeOptions = { persistInstruction: true };
void agent.continue(continuation);
void agent.resume(resumption);
`;
const sources = new Map([...examples, types, ...searchExamples].map((code, index) => [resolve(__dirname, `api-example-${index}.mts`), code]));
const options = {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, strict: true, skipLibCheck: true, noEmit: true,
};
const host = ts.createCompilerHost(options);
const getSourceFile = host.getSourceFile;
host.getSourceFile = (name, language, ...args) => {
  const source = sources.get(resolve(name));
  return source === undefined ? getSourceFile(name, language, ...args) : ts.createSourceFile(name, source, language);
};
const program = ts.createProgram([...sources.keys()], options, host);
const diagnostics = ts.getPreEmitDiagnostics(program);
assert.equal(diagnostics.length, 0, ts.formatDiagnostics(diagnostics, host));

console.log("PASS: runtime exports and runFrom/search API examples against published types");
