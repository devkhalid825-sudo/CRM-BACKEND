import { prisma } from '../db/prisma.js';
import { encrypt, decrypt } from './crypto.js';
import { logger } from './logger.js';
const KEY = 'integrations.discord.webhook';
const WEBHOOK_RE = /^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/;
let cache = null;
export function isValidWebhook(url) {
    return WEBHOOK_RE.test(url.trim());
}
export async function getDiscordWebhook() {
    if (cache && Date.now() - cache.at < 30_000)
        return cache.url;
    const row = await prisma.appConfig.findUnique({ where: { key: KEY } }).catch(() => null);
    const url = row?.valueEnc ? decrypt(row.valueEnc) : null;
    cache = { url, at: Date.now() };
    return url;
}
export async function setDiscordWebhook(url, userId) {
    if (!url) {
        await prisma.appConfig.deleteMany({ where: { key: KEY } });
    }
    else {
        await prisma.appConfig.upsert({
            where: { key: KEY },
            update: { valueEnc: encrypt(url), updatedBy: userId, version: { increment: 1 } },
            create: { key: KEY, valueEnc: encrypt(url), group: 'integrations', updatedBy: userId },
        });
    }
    cache = null;
}
export async function postToWebhook(url, ev) {
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                username: 'Global CRM',
                embeds: [
                    {
                        title: ev.title.slice(0, 250),
                        description: ev.description?.slice(0, 1800),
                        color: ev.color ?? 0x10b981,
                        fields: (ev.fields || []).slice(0, 10).map((f) => ({ ...f, value: String(f.value || '-').slice(0, 900) })),
                        timestamp: new Date().toISOString(),
                    },
                ],
            }),
            signal: AbortSignal.timeout(10000),
        });
        if (!res.ok)
            return { ok: false, error: `Discord rejected the message (HTTP ${res.status}): ${(await res.text()).slice(0, 200)}` };
        return { ok: true };
    }
    catch (err) {
        return { ok: false, error: err.message };
    }
}
/** Fire-and-forget alert. Never throws and never blocks the caller. */
export function notifyDiscord(ev) {
    getDiscordWebhook()
        .then((url) => (url ? postToWebhook(url, ev) : null))
        .then((r) => {
        if (r && !r.ok)
            logger.warn('discord', r.error || 'send failed');
    })
        .catch(() => { });
}
//# sourceMappingURL=discord.js.map