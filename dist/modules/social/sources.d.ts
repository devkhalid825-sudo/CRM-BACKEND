/**
 * Key-light ways to find public Reddit / Twitter(X) posts when the official API is not available:
 *  1. Google search APIs (Serper / SerpAPI) with a  site:reddit.com  filter
 *  2. Apify scrapers
 * Whatever key is configured in the CRM (Integrations & keys, or .env) is used automatically.
 */
export type Platform = 'reddit' | 'twitter';
export interface RawPost {
    platform: Platform;
    externalId: string;
    author: string;
    title?: string;
    body: string;
    url: string;
    community?: string;
    postedAt: Date;
}
/**
 * Try Google search APIs first (cheapest), then Apify. Returns the posts plus which source worked.
 * Throws one readable error if nothing is configured or every source failed.
 */
export declare function fetchViaFallbacks(platform: Platform, query: string, community?: string): Promise<{
    posts: RawPost[];
    source: string;
}>;
//# sourceMappingURL=sources.d.ts.map