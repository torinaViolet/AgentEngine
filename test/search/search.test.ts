import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Agent, Message, Role, Tool, ToolKit } from "../../src";
import { Provider } from "../../src/provider";
import {
    SearchProvider, TavilySearchProvider, YouComSearchProvider,
    type SearchOptions, type SearchRequest, type SearchResponse, type WebSearchProvider,
} from "../../src/search";

class FixtureSearchProvider extends SearchProvider {
    search(request: SearchRequest, { signal }: SearchOptions = {}): Promise<SearchResponse> {
        return this.requestJSON<SearchResponse>("search", {
            method: "POST",
            body: { ...request },
            signal,
            purpose: "search",
        });
    }
}

describe("search providers", () => {
    it("uses shared authentication, cancellation signals, and transport for a custom search service", async () => {
        const request: SearchRequest = { query: "AI & C++ 你好", limit: 1, language: "zh-CN", region: "CN" };
        const { signal } = new AbortController();
        const expected: SearchResponse = {
            query: request.query,
            provider: "fixture",
            results: [{ title: "AI & 世界", url: "https://example.com/ai", snippet: "Example search result" }],
        };
        const search = new FixtureSearchProvider({
            baseURL: "https://fixture.test/api",
            apiKey: () => "fixture-key",
            transport: async wire => {
                assert.equal(wire.url, "https://fixture.test/api/search");
                assert.equal(wire.method, "POST");
                assert.equal(wire.purpose, "search");
                assert.equal(wire.stream, false);
                assert.equal(wire.signal, signal);
                assert.equal(wire.headers.authorization, "Bearer fixture-key");
                assert.deepEqual(wire.body, request);
                return new Response(JSON.stringify(expected), { headers: { "content-type": "application/json" } });
            },
        });

        assert(search instanceof Provider);
        assert.deepEqual(await search.search(request, { signal }), expected);
    });

    it("makes results from a structural search provider available on the Agent's next model call", async () => {
        const expected: SearchResponse = {
            query: "AI",
            provider: "fixture",
            results: [{ title: "AI guide", url: "https://example.com/ai", snippet: "Introduction to AI" }],
        };
        const search: WebSearchProvider = {
            async search(request) {
                assert.deepEqual(request, { query: "AI", limit: 1 });
                return expected;
            },
        };
        const toolkit = new ToolKit().add(Tool.define<{ query: string }>({
            name: "web_search",
            parameters: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
            execute: ({ query }, context) => search.search({ query, limit: 1 }, { signal: context.signal }),
        }));
        const agent = new Agent({
            model: "simulated",
            mode: "agent",
            toolkit,
            provider: {
                async generate({ messages, tools }) {
                    assert.equal(tools?.[0].name, "web_search");
                    const last = messages.at(-1)!;
                    if (last.role === Role.User) {
                        return { message: Message.assistant([
                            { type: "tool_call", name: "web_search", toolCallId: "search-1", arguments: '{"query":"AI"}' },
                        ]) };
                    }

                    assert.equal(last.role, Role.Tool);
                    assert.deepEqual(JSON.parse(last.text), expected);
                    return { message: Message.assistant("Got the search result") };
                },
            },
        });

        assert.equal((await agent.chat("Search for AI")).message?.text, "Got the search result");
    });
});

describe("TavilySearchProvider", () => {
    it("uses Tavily Bearer authentication and maps ranked results into the search contract", async () => {
        const { signal } = new AbortController();
        const provider = new TavilySearchProvider({
            apiKey: async () => "fixture-key",
            transport: async request => {
                assert.equal(request.url, "https://api.tavily.com/search");
                assert.equal(request.method, "POST");
                assert.equal(request.headers.authorization, "Bearer fixture-key");
                assert.equal(request.headers["content-type"], "application/json");
                assert.equal(request.signal, signal);
                assert.equal(request.purpose, "search");
                assert.equal(request.stream, false);
                assert.deepEqual(request.body, {
                    query: "TypeScript 手册",
                    max_results: 1,
                    search_depth: "basic",
                    auto_parameters: false,
                    language: "zh-cn",
                    country: "united states",
                });
                return new Response(JSON.stringify({
                    results: [
                        { title: "Handbook", url: "https://example.com/handbook", content: "TypeScript reference", score: 0.9 },
                        { title: "Second result", url: "https://example.com/second", content: "Additional material" },
                    ],
                }));
            },
        });

        assert.deepEqual(
            await provider.search({ query: " TypeScript 手册 ", limit: 1, language: "zh-CN", region: "United States" }, { signal }),
            {
                query: "TypeScript 手册",
                provider: "tavily",
                results: [{ title: "Handbook", url: "https://example.com/handbook", snippet: "TypeScript reference" }],
            },
        );
    });

    it("supports a custom endpoint, the default limit and zero results", async () => {
        const requestedLimits: unknown[] = [];
        const provider = new TavilySearchProvider({
            baseURL: "https://relay.test/api/",
            transport: async request => {
                assert.equal(request.url, "https://relay.test/api/search");
                requestedLimits.push((request.body as Record<string, unknown>).max_results);
                return new Response('{"results":[]}');
            },
        });
        assert.deepEqual((await provider.search({ query: "x" })).results, []);
        assert.deepEqual((await provider.search({ query: "x", limit: 0 })).results, []);
        assert.deepEqual(requestedLimits, [10, 0]);
    });

    it("rejects invalid queries and limits before sending a request", async () => {
        const provider = new TavilySearchProvider({ transport: async () => { assert.fail("Unexpected Tavily request"); } });
        await assert.rejects(provider.search({ query: " " }), /query must not be empty/);
        for (const limit of [-1, 1.5, 21]) {
            await assert.rejects(provider.search({ query: "x", limit }), /limit must be an integer between 0 and 20/);
        }
    });

    it("reports upstream HTTP status without including the response body", async () => {
        for (const [status, code] of [[401, "SEARCH_HTTP"], [403, "SEARCH_BLOCKED"], [429, "SEARCH_BLOCKED"], [500, "SEARCH_HTTP"]] as const) {
            const provider = new TavilySearchProvider({ transport: async () => new Response("private fixture", { status }) });
            await assert.rejects(provider.search({ query: "x" }), {
                name: "SearchError",
                code,
                status,
                message: `Tavily search returned HTTP ${status}`,
            });
        }
    });

    it("rejects invalid JSON and malformed search results", async () => {
        for (const body of ["not json", "{}", '{"results":[{"title":"Example","url":"https://example.com/"}]}']) {
            const provider = new TavilySearchProvider({ transport: async () => new Response(body) });
            await assert.rejects(provider.search({ query: "x" }), { code: "SEARCH_PARSE" });
        }
    });

    it("keeps the caller's cancellation reason if the transport stalls", async () => {
        const controller = new AbortController();
        const reason = new Error("Stop search");
        const provider = new TavilySearchProvider({
            transport: () => {
                controller.abort(reason);
                return new Promise<Response>(() => {});
            },
        });
        await assert.rejects(provider.search({ query: "x" }, { signal: controller.signal }), error => error === reason);
    });
});

describe("YouComSearchProvider", () => {
    it("posts a plain web search with X-API-Key and maps the ranked snippets", async context => {
        const { signal } = new AbortController();
        context.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
            assert.equal(url, "https://ydc-index.io/v1/search");
            assert.equal(init.method, "POST");
            assert.equal(init.redirect, "error");
            assert.equal(init.signal, signal);
            const headers = new Headers(init.headers);
            assert.equal(headers.get("X-API-Key"), "fixture-key");
            assert.equal(headers.get("Authorization"), null);
            assert.equal(headers.get("Content-Type"), "application/json");
            assert.deepEqual(JSON.parse(init.body as string), {
                query: "TypeScript 手册", count: 2, language: "ZH-HANS", country: "CN",
            });
            return new Response(JSON.stringify({
                results: {
                    web: [
                        { title: "Missing URL" },
                        { title: "Handbook", url: "https://example.com/handbook", snippets: ["", "TypeScript reference"] },
                        { url: "https://example.org/guide", description: "A second resource" },
                        { title: "Extra", url: "https://example.net/extra" },
                    ],
                    news: [{ title: "News", url: "https://example.com/news" }],
                },
            }));
        });
        const provider = new YouComSearchProvider({ apiKey: async () => "fixture-key" });

        assert.deepEqual(
            await provider.search({ query: " TypeScript 手册 ", limit: 2, language: "zh-Hans", region: " cn " }, { signal }),
            {
                query: "TypeScript 手册",
                provider: "you.com",
                results: [
                    { title: "Handbook", url: "https://example.com/handbook", snippet: "TypeScript reference" },
                    { title: "https://example.org/guide", url: "https://example.org/guide", snippet: "A second resource" },
                ],
            },
        );
    });

    it("uses a custom transport and accepts a response with no web results", async () => {
        const provider = new YouComSearchProvider({
            baseURL: "https://fixture.test/v1/",
            transport: async request => {
                assert.equal(request.url, "https://fixture.test/v1/search");
                assert.equal(request.purpose, "search");
                assert.deepEqual(request.body, { query: "x", count: 10 });
                return new Response('{"results":{"news":[]}}');
            },
        });
        assert.deepEqual(await provider.search({ query: "x" }), { query: "x", provider: "you.com", results: [] });
    });

    it("rejects out-of-range result limits and malformed response sections", async () => {
        const provider = new YouComSearchProvider({
            transport: async request => {
                assert.deepEqual(request.body, { query: "x", count: 100 });
                return new Response('{"results":{"web":"invalid"}}');
            },
        });
        for (const limit of [0, 101]) {
            await assert.rejects(provider.search({ query: "x", limit }), /limit must be an integer between 1 and 100/);
        }
        await assert.rejects(provider.search({ query: "x", limit: 100 }), { code: "SEARCH_PARSE" });
    });
});
