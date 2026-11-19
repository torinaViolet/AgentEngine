import { assert } from "../core/data";
import type { ProviderOptions } from "../provider/Provider";
import { fetchTransport } from "../provider/transport";
import { SearchError, SearchProvider, type SearchOptions, type SearchRequest, type SearchResponse } from "./SearchProvider";
import { isSearchObject, mapSearchResults, searchParameters } from "./searchResults";

export class ExaSearchProvider extends SearchProvider {
    constructor(options: ProviderOptions = {}) {
        super({
            ...options,
            baseURL: options.baseURL ?? "https://api.exa.ai",
            transport: options.transport ?? (request => fetchTransport(request, "error")),
        });
    }

    protected override async authHeaders(signal?: AbortSignal): Promise<Record<string, string>> {
        const key = await this.resolveApiKey(signal);
        return key ? { "x-api-key": key } : {};
    }

    async search(request: SearchRequest, { signal }: SearchOptions = {}): Promise<SearchResponse> {
        signal?.throwIfAborted();
        const { query, limit } = searchParameters(request, 100);
        const body: Record<string, unknown> = {
            query, numResults: limit, type: "auto", contents: { highlights: true },
        };
        if (request.region !== undefined) {
            const country = request.region.trim().toUpperCase();
            assert(/^[A-Z]{2}$/.test(country), "Exa search region must be a two-letter country code");
            body.userLocation = country;
        }

        const data = await this.requestSearchJSON("Exa", body, signal);
        if (!isSearchObject(data) || !Array.isArray(data.results)) {
            throw new SearchError("SEARCH_PARSE", "Exa search response is missing a results array");
        }
        const results = mapSearchResults(data.results, limit, row => {
            const highlights = Array.isArray(row.highlights)
                ? row.highlights.filter((text: unknown): text is string => typeof text === "string" && text.trim().length > 0)
                : [];
            return { title: row.title, snippet: highlights.join("\n\n") || row.summary };
        });
        return { query, provider: "exa", results };
    }
}
