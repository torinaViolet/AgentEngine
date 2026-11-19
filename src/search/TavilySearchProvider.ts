import { assert } from "../core/data";
import type { ProviderOptions } from "../provider/Provider";
import { SearchError, SearchProvider, type SearchOptions, type SearchRequest, type SearchResponse } from "./SearchProvider";

export class TavilySearchProvider extends SearchProvider {
    constructor(options: ProviderOptions = {}) {
        super({ ...options, baseURL: options.baseURL ?? "https://api.tavily.com" });
    }

    async search(request: SearchRequest, { signal }: SearchOptions = {}): Promise<SearchResponse> {
        signal?.throwIfAborted();
        assert(typeof request.query === "string", "Tavily search query must be a string");
        const query = request.query.trim();
        assert(query, "Tavily search query must not be empty");

        const limit = request.limit ?? 10;
        assert(Number.isInteger(limit) && limit >= 0 && limit <= 20, "Tavily search limit must be an integer between 0 and 20");

        const body: Record<string, unknown> = {
            query,
            max_results: limit,
            search_depth: "basic",
            auto_parameters: false,
        };
        if (request.language !== undefined) {
            const language = request.language.trim().toLowerCase();
            assert(language, "Tavily search language must not be empty");
            body.language = language;
        }
        if (request.region !== undefined) {
            const country = request.region.trim().toLowerCase();
            assert(country, "Tavily search region must not be empty");
            body.country = country;
        }

        const data = await this.requestSearchJSON("Tavily", body, signal);
        if (!data || typeof data !== "object" || !("results" in data) || !Array.isArray(data.results)) {
            throw new SearchError("SEARCH_PARSE", "Tavily search response is missing a results array");
        }

        const results = data.results.slice(0, limit).map((entry: unknown) => {
            const result = entry as { title?: unknown; url?: unknown; content?: unknown } | null;
            if (typeof result?.title !== "string" || typeof result.url !== "string"
                || !/^https?:\/\//i.test(result.url) || typeof result.content !== "string") {
                throw new SearchError("SEARCH_PARSE", "Tavily search returned an invalid result");
            }
            return { title: result.title, url: result.url, snippet: result.content };
        });
        return { query, provider: "tavily", results };
    }
}
