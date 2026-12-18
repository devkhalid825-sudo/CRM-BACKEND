import { env } from './bootstrap.js';
/**
 * Browser origins allowed to call the API / sockets.
 * Production: CLIENT_ORIGIN + CORS_ORIGINS (comma separated) + legacy domain only.
 * Development: localhost is also allowed.
 */
const extra = (process.env.CORS_ORIGINS || '')
    .split(',')
    .map((o) => o.trim().replace(/\/$/, ''))
    .filter(Boolean);
const fixed = [env.CLIENT_ORIGIN, 'http://muhammadkhalid.work.gd', 'https://muhammadkhalid.work.gd', ...extra]
    .filter(Boolean)
    .map((o) => String(o).replace(/\/$/, ''));
export function isAllowedOrigin(origin) {
    if (!origin)
        return true; // same-origin / server-to-server / mobile
    if (fixed.includes(origin.replace(/\/$/, '')))
        return true;
    if (env.NODE_ENV !== 'production' && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin))
        return true;
    return false;
}
//# sourceMappingURL=origins.js.map