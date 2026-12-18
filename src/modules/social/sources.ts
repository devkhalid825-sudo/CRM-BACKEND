import { keyPool } from '../../services/keyPool.js';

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

const firstKey = async (providerId: string): Promise<string | undefined> => {
  const keys = await keyPool.getAvailableKeys(providerId).catch(() => []);
  return keys[0]?.rawKey;
};

/** Turn one Google result into a post, or null if the link is not a post of that platform. */
function fromSearchHit(platform: Platform, hit: { title?: string; link?: string; snippet?: string; date?: string }): RawPost | null {
  const link = hit.link || '';
  if (platform === 'reddit') {
    const m = link.match(/reddit\.com\/r\/([^/]+)\/comments\/([a-z0-9]+)/i);
    if (!m) return null;
    return {
      platform,
      externalId: m[2],
      author: 'unknown', // Google results do not include the username; open the post to see it
      title: (hit.title || '').replace(/\s*:\s*r\/\w+\s*$/i, '').replace(/\s*-\s*Reddit\s*$/i, ''),
      body: hit.snippet || '',
      url: link,
      community: m[1],
      postedAt: parseDate(hit.date),
    };
  }
  const m = link.match(/(?:x|twitter)\.com\/([^/]+)\/status\/(\d+)/i);
  if (!m) return null;
  return {
    platform,
    externalId: m[2],
    author: m[1],
    body: `${hit.title || ''} ${hit.snippet || ''}`.trim(),
    url: link,
    postedAt: parseDate(hit.date),
  };
}

function parseDate(s?: string): Date {
  if (!s) return new Date();
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) return d;
  const rel = s.match(/(\d+)\s+(hour|day|week|minute)s?\s+ago/i);
  if (rel) {
    const unit: Record<string, number> = { minute: 60e3, hour: 3600e3, day: 86400e3, week: 604800e3 };
    return new Date(Date.now() - Number(rel[1]) * unit[rel[2].toLowerCase()]);
  }
  return new Date();
}

function siteFilter(platform: Platform, community?: string): string {
  if (platform === 'reddit') {
    const sub = community?.trim().replace(/^r\//i, '');
    return sub ? `site:reddit.com/r/${sub}` : 'site:reddit.com';
  }
  return '(site:x.com OR site:twitter.com)';
}

async function viaSerper(platform: Platform, query: string, community?: string): Promise<RawPost[] | null> {
  const key = await firstKey('serper');
  if (!key) return null;
  const res = await fetch('https://google.serper.dev/search', {
    method: 'POST',
    headers: { 'X-API-KEY': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ q: `${siteFilter(platform, community)} ${query}`, num: 20, tbs: 'qdr:w' }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Serper error HTTP ${res.status}`);
  const data: any = await res.json();
  return ((data.organic as any[]) || []).map((h) => fromSearchHit(platform, h)).filter((p): p is RawPost => !!p);
}

async function viaSerpApi(platform: Platform, query: string, community?: string): Promise<RawPost[] | null> {
  const key = await firstKey('serpapi');
  if (!key) return null;
  const qs = new URLSearchParams({
    engine: 'google',
    q: `${siteFilter(platform, community)} ${query}`,
    num: '20',
    tbs: 'qdr:w',
    api_key: key,
  });
  const res = await fetch(`https://serpapi.com/search.json?${qs}`, { signal: AbortSignal.timeout(25000) });
  if (!res.ok) throw new Error(`SerpAPI error HTTP ${res.status}`);
  const data: any = await res.json();
  return ((data.organic_results as any[]) || []).map((h) => fromSearchHit(platform, h)).filter((p): p is RawPost => !!p);
}

async function viaApify(platform: Platform, query: string, community?: string): Promise<RawPost[] | null> {
  const token = await firstKey('apify');
  if (!token) return null;

  const run = async (actor: string, input: unknown): Promise<any[]> => {
    const res = await fetch(
      `https://api.apify.com/v2/acts/${actor}/run-sync-get-dataset-items?token=${encodeURIComponent(token)}&timeout=60`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input), signal: AbortSignal.timeout(70000) }
    );
    if (!res.ok) throw new Error(`Apify ${actor} error HTTP ${res.status}`);
    const items = await res.json();
    return Array.isArray(items) ? items : [];
  };

  if (platform === 'reddit') {
    const q = community ? `${query} subreddit:${community.replace(/^r\//i, '')}` : query;
    const items = await run('trudax~reddit-scraper-lite', { searches: [q], type: 'posts', sort: 'new', maxItems: 25, searchPosts: true });
    return items
      .filter((i) => i && (i.id || i.parsedId) && i.url)
      .map((i) => ({
        platform,
        externalId: String(i.parsedId || String(i.id).replace(/^t3_/, '')),
        author: String(i.username || i.author || 'unknown'),
        title: i.title || undefined,
        body: String(i.body || i.text || '').slice(0, 3000),
        url: String(i.url),
        community: i.parsedCommunityName || i.communityName?.replace(/^r\//, ''),
        postedAt: parseDate(i.createdAt),
      }));
  }

  const items = await run('apidojo~tweet-scraper', { searchTerms: [query], maxItems: 25, sort: 'Latest' });
  return items
    .filter((t) => t && (t.id || t.id_str) && (t.text || t.fullText))
    .map((t) => {
      const handle = t.author?.userName || t.user?.screen_name || 'unknown';
      const id = String(t.id || t.id_str);
      return {
        platform,
        externalId: id,
        author: String(handle),
        body: String(t.text || t.fullText),
        url: t.url || t.twitterUrl || `https://x.com/${handle}/status/${id}`,
        postedAt: parseDate(t.createdAt),
      };
    });
}

/**
 * Try Google search APIs first (cheapest), then Apify. Returns the posts plus which source worked.
 * Throws one readable error if nothing is configured or every source failed.
 */
export async function fetchViaFallbacks(
  platform: Platform,
  query: string,
  community?: string
): Promise<{ posts: RawPost[]; source: string }> {
  const attempts: Array<[string, () => Promise<RawPost[] | null>]> = [
    ['serper', () => viaSerper(platform, query, community)],
    ['serpapi', () => viaSerpApi(platform, query, community)],
    ['apify', () => viaApify(platform, query, community)],
  ];
  const problems: string[] = [];
  for (const [name, fn] of attempts) {
    try {
      const posts = await fn();
      if (posts) return { posts, source: name }; // null = no key for this source, try next
    } catch (err: any) {
      problems.push(`${name}: ${err?.message || err}`);
    }
  }
  throw new Error(
    problems.length
      ? `All sources failed (${problems.join('; ')})`
      : 'No data source configured. Add a Serper, SerpAPI or Apify key in Integrations & keys (or REDDIT_CLIENT_ID/SECRET, TWITTER_BEARER_TOKEN in .env).'
  );
}
