import { assert } from "../core/data";
import type { ProviderOptions } from "../provider/Provider";
import { fetchTransport } from "../provider/transport";
import { SearchError, SearchProvider, type SearchOptions, type SearchRequest, type SearchResponse } from "./SearchProvider";
import { isSearchObject, mapSearchResults, searchParameters } from "./searchResults";

export class BraveSearchProvider extends SearchProvider {
    constructor(options: ProviderOptions = {}) {
        super({
            ...options,
            baseURL: options.baseURL ?? "https://api.search.brave.com/res/v1",
            transport: options.transport ?? (request => fetchTransport(request, "error")),
        });
    }

    protected override async authHeaders(signal?: AbortSignal): Promise<Record<string, string>> {
        const key = await this.resolveApiKey(signal);
        return key ? { "x-subscription-token": key } : {};
    }

    async search(request: SearchRequest, { signal }: SearchOptions = {}): Promise<SearchResponse> {
        signal?.throwIfAborted();
        const { query, limit } = searchParameters(request, 20);
        const body: Record<string, unknown> = { q: query, count: limit, text_decorations: false };
        if (request.language !== undefined) {
            const language = request.language.trim().toLowerCase();
            assert(language, "Brave search language must not be empty");
            body.search_lang = language;
        }
        if (request.region !== undefined) {
            const country = request.region.trim().toUpperCase();
            assert(country, "Brave search region must not be empty");
            body.country = country;
        }

        const data = await this.requestSearchJSON("Brave", body, signal, "web/search");
        if (!isSearchObject(data)) {
            throw new SearchError("SEARCH_PARSE", "Brave search returned an invalid response");
        }
        const web = data.web;
        if (web == null) return { query, provider: "brave", results: [] };
        if (!isSearchObject(web) || !Array.isArray(web.results)) {
            throw new SearchError("SEARCH_PARSE", "Brave search returned an invalid web results array");
        }
        const results = mapSearchResults(web.results, limit, row => ({ title: row.title, snippet: row.description }));
        return { query, provider: "brave", results };
    }
}
