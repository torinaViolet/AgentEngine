import { assert } from "../core/data";
import type { ProviderOptions } from "../provider/Provider";
import { fetchTransport } from "../provider/transport";
import {
    SearchError, SearchProvider,
    type SearchOptions, type SearchRequest, type SearchResponse, type SearchResult,
} from "./SearchProvider";

export class YouComSearchProvider extends SearchProvider {
    constructor(options: ProviderOptions = {}) {
        super({
            ...options,
            baseURL: options.baseURL ?? "https://ydc-index.io/v1",
            transport: options.transport ?? (request => fetchTransport(request, "error")),
        });
    }

    protected override async authHeaders(signal?: AbortSignal): Promise<Record<string, string>> {
        const key = await this.resolveApiKey(signal);
        return key ? { "x-api-key": key } : {};
    }

    async search(request: SearchRequest, { signal }: SearchOptions = {}): Promise<SearchResponse> {
        signal?.throwIfAborted();
        assert(typeof request.query === "string", "You.com search query must be a string");
        const query = request.query.trim();
        assert(query, "You.com search query must not be empty");

        const limit = request.limit ?? 10;
        assert(Number.isInteger(limit) && limit >= 1 && limit <= 100, "You.com search limit must be an integer between 1 and 100");

        const body: Record<string, unknown> = { query, count: limit };
        if (request.language !== undefined) {
            const language = request.language.trim().toUpperCase();
            assert(language, "You.com search language must not be empty");
            body.language = language;
        }
        if (request.region !== undefined) {
            const country = request.region.trim().toUpperCase();
            assert(/^[A-Z]{2}$/.test(country), "You.com search region must be a two-letter country code");
            body.country = country;
        }

        const data = await this.requestSearchJSON("You.com", body, signal);
        if (!data || typeof data !== "object" || Array.isArray(data)) {
            throw new SearchError("SEARCH_PARSE", "You.com search returned an invalid response");
        }
        const { results: sections = {} } = data as { results?: unknown };
        if (!sections || typeof sections !== "object" || Array.isArray(sections)) {
            throw new SearchError("SEARCH_PARSE", "You.com search returned invalid result sections");
        }
        const { web = [] } = sections as { web?: unknown };
        if (!Array.isArray(web)) {
            throw new SearchError("SEARCH_PARSE", "You.com search returned an invalid web results array");
        }

        const results: SearchResult[] = [];
        for (const entry of web) {
            const row = entry as { url?: unknown; title?: unknown; snippets?: unknown; description?: unknown } | null;
            if (!row || typeof row.url !== "string" || !/^https?:\/\//i.test(row.url)) continue;

            const { url } = row;
            const title = (typeof row.title === "string" && row.title.trim()) || url;
            const snippet = Array.isArray(row.snippets)
                ? row.snippets.find((value: unknown): value is string => typeof value === "string" && value.trim().length > 0)
                : undefined;
            const description = typeof row.description === "string" ? row.description : "";
            results.push({ title, url, snippet: snippet ?? description });
            if (results.length === limit) break;
        }
        return { query, provider: "you.com", results };
    }
}
