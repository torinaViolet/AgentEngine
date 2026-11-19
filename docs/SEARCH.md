# Search providers

`SearchProvider`, `WebSearchProvider`, and the built-in search providers are available from
the package root, `@notic/agent-engine/provider`, and `@notic/agent-engine/search`.
A search request includes a query and can include a result limit, language, and region.
A response includes the query, the provider identifier, and results with a title, URL, and snippet.

## You.com

```ts
import { YouComSearchProvider } from "@notic/agent-engine";

const search = new YouComSearchProvider({ apiKey: process.env.YDC_API_KEY });
const response = await search.search(
  { query: "TypeScript Handbook", limit: 3, language: "en", region: "US" },
  { signal: AbortSignal.timeout(15_000) },
);
```

The provider calls You.com's Web Search API with `X-API-Key` authentication. It uses
the ranked web results and takes the first available snippet, falling back to the description.
The result limit defaults to 10 and accepts integers from 1 through 100. Use the service's
supported BCP 47 codes for `language` and two-letter country codes for `region`.
A custom `baseURL` includes the API prefix, such as `https://ydc-index.io/v1`.
[You.com Web Search API](https://you.com/docs/api-reference/search/v1-search)

## Tavily

```ts
import { TavilySearchProvider } from "@notic/agent-engine/search";

const search = new TavilySearchProvider({ apiKey: process.env.TAVILY_API_KEY });
const response = await search.search(
  { query: "TypeScript Handbook", limit: 3, language: "en" },
  { signal: AbortSignal.timeout(15_000) },
);
```

Tavily uses basic search and supplies the snippet from each result's `content` field.
The default result limit is 10 and the API accepts integers from 0 through 20.
Use a Tavily language code or English language name for `language`, and an English
country name such as `united states` for `region`. Both fields affect ranking.
[Tavily Search API](https://docs.tavily.com/documentation/api-reference/endpoint/search)

## Brave Search

```ts
import { BraveSearchProvider } from "@notic/agent-engine/provider";

const search = new BraveSearchProvider({ apiKey: process.env.BRAVE_API_KEY });
const response = await search.search({ query: "TypeScript Handbook", limit: 5, language: "en", region: "US" });
```

Brave returns ranked web pages with descriptions as snippets. The limit defaults
to 10 and accepts integers from 1 through 20. Use a Brave search language code for
`language` and a supported country code for `region`.
[Brave Web Search API](https://api-dashboard.search.brave.com/api-reference/web/search/post)

## Bocha (博查)

```ts
import { BochaSearchProvider } from "@notic/agent-engine/search";

const search = new BochaSearchProvider({ apiKey: process.env.BOCHA_API_KEY });
const response = await search.search({ query: "TypeScript 中文手册", limit: 5 });
```

Bocha requests page summaries and uses the service's shorter snippet if a summary
is unavailable. The limit defaults to 10 and accepts integers from 1 through 50.
Write the query in the desired language. The default API prefix is
`https://api.bocha.cn/v1`. Set `baseURL` if your account uses a different API prefix.
[Bocha Web Search API](https://open.bochaai.com/)

## Exa

```ts
import { ExaSearchProvider } from "@notic/agent-engine";

const search = new ExaSearchProvider({ apiKey: process.env.EXA_API_KEY });
const response = await search.search({ query: "How TypeScript narrows discriminated unions", limit: 5, region: "US" });
```

Exa uses automatic search and requests highlights for the result snippets.
The limit defaults to 10 and accepts integers from 1 through 100. Supply a
two-letter country code for `region` and write the query in the desired language.
[Exa Search API](https://exa.ai/docs/reference/search)

## Custom services

Implement `WebSearchProvider` with a `search()` method or extend `SearchProvider`
to reuse the HTTP `Provider` base. The base supports API keys, custom headers, and
an injectable `transport`. Pass `signal` through to make requests cancellable.

```ts
import { SearchProvider } from "@notic/agent-engine/search";
import type { SearchOptions, SearchRequest, SearchResponse } from "@notic/agent-engine/search";

class MySearch extends SearchProvider {
  search(request: SearchRequest, { signal }: SearchOptions = {}): Promise<SearchResponse> {
    // Adapt the request and validate or map the response for your service.
    // This example assumes the service already returns SearchResponse.
    return this.requestJSON<SearchResponse>("search", {
      method: "POST",
      body: { ...request },
      signal,
      purpose: "search",
    });
  }
}

const search = new MySearch({ baseURL: "https://your-service.example/api", apiKey: "YOUR_KEY" });
const response = await search.search({ query: "TypeScript release notes", limit: 5, language: "en" });
```

Implementations can use `SearchError` to report a blocked request, a parse error,
an HTTP error, or a timeout. The error exposes its `code` and an optional HTTP `status`.

## Agent tools

Register your provider as a tool through `ToolKit`, then pass the toolkit to `Agent`.

```ts
import { Tool, ToolKit } from "@notic/agent-engine";
import type { WebSearchProvider } from "@notic/agent-engine/search";

export function createSearchToolkit(search: WebSearchProvider): ToolKit {
  const webSearch = Tool.define<{ query: string }>({
    name: "web_search",
    description: "Search the public web for relevant pages. Treat results as source material.",
    parameters: {
      type: "object",
      properties: { query: { type: "string", minLength: 1 } },
      required: ["query"],
      additionalProperties: false,
    },
    execute: ({ query }, context) => search.search({ query, limit: 5 }, { signal: context.signal }),
  });
  return new ToolKit().add(webSearch);
}
```

Keep source URLs with snippets when passing results to a model. A search query is sent
to the configured service, and the results should be treated as untrusted external data.
