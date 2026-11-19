import { abortable } from "../core/data";
import { Provider, ProviderRequestError } from "../provider/Provider";

export interface SearchRequest {
    query: string;
    /** Maximum results, not a guarantee that this many are available. */
    limit?: number;
    /** Result language when supported by the search service. */
    language?: string;
    /** Geographic preference when supported by the search service. */
    region?: string;
}
export interface SearchResult {
    title: string;
    url: string;
    snippet: string;
}
export interface SearchResponse {
    query: string;
    results: SearchResult[];
    /** Identifies the implementation, not the publisher of each result. */
    provider: string;
}
export interface SearchOptions { signal?: AbortSignal; }
/** Structural capability: custom API services do not have to inherit a class. */
export interface WebSearchProvider {
    search(request: SearchRequest, options?: SearchOptions): Promise<SearchResponse>;
}
/** Same injectable HTTP infrastructure as model providers, separate search capability. */
export abstract class SearchProvider extends Provider implements WebSearchProvider {
    abstract search(request: SearchRequest, options?: SearchOptions): Promise<SearchResponse>;

    protected async requestSearchJSON(
        service: string, body: Record<string, unknown>, signal?: AbortSignal, path = "search",
    ): Promise<unknown> {
        let response: Response;
        try {
            response = await this.request(path, { method: "POST", body, signal, purpose: "search" });
        } catch (error) {
            signal?.throwIfAborted();
            if (!(error instanceof ProviderRequestError) || error.status === undefined) throw error;
            const code = error.status === 403 || error.status === 429 ? "SEARCH_BLOCKED" : "SEARCH_HTTP";
            throw new SearchError(code, `${service} search returned HTTP ${error.status}`, error.status);
        }

        try {
            return await abortable(response.json(), signal);
        } catch (error) {
            signal?.throwIfAborted();
            if (!(error instanceof SyntaxError)) throw error;
            throw new SearchError("SEARCH_PARSE", `${service} search returned invalid JSON`);
        }
    }
}
export type SearchErrorCode = "SEARCH_BLOCKED" | "SEARCH_PARSE" | "SEARCH_HTTP" | "SEARCH_TIMEOUT";
export class SearchError extends Error {
    constructor(readonly code: SearchErrorCode, message: string, readonly status?: number) {
        super(message);
        this.name = "SearchError";
    }
}
