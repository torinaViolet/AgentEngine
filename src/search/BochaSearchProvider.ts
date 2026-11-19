import type { ProviderOptions } from "../provider/Provider";
import { SearchError, SearchProvider, type SearchOptions, type SearchRequest, type SearchResponse } from "./SearchProvider";
import { isSearchObject, mapSearchResults, searchParameters } from "./searchResults";

export class BochaSearchProvider extends SearchProvider {
    constructor(options: ProviderOptions = {}) {
        super({ ...options, baseURL: options.baseURL ?? "https://api.bocha.cn/v1" });
    }

    async search(request: SearchRequest, { signal }: SearchOptions = {}): Promise<SearchResponse> {
        signal?.throwIfAborted();
        const { query, limit } = searchParameters(request, 50);
        const data = await this.requestSearchJSON("Bocha", { query, count: limit, summary: true }, signal, "web-search");
        if (!isSearchObject(data)) {
            throw new SearchError("SEARCH_PARSE", "Bocha search returned an invalid response");
        }

        const payload = unwrapSearchResponse(data);
        const webPages = payload.webPages;
        if (webPages == null) return { query, provider: "bocha", results: [] };
        if (!isSearchObject(webPages) || !Array.isArray(webPages.value)) {
            throw new SearchError("SEARCH_PARSE", "Bocha search returned an invalid web results array");
        }
        const results = mapSearchResults(webPages.value, limit, row => ({
            title: row.name,
            snippet: typeof row.summary === "string" && row.summary.trim() ? row.summary : row.snippet,
        }));
        return { query, provider: "bocha", results };
    }
}

function unwrapSearchResponse(response: Record<string, unknown>): Record<string, unknown> {
    const code = response.code;
    if (code === undefined) {
        if (response._type === "SearchResponse" || "webPages" in response) return response;
        throw new SearchError("SEARCH_PARSE", "Bocha search returned an invalid response");
    }
    if (code !== 200 && code !== "200") {
        const numericCode = typeof code === "string" && /^\d{3}$/.test(code) ? Number(code) : code;
        const status = typeof numericCode === "number" && Number.isInteger(numericCode)
            && numericCode >= 400 && numericCode <= 599 ? numericCode : undefined;
        const errorCode = status === 403 || status === 429 ? "SEARCH_BLOCKED" : "SEARCH_HTTP";
        const message = status === undefined ? "Bocha search rejected the request" : `Bocha search returned status ${status}`;
        throw new SearchError(errorCode, message, status);
    }
    if (!isSearchObject(response.data)) {
        throw new SearchError("SEARCH_PARSE", "Bocha search response is missing data");
    }
    return response.data;
}
