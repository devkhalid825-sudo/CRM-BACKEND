import { prisma } from '../../db/prisma.js';
import { logger } from '../../services/logger.js';
import { keyPool } from '../../services/keyPool.js';
import { unifiedAiService } from '../ai/service.js';
import { AppError } from '../../services/errors.js';

/**
 * Social Leads: pulls public posts from Reddit / Twitter(X) where people say they need a
 * service, scores buying-intent with AI and lets the team turn them into CRM leads.
 * Nothing is ever auto-posted: replies/DMs are done by a human (avoids spam bans).
 */

export type Platform = 'reddit' | 'twitter';

interface RawPost {
  platform: Platform;
  externalId: string;
  author: string;
  title?: string;
  body: string;
  url: string;
  community?: string;
  postedAt: Date;
}

const UA = 'GlobalLeadCRM/1.0 (social lead monitor)';

// ---------------------------------------------------------------- Reddit
let redditToken: { value: string; exp: number } | null = null;

async function redditAuthHeader(): Promise<string | null> {
  const id = process.env.REDDIT_CLIENT_ID;
  const secret = process.env.REDDIT_CLIENT_SECRET;
  if (!id || !secret) return null;
  if (redditToken && redditToken.exp > Date.now() + 60_000) return `Bearer ${redditToken.value}`;
  const res = await fetch('https://www.reddit.com/api/v1/access_token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': UA,
    },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`Reddit auth failed (HTTP ${res.status}). Check REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET`);
  const data: any = await res.json();
  redditToken = { value: data.access_token, exp: Date.now() + (data.expires_in || 3600) * 1000 };
  return `Bearer ${redditToken.value}`;
}

async function getApifyKey(): Promise<string | undefined> {
  const keys = await keyPool.getAvailableKeys('apify').catch(() => []);
  return keys[0]?.rawKey || process.env.APIFY_API_KEY || process.env.APIFY_TOKEN;
}

/** Reddit via Apify — used when no Reddit API credentials are set. */
async function fetchRedditViaApify(apifyKey: string, query: string, community?: string): Promise<RawPost[]> {
  const sub = community?.trim().replace(/^r\//i, '');
  const input: any = {
    searchPosts: true,
    searchComments: false,
    searchCommunities: false,
    searchUsers: false,
    sort: 'new',
    time: 'week',
    maxItems: 25,
    maxPostCount: 25,
    skipComments: true,
  };
  if (sub) {
    input.startUrls = [
      { url: `https://www.reddit.com/r/${encodeURIComponent(sub)}/search/?q=${encodeURIComponent(query)}&restrict_sr=1&sort=new&t=week` },
    ];
  } else {
    input.searches = [query];
  }
  const res = await fetch(
    `https://api.apify.com/v2/acts/trudax~reddit-scraper-lite/run-sync-get-dataset-items?token=${encodeURIComponent(apifyKey)}&timeout=60`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal: AbortSignal.timeout(70000),
    }
  );
  if (!res.ok) throw new Error(`Apify Reddit scraper error HTTP ${res.status}`);
  const items: any[] = await res.json();
  if (!Array.isArray(items)) return [];
  return items
    .filter((d) => d && (d.dataType === undefined || d.dataType === 'post') && (d.parsedId || d.id) && d.username && d.username !== '[deleted]')
    .map((d) => ({
      platform: 'reddit' as const,
      externalId: String(d.parsedId || d.id),
      author: String(d.username),
      title: d.title || undefined,
      body: String(d.body || '').slice(0, 3000),
      url: String(d.url || ''),
      community: String(d.parsedCommunityName || d.communityName || '').replace(/^r\//i, '') || undefined,
      postedAt: new Date(d.createdAt || Date.now()),
    }));
}

async function fetchReddit(query: string, community?: string): Promise<RawPost[]> {
  const auth = await redditAuthHeader();
  if (!auth) {
    const apifyKey = await getApifyKey();
    if (apifyKey) return fetchRedditViaApify(apifyKey, query, community);
  }
  const base = auth ? 'https://oauth.reddit.com' : 'https://www.reddit.com';
  const sub = community?.trim().replace(/^r\//i, '');
  const path = sub ? `/r/${encodeURIComponent(sub)}/search` : '/search';
  const qs = new URLSearchParams({ q: query, sort: 'new', t: 'week', limit: '25', raw_json: '1' });
  if (sub) qs.set('restrict_sr', '1');
  const url = `${base}${path}${auth ? '' : '.json'}?${qs}`;

  const res = await fetch(url, {
    headers: { 'User-Agent': UA, ...(auth ? { Authorization: auth } : {}) },
    signal: AbortSignal.timeout(20000),
  });
  if (res.status === 403 || res.status === 429) {
    throw new Error(
      `Reddit blocked the request (HTTP ${res.status}). Add an Apify key (Integrations & keys → apify) or set REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET in the server .env.`
    );
  }
  if (!res.ok) throw new Error(`Reddit error HTTP ${res.status}`);
  const data: any = await res.json();
  const children: any[] = data?.data?.children || [];
  return children
    .map((c) => c.data)
    .filter((d) => d && d.id && d.author && d.author !== '[deleted]')
    .map((d) => ({
      platform: 'reddit' as const,
      externalId: String(d.id),
      author: String(d.author),
      title: d.title || undefined,
      body: String(d.selftext || '').slice(0, 3000),
      url: `https://www.reddit.com${d.permalink}`,
      community: d.subreddit,
      postedAt: new Date((d.created_utc || Date.now() / 1000) * 1000),
    }));
}

// ---------------------------------------------------------------- Twitter / X
async function fetchTwitter(query: string): Promise<RawPost[]> {
  const bearer = process.env.TWITTER_BEARER_TOKEN;
  if (bearer) {
    const qs = new URLSearchParams({
      query: `${query} -is:retweet -is:reply`,
      max_results: '25',
      'tweet.fields': 'created_at,author_id',
      expansions: 'author_id',
      'user.fields': 'username',
    });
    const res = await fetch(`https://api.twitter.com/2/tweets/search/recent?${qs}`, {
      headers: { Authorization: `Bearer ${bearer}` },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      throw new Error(
        res.status === 401 || res.status === 403
          ? 'X API rejected the token (your X plan may not include search). Check TWITTER_BEARER_TOKEN / plan.'
          : `X API error HTTP ${res.status}`
      );
    }
    const data: any = await res.json();
    const users = new Map<string, string>((data?.includes?.users || []).map((u: any) => [u.id, u.username]));
    return (data?.data || []).map((t: any) => {
      const handle = users.get(t.author_id) || t.author_id;
      return {
        platform: 'twitter' as const,
        externalId: String(t.id),
        author: String(handle),
        body: String(t.text || ''),
        url: `https://x.com/${handle}/status/${t.id}`,
        postedAt: new Date(t.created_at || Date.now()),
      };
    });
  }

  // Fallback: Apify tweet scraper using the Apify key already stored in the CRM
  const keys = await keyPool.getAvailableKeys('apify').catch(() => []);
  const apifyKey = keys[0]?.rawKey || process.env.APIFY_API_KEY || process.env.APIFY_TOKEN;
  if (!apifyKey) {
    throw new Error('Twitter/X needs either TWITTER_BEARER_TOKEN or an Apify key (Integrations & keys → apify).');
  }
  const res = await fetch(
    `https://api.apify.com/v2/acts/apidojo~tweet-scraper/run-sync-get-dataset-items?token=${encodeURIComponent(apifyKey)}&timeout=60`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ searchTerms: [query], maxItems: 25, sort: 'Latest' }),
      signal: AbortSignal.timeout(70000),
    }
  );
  if (!res.ok) throw new Error(`Apify Twitter scraper error HTTP ${res.status}`);
  const items: any[] = await res.json();
  if (!Array.isArray(items)) return [];
  return items
    .filter((t) => t && (t.id || t.id_str) && (t.text || t.fullText))
    .map((t) => {
      const handle = t.author?.userName || t.user?.screen_name || 'unknown';
      const id = String(t.id || t.id_str);
      return {
        platform: 'twitter' as const,
        externalId: id,
        author: String(handle),
        body: String(t.text || t.fullText),
        url: t.url || t.twitterUrl || `https://x.com/${handle}/status/${id}`,
        postedAt: new Date(t.createdAt || Date.now()),
      };
    });
}

// ---------------------------------------------------------------- AI scoring
const INTENT_RE = /\b(need|looking for|want|hire|hiring|recommend|anyone know|who can|help me|quote|budget|freelancer|agency|developer|designer|chahiye|zarurat)\b/i;

async function scorePosts(posts: Array<{ id: string; text: string }>): Promise<Map<string, { score: number; reason: string }>> {
  const out = new Map<string, { score: number; reason: string }>();
  const heuristic = (text: string) => (INTENT_RE.test(text) ? 55 : 20);
  if (posts.length === 0) return out;

  try {
    const list = posts.map((p, i) => `#${i + 1} ${p.text.slice(0, 500).replace(/\s+/g, ' ')}`).join('\n');
    const reply = await unifiedAiService.generateCompletion(
      [
        {
          role: 'system',
          content:
            'You qualify sales leads. For each numbered social post decide if the author is actively looking to PAY for a service/product (not just chatting, not selling something themselves). Reply with ONLY a JSON array like [{"n":1,"score":0-100,"reason":"max 12 words"}].',
        },
        { role: 'user', content: list },
      ],
      900
    );
    const json = reply.slice(reply.indexOf('['), reply.lastIndexOf(']') + 1);
    const parsed: any[] = JSON.parse(json);
    for (const r of parsed) {
      const p = posts[Number(r.n) - 1];
      if (p) out.set(p.id, { score: Math.max(0, Math.min(100, Math.round(Number(r.score) || 0))), reason: String(r.reason || '').slice(0, 160) });
    }
  } catch (err: any) {
    logger.warn('social', `AI scoring failed, using keyword heuristic: ${err?.message || err}`);
  }
  for (const p of posts) {
    if (!out.has(p.id)) out.set(p.id, { score: heuristic(p.text), reason: 'Keyword match (AI unavailable)' });
  }
  return out;
}

// ---------------------------------------------------------------- Service
let scanning = false;

export class SocialService {
  async listWatches() {
    return prisma.socialWatch.findMany({ orderBy: { createdAt: 'desc' } });
  }

  async addWatch(input: { platform: string; query: string; community?: string }) {
    const platform = input.platform as Platform;
    if (platform !== 'reddit' && platform !== 'twitter') throw new AppError('platform must be reddit or twitter', 400);
    const query = input.query?.trim();
    if (!query) throw new AppError('query is required', 400);
    return prisma.socialWatch.create({
      data: { platform, query: query.slice(0, 200), community: platform === 'reddit' ? input.community?.trim() || null : null },
    });
  }

  async updateWatch(id: string, data: { active?: boolean }) {
    return prisma.socialWatch.update({ where: { id }, data: { active: data.active } });
  }

  async deleteWatch(id: string) {
    await prisma.socialWatch.delete({ where: { id } });
    return { success: true };
  }

  /** Run every active watch (or a single one) and store new posts. */
  async scan(watchId?: string) {
    if (scanning) return { skipped: true, newPosts: 0, errors: ['A scan is already running'] };
    scanning = true;
    try {
      const watches = await prisma.socialWatch.findMany({ where: watchId ? { id: watchId } : { active: true } });
      let newPosts = 0;
      const errors: string[] = [];

      for (const w of watches) {
        try {
          const posts = w.platform === 'reddit' ? await fetchReddit(w.query, w.community || undefined) : await fetchTwitter(w.query);
          const existing = await prisma.socialLead.findMany({
            where: { platform: w.platform, externalId: { in: posts.map((p) => p.externalId) } },
            select: { externalId: true },
          });
          const seen = new Set(existing.map((e) => e.externalId));
          const fresh = posts.filter((p) => !seen.has(p.externalId));
          const scores = await scorePosts(fresh.map((p) => ({ id: p.externalId, text: `${p.title || ''} ${p.body}`.trim() })));

          for (const p of fresh) {
            const s = scores.get(p.externalId);
            await prisma.socialLead
              .create({
                data: {
                  platform: p.platform,
                  externalId: p.externalId,
                  author: p.author,
                  title: p.title,
                  body: p.body,
                  url: p.url,
                  community: p.community,
                  postedAt: p.postedAt,
                  query: w.query,
                  score: s?.score,
                  scoreReason: s?.reason,
                },
              })
              .then(() => newPosts++)
              .catch(() => {}); // unique race = already stored
          }
          await prisma.socialWatch.update({ where: { id: w.id }, data: { lastRunAt: new Date(), lastError: null } });
        } catch (err: any) {
          const msg = err?.message || String(err);
          errors.push(`${w.platform} "${w.query}": ${msg}`);
          await prisma.socialWatch.update({ where: { id: w.id }, data: { lastRunAt: new Date(), lastError: msg.slice(0, 300) } }).catch(() => {});
        }
      }
      return { skipped: false, newPosts, errors };
    } finally {
      scanning = false;
    }
  }

  async list(query: { platform?: string; status?: string; minScore?: number }) {
    const where: any = {};
    if (query.platform) where.platform = query.platform;
    if (query.status) where.status = query.status;
    else where.status = { not: 'dismissed' };
    if (query.minScore) where.score = { gte: query.minScore };
    const [items, counts] = await Promise.all([
      prisma.socialLead.findMany({ where, orderBy: [{ postedAt: 'desc' }], take: 200 }),
      prisma.socialLead.groupBy({ by: ['platform'], where: { status: { not: 'dismissed' } }, _count: { _all: true } }),
    ]);
    return {
      items,
      counts: Object.fromEntries(counts.map((c) => [c.platform, c._count._all])),
    };
  }

  async setStatus(id: string, status: string) {
    if (!['new', 'saved', 'contacted', 'dismissed'].includes(status)) throw new AppError('Invalid status', 400);
    return prisma.socialLead.update({ where: { id }, data: { status } });
  }

  /** Turn a social post into a normal CRM lead (so it enters the usual pipeline). */
  async convertToLead(id: string, userId: string) {
    const post = await prisma.socialLead.findUnique({ where: { id } });
    if (!post) throw new AppError('Post not found', 404);
    if (post.leadId) return { leadId: post.leadId, existing: true };

    const placeKey = `social_${post.platform}_${post.externalId}`;
    const found = await prisma.lead.findUnique({ where: { placeKey } });
    const lead =
      found ||
      (await prisma.lead.create({
        data: {
          placeKey,
          name: post.platform === 'reddit' ? `u/${post.author}` : `@${post.author}`,
          country: 'Online',
          city: post.platform === 'reddit' ? 'Reddit' : 'Twitter/X',
          website: post.url,
          source: post.platform,
          tags: ['social', post.platform],
          score: post.score != null ? { value: post.score, reason: post.scoreReason || '', at: new Date().toISOString() } : undefined,
          ownerId: userId,
          status: 'new',
        },
      }));

    await prisma.leadEvent
      .create({
        data: {
          leadId: lead.id,
          type: 'note',
          actorId: userId,
          payload: { text: `Found on ${post.platform}: ${post.title || ''}\n${post.body.slice(0, 600)}\n${post.url}` },
        },
      })
      .catch(() => {});
    await prisma.socialLead.update({ where: { id }, data: { leadId: lead.id, status: 'saved' } });
    return { leadId: lead.id, existing: false };
  }

  /** AI-drafted, helpful first reply. The human reviews and posts it manually. */
  async draftReply(id: string, offer?: string) {
    const post = await prisma.socialLead.findUnique({ where: { id } });
    if (!post) throw new AppError('Post not found', 404);
    const text = await unifiedAiService.generateCompletion(
      [
        {
          role: 'system',
          content:
            'You write short, genuinely helpful public replies to people asking for help on social media. 2-4 sentences. Give one concrete useful tip first, no hard sell, no links, no emojis spam. End by offering to share more details if they want. Reply in the same language as the post.',
        },
        {
          role: 'user',
          content: `Post by ${post.author}${post.community ? ` in r/${post.community}` : ''}:\n${post.title || ''}\n${post.body.slice(0, 1200)}\n\nOur service: ${offer || 'web development, CRM and digital marketing'}`,
        },
      ],
      300
    );
    return { draft: text.trim() };
  }
}

export const socialService = new SocialService();

/** Background auto-scan (called from server.ts). */
export function startSocialScheduler(intervalMs = 15 * 60 * 1000) {
  const timer = setInterval(() => {
    socialService.scan().catch((err) => logger.warn('social', `Auto scan failed: ${err?.message || err}`));
  }, intervalMs);
  timer.unref();
}
