import { assert } from "../core/data";
import type { SearchRequest, SearchResult } from "./SearchProvider";

export function searchParameters(request: SearchRequest, maximum: number): { query: string; limit: number } {
    assert(typeof request.query === "string", "Search query must be a string");
    const query = request.query.trim();
    assert(query, "Search query must not be empty");

    const limit = request.limit ?? 10;
    assert(Number.isInteger(limit) && limit >= 1 && limit <= maximum, `Search limit must be an integer between 1 and ${maximum}`);
    return { query, limit };
}

export function isSearchObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function mapSearchResults(
    entries: readonly unknown[],
    limit: number,
    select: (entry: Record<string, unknown>) => { title: unknown; snippet: unknown },
): SearchResult[] {
    const results: SearchResult[] = [];
    for (const entry of entries) {
        if (!isSearchObject(entry) || typeof entry.url !== "string") continue;

        const url = entry.url.trim();
        let link: URL;
        try {
            link = new URL(url);
        } catch {
            continue;
        }
        if ((link.protocol !== "http:" && link.protocol !== "https:") || link.username || link.password) continue;

        const { title, snippet } = select(entry);
        results.push({
            title: (typeof title === "string" && title.trim()) || url,
            url,
            snippet: typeof snippet === "string" ? snippet : "",
        });
        if (results.length === limit) break;
    }
    return results;
}
