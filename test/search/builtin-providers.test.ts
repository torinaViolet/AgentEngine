import assert from "node:assert/strict";
import { it } from "node:test";
import { BochaSearchProvider, BraveSearchProvider, ExaSearchProvider, SearchError } from "../../src/search";

it("Brave sends a localized Web Search request and preserves the ranking of valid pages", async context => {
    const { signal } = new AbortController();
    context.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        assert.equal(url, "https://api.search.brave.com/res/v1/web/search");
        assert.equal(init.method, "POST");
        assert.equal(init.signal, signal);
        assert.equal(init.redirect, "error");
        assert.equal(new Headers(init.headers).get("x-subscription-token"), "fixture-key");
        assert.deepEqual(JSON.parse(init.body as string), {
            q: "TypeScript & Node.js",
            count: 1,
            text_decorations: false,
            search_lang: "en",
            country: "US",
        });
        return new Response(JSON.stringify({
            web: { results: [
                { title: "Unusable result", url: "data:text/plain,example", description: "Unusable" },
                { title: "TypeScript Handbook", url: "https://example.com/handbook", description: "Official reference" },
                { title: "Second result", url: "https://example.com/second", description: "Additional material" },
            ] },
        }));
    });

    const provider = new BraveSearchProvider({ apiKey: "fixture-key" });
    assert.deepEqual(
        await provider.search({ query: " TypeScript & Node.js ", language: " EN ", region: "us", limit: 1 }, { signal }),
        {
            query: "TypeScript & Node.js",
            provider: "brave",
            results: [{ title: "TypeScript Handbook", url: "https://example.com/handbook", snippet: "Official reference" }],
        },
    );
});

it("Bocha requests summaries and maps the Web Search response envelope", async () => {
    const provider = new BochaSearchProvider({
        apiKey: async () => "fixture-key",
        transport: async request => {
            assert.equal(request.url, "https://api.bocha.cn/v1/web-search");
            assert.equal(request.method, "POST");
            assert.equal(request.purpose, "search");
            assert.equal(request.headers.authorization, "Bearer fixture-key");
            assert.deepEqual(request.body, { query: "TypeScript 中文手册", count: 10, summary: true });
            return new Response(JSON.stringify({
                code: 200,
                msg: "OK",
                data: { webPages: { value: [
                    { name: "中文手册", url: "https://example.com/handbook", summary: "手册摘要", snippet: "简短描述" },
                    { name: "示例", url: "https://example.com/examples", summary: " ", snippet: "示例概览" },
                ] } },
            }));
        },
    });

    assert.deepEqual(await provider.search({ query: "TypeScript 中文手册", language: "zh-CN", region: "CN" }), {
        query: "TypeScript 中文手册",
        provider: "bocha",
        results: [
            { title: "中文手册", url: "https://example.com/handbook", snippet: "手册摘要" },
            { title: "示例", url: "https://example.com/examples", snippet: "示例概览" },
        ],
    });
});

it("Bocha reports an upstream application error even if its HTTP response succeeded", async () => {
    const provider = new BochaSearchProvider({
        baseURL: "https://relay.test/v1/",
        transport: async request => {
            assert.equal(request.url, "https://relay.test/v1/web-search");
            return new Response('{"code":"429","msg":"private fixture"}');
        },
    });
    await assert.rejects(provider.search({ query: "example" }), {
        name: "SearchError",
        code: "SEARCH_BLOCKED",
        status: 429,
        message: "Bocha search returned status 429",
    });
});

it("Exa sends an automatic search with highlights and joins excerpts into a snippet", async context => {
    context.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
        assert.equal(url, "https://api.exa.ai/search");
        assert.equal(init.method, "POST");
        assert.equal(init.redirect, "error");
        assert.equal(new Headers(init.headers).get("x-api-key"), "fixture-key");
        assert.deepEqual(JSON.parse(init.body as string), {
            query: "TypeScript narrowing",
            numResults: 2,
            type: "auto",
            contents: { highlights: true },
            userLocation: "GB",
        });
        return new Response(JSON.stringify({
            results: [
                { title: "Handbook", url: "https://example.com/handbook", highlights: ["First excerpt", " ", "Second excerpt"] },
                { title: null, url: "https://example.com/reference", summary: "Reference summary" },
            ],
        }));
    });

    const provider = new ExaSearchProvider({ apiKey: "fixture-key" });
    assert.deepEqual(await provider.search({ query: "TypeScript narrowing", region: "gb", limit: 2 }), {
        query: "TypeScript narrowing",
        provider: "exa",
        results: [
            { title: "Handbook", url: "https://example.com/handbook", snippet: "First excerpt\n\nSecond excerpt" },
            { title: "https://example.com/reference", url: "https://example.com/reference", snippet: "Reference summary" },
        ],
    });
});

for (const [Search, maximum, empty, malformed] of [
    [BraveSearchProvider, 20, { web: null }, { web: { results: null } }],
    [BochaSearchProvider, 50, { code: "200", data: { webPages: null } }, { code: 200 }],
    [ExaSearchProvider, 100, { results: [] }, { results: null }],
] as const) {
    it(`${Search.name} validates the limit and handles empty and malformed responses`, async () => {
        let payload: unknown = empty;
        let requests = 0;
        const provider = new Search({
            transport: async () => {
                requests++;
                return new Response(JSON.stringify(payload));
            },
        });
        await assert.rejects(provider.search({ query: " " }), /query must not be empty/);
        await assert.rejects(provider.search({ query: "example", limit: 0 }), /limit must be an integer/);
        await assert.rejects(provider.search({ query: "example", limit: maximum + 1 }), /limit must be an integer/);
        assert.equal(requests, 0);

        assert.deepEqual((await provider.search({ query: "example", limit: maximum })).results, []);
        payload = malformed;
        await assert.rejects(
            provider.search({ query: "example" }),
            error => error instanceof SearchError && error.code === "SEARCH_PARSE",
        );
    });
}
