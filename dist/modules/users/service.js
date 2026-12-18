import argon2 from 'argon2';
import mongoose from 'mongoose';
import { User } from '../../db/models/User.js';
import { prisma } from '../../db/prisma.js';
import { AppError } from '../../services/errors.js';
import { toUserDTO } from '../auth/service.js';
export class UsersService {
    isMongo() {
        return mongoose.connection.readyState === 1;
    }
    async listUsers() {
        if (!this.isMongo()) {
            const users = await prisma.user.findMany({
                where: { archivedAt: null },
                orderBy: { createdAt: 'desc' },
            });
            return users.map(toUserDTO);
        }
        const users = await User.find({ archivedAt: null }).sort({ createdAt: -1 });
        return users.map(toUserDTO);
    }
    async createUser(data) {
        const cleanEmail = data.email.toLowerCase().trim();
        if (!this.isMongo()) {
            const existing = await prisma.user.findFirst({
                where: { email: cleanEmail },
            });
            if (existing) {
                if (existing.archivedAt) {
                    const passwordHash = await argon2.hash(data.password);
                    const restored = await prisma.user.update({
                        where: { id: existing.id },
                        data: {
                            name: data.name,
                            passwordHash,
                            role: data.role,
                            active: true,
                            archivedAt: null,
                        },
                    });
                    return toUserDTO(restored);
                }
                throw new AppError('A user with this email already exists', 400);
            }
            const passwordHash = await argon2.hash(data.password);
            const created = await prisma.user.create({
                data: {
                    name: data.name,
                    email: cleanEmail,
                    passwordHash,
                    role: data.role,
                    active: true,
                    twoFactorEnabled: false,
                },
            });
            return toUserDTO(created);
        }
        const existing = await User.findOne({ email: cleanEmail });
        if (existing) {
            if (existing.archivedAt) {
                existing.name = data.name;
                existing.passwordHash = await argon2.hash(data.password);
                existing.role = data.role;
                existing.active = true;
                existing.archivedAt = null;
                await existing.save();
                return toUserDTO(existing);
            }
            throw new AppError('A user with this email already exists', 400);
        }
        const passwordHash = await argon2.hash(data.password);
        const created = await User.create({
            name: data.name,
            email: cleanEmail,
            passwordHash,
            role: data.role,
            active: true,
            twoFactor: { enabled: false },
        });
        return toUserDTO(created);
    }
    async updateUser(userId, data) {
        if (!this.isMongo()) {
            const user = await prisma.user.findUnique({ where: { id: userId } });
            if (!user || user.archivedAt) {
                throw new AppError('User not found', 404);
            }
            const updateData = {};
            if (data.name !== undefined)
                updateData.name = data.name;
            if (data.email !== undefined)
                updateData.email = data.email.toLowerCase();
            if (data.role !== undefined)
                updateData.role = data.role;
            if (data.active !== undefined)
                updateData.active = data.active;
            if (data.password) {
                updateData.passwordHash = await argon2.hash(data.password);
            }
            const updated = await prisma.user.update({
                where: { id: userId },
                data: updateData,
            });
            return toUserDTO(updated);
        }
        const user = await User.findById(userId);
        if (!user || user.archivedAt) {
            throw new AppError('User not found', 404);
        }
        if (data.name !== undefined)
            user.name = data.name;
        if (data.email !== undefined)
            user.email = data.email.toLowerCase();
        if (data.role !== undefined)
            user.role = data.role;
        if (data.active !== undefined)
            user.active = data.active;
        if (data.password) {
            user.passwordHash = await argon2.hash(data.password);
        }
        await user.save();
        return toUserDTO(user);
    }
    async deleteUser(userId) {
        if (!this.isMongo()) {
            const user = await prisma.user.findUnique({ where: { id: userId } });
            if (!user)
                throw new AppError('User not found', 404);
            await prisma.user.update({
                where: { id: userId },
                data: {
                    archivedAt: new Date(),
                    active: false,
                },
            });
            return;
        }
        const user = await User.findById(userId);
        if (!user)
            throw new AppError('User not found', 404);
        user.archivedAt = new Date();
        user.active = false;
        await user.save();
    }
    // ---------------------------------------------------------------------------
    // Online / offline presence tracking (persisted, survives server restarts)
    // ---------------------------------------------------------------------------
    /** A user counts as online if we heard a heartbeat within this window (heartbeat is every ~30s). */
    static ONLINE_WINDOW_MS = 100_000;
    /** A gap longer than this between heartbeats closes the session and starts a new one. */
    static SESSION_GAP_MS = 150_000;
    /**
     * Record periodic heartbeat: extends the open session or starts a new one after a gap.
     */
    async recordHeartbeat(userId, seconds, path, userAgent) {
        const now = new Date();
        const safeSeconds = Math.min(Math.max(seconds || 30, 1), 60);
        const open = await prisma.presenceSession.findFirst({
            where: { userId, endedAt: null },
            orderBy: { lastSeenAt: 'desc' },
        });
        if (open && now.getTime() - open.lastSeenAt.getTime() <= UsersService.SESSION_GAP_MS) {
            await prisma.presenceSession.update({
                where: { id: open.id },
                data: {
                    lastSeenAt: now,
                    activeSeconds: { increment: safeSeconds },
                    ...(path ? { path } : {}),
                },
            });
            return;
        }
        if (open) {
            // previous session went quiet: it ended when we last heard from it
            await prisma.presenceSession.update({ where: { id: open.id }, data: { endedAt: open.lastSeenAt } });
        }
        await prisma.presenceSession.create({
            data: { userId, startedAt: now, lastSeenAt: now, activeSeconds: safeSeconds, path: path || '/dashboard', userAgent },
        });
    }
    /** Seconds of [start,end] that fall inside [from,to). */
    static overlap(start, end, from, to) {
        const s = Math.max(start, from);
        const e = Math.min(end, to);
        return e > s ? Math.round((e - s) / 1000) : 0;
    }
    /**
     * Per-day online time for the last N days plus the most recent sessions of one user.
     */
    async getPresenceHistory(userId, days = 7) {
        const span = Math.min(Math.max(days, 1), 60);
        const dayStart = new Date();
        dayStart.setHours(0, 0, 0, 0);
        const from = new Date(dayStart.getTime() - (span - 1) * 86400000);
        const sessions = await prisma.presenceSession.findMany({
            where: { userId, lastSeenAt: { gte: from } },
            orderBy: { startedAt: 'desc' },
            take: 500,
        });
        const daily = [];
        for (let i = 0; i < span; i++) {
            const d0 = from.getTime() + i * 86400000;
            const d1 = d0 + 86400000;
            let seconds = 0;
            let count = 0;
            let first = null;
            let last = null;
            for (const s of sessions) {
                const o = UsersService.overlap(s.startedAt.getTime(), s.lastSeenAt.getTime(), d0, d1);
                if (o > 0 || (s.startedAt.getTime() >= d0 && s.startedAt.getTime() < d1)) {
                    seconds += o;
                    count += 1;
                    first = first === null ? Math.max(s.startedAt.getTime(), d0) : Math.min(first, Math.max(s.startedAt.getTime(), d0));
                    last = last === null ? Math.min(s.lastSeenAt.getTime(), d1) : Math.max(last, Math.min(s.lastSeenAt.getTime(), d1));
                }
            }
            daily.push({
                date: new Date(d0).toISOString(),
                seconds,
                sessions: count,
                firstSeen: first ? new Date(first).toISOString() : null,
                lastSeen: last ? new Date(last).toISOString() : null,
            });
        }
        return {
            daily,
            sessions: sessions.slice(0, 30).map((s) => ({
                id: s.id,
                startedAt: s.startedAt,
                endedAt: s.endedAt || s.lastSeenAt,
                live: !s.endedAt && Date.now() - s.lastSeenAt.getTime() <= UsersService.ONLINE_WINDOW_MS,
                seconds: Math.max(0, Math.round((s.lastSeenAt.getTime() - s.startedAt.getTime()) / 1000)),
                path: s.path,
            })),
        };
    }
    /**
     * Record lead click/view event by a sales rep or manager
     */
    async recordLeadView(userId, leadId, leadName) {
        try {
            await prisma.activityLog.create({
                data: {
                    actorId: userId,
                    action: 'view_lead',
                    entity: 'lead',
                    entityId: leadId,
                    meta: {
                        leadName: leadName || 'Lead',
                        viewedAt: new Date().toISOString(),
                    },
                },
            });
        }
        catch { }
    }
    /**
     * Get team performance, screen times, and live activity metrics
     */
    async getTeamPerformance() {
        const users = await prisma.user.findMany({
            where: { archivedAt: null },
            select: {
                id: true,
                name: true,
                email: true,
                role: true,
                active: true,
                lastLoginAt: true,
                createdAt: true,
            },
            orderBy: { createdAt: 'desc' },
        });
        const now = Date.now();
        // Query activity logs from today for leads viewed and actions
        const todayStart = new Date();
        todayStart.setHours(0, 0, 0, 0);
        const [leadViews, leadEvents, tasks] = await Promise.all([
            prisma.activityLog.findMany({
                where: {
                    action: 'view_lead',
                    createdAt: { gte: todayStart },
                },
                select: { actorId: true, entityId: true },
            }),
            prisma.leadEvent.findMany({
                where: {
                    createdAt: { gte: todayStart },
                },
                select: { actorId: true, type: true },
            }),
            prisma.activityLog.findMany({
                where: {
                    action: 'task',
                    entity: 'task',
                },
                select: { actorId: true, meta: true },
            }),
        ]);
        // Build maps for fast lookups
        const leadViewsCountMap = new Map();
        for (const v of leadViews) {
            if (v.actorId) {
                leadViewsCountMap.set(v.actorId, (leadViewsCountMap.get(v.actorId) || 0) + 1);
            }
        }
        const whatsappCountMap = new Map();
        const emailCountMap = new Map();
        const callCountMap = new Map();
        for (const ev of leadEvents) {
            if (!ev.actorId)
                continue;
            if (ev.type === 'whatsapp') {
                whatsappCountMap.set(ev.actorId, (whatsappCountMap.get(ev.actorId) || 0) + 1);
            }
            else if (ev.type.startsWith('email')) {
                emailCountMap.set(ev.actorId, (emailCountMap.get(ev.actorId) || 0) + 1);
            }
            else if (ev.type === 'call') {
                callCountMap.set(ev.actorId, (callCountMap.get(ev.actorId) || 0) + 1);
            }
        }
        const taskCompletedCountMap = new Map();
        for (const t of tasks) {
            if (t.actorId) {
                const meta = t.meta;
                if (meta?.status === 'completed') {
                    taskCompletedCountMap.set(t.actorId, (taskCompletedCountMap.get(t.actorId) || 0) + 1);
                }
            }
        }
        let activeNowCount = 0;
        let totalActiveSeconds = 0;
        // Presence sessions for the last 7 days (one query for the whole team)
        const dayStartMs = todayStart.getTime();
        const weekStartMs = dayStartMs - 6 * 86400000;
        const presenceRows = await prisma.presenceSession.findMany({
            where: { lastSeenAt: { gte: new Date(weekStartMs) } },
            orderBy: { startedAt: 'asc' },
        });
        const presenceByUser = new Map();
        for (const r of presenceRows) {
            const arr = presenceByUser.get(r.userId) || [];
            arr.push(r);
            presenceByUser.set(r.userId, arr);
        }
        // latest heartbeat ever (for users with no session this week)
        const latestSeen = await prisma.presenceSession.groupBy({ by: ['userId'], _max: { lastSeenAt: true } });
        const latestSeenMap = new Map(latestSeen.map((g) => [g.userId, g._max.lastSeenAt]));
        const members = await Promise.all(users.map(async (u) => {
            const rows = presenceByUser.get(u.id) || [];
            const lastRow = rows.length ? rows[rows.length - 1] : null;
            const lastSeenDate = lastRow?.lastSeenAt || latestSeenMap.get(u.id) || null;
            const isOnline = lastSeenDate ? now - lastSeenDate.getTime() < UsersService.ONLINE_WINDOW_MS : false;
            if (isOnline)
                activeNowCount++;
            let secondsToday = 0;
            let secondsWeek = 0;
            let sessionsToday = 0;
            let firstSeenToday = null;
            for (const r of rows) {
                const st = r.startedAt.getTime();
                const en = r.lastSeenAt.getTime();
                secondsWeek += UsersService.overlap(st, en, weekStartMs, now + 1);
                const t = UsersService.overlap(st, en, dayStartMs, now + 1);
                secondsToday += t;
                if (en >= dayStartMs) {
                    sessionsToday += 1;
                    const f = new Date(Math.max(st, dayStartMs));
                    if (!firstSeenToday || f < firstSeenToday)
                        firstSeenToday = f;
                }
            }
            totalActiveSeconds += secondsToday;
            // current streak: online since / offline since
            const onlineSince = isOnline && lastRow ? lastRow.startedAt : null;
            const onlineForSeconds = onlineSince ? Math.round((now - onlineSince.getTime()) / 1000) : 0;
            const offlineForSeconds = !isOnline && lastSeenDate ? Math.round((now - lastSeenDate.getTime()) / 1000) : null;
            const hours = Math.floor(secondsToday / 3600);
            const mins = Math.floor((secondsToday % 3600) / 60);
            const screenTimeFormatted = hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
            // Fetch last 3 recent activities
            const recentLogs = await prisma.activityLog.findMany({
                where: { actorId: u.id },
                orderBy: { createdAt: 'desc' },
                take: 5,
            });
            const recentActivities = recentLogs.map((l) => {
                const meta = l.meta || {};
                let description = l.action;
                if (l.action === 'view_lead')
                    description = `Viewed Lead: ${meta.leadName || 'Lead'}`;
                else if (l.action === 'contact_lead')
                    description = `Contacted via ${meta.channel || 'Channel'}`;
                else if (l.action === 'task')
                    description = `Task: ${meta.title || 'Task'}`;
                return {
                    id: l.id,
                    action: l.action,
                    description,
                    time: l.createdAt,
                };
            });
            return {
                id: u.id,
                name: u.name,
                email: u.email,
                role: u.role,
                active: u.active,
                isOnline,
                lastActive: lastSeenDate ? lastSeenDate.toISOString() : u.lastLoginAt,
                lastSeenAt: lastSeenDate ? lastSeenDate.toISOString() : null,
                lastLoginAt: u.lastLoginAt,
                onlineSince: onlineSince ? onlineSince.toISOString() : null,
                onlineForSeconds,
                offlineForSeconds,
                todaySeconds: secondsToday,
                weekSeconds: secondsWeek,
                sessionsToday,
                firstSeenToday: firstSeenToday ? firstSeenToday.toISOString() : null,
                currentPath: isOnline ? lastRow?.path || null : null,
                screenTimeSeconds: secondsToday,
                screenTimeFormatted,
                leadsClicked: leadViewsCountMap.get(u.id) || 0,
                whatsappSent: whatsappCountMap.get(u.id) || 0,
                emailsSent: emailCountMap.get(u.id) || 0,
                callsMade: callCountMap.get(u.id) || 0,
                tasksCompleted: taskCompletedCountMap.get(u.id) || 0,
                recentActivities,
            };
        }));
        return {
            summary: {
                totalStaff: users.length,
                salesReps: users.filter((u) => u.role === 'sales').length,
                managers: users.filter((u) => u.role === 'manager').length,
                admins: users.filter((u) => u.role === 'admin').length,
                activeNow: activeNowCount,
                offlineNow: users.length - activeNowCount,
                totalScreenTimeHours: Math.round((totalActiveSeconds / 3600) * 10) / 10,
            },
            members,
        };
    }
    /**
     * Get detailed activity log for a specific user
     */
    async getUserActivities(targetUserId) {
        const logs = await prisma.activityLog.findMany({
            where: { actorId: targetUserId },
            orderBy: { createdAt: 'desc' },
            take: 50,
        });
        return logs.map((l) => {
            const meta = l.meta || {};
            let title = l.action;
            if (l.action === 'view_lead')
                title = `Opened Lead: ${meta.leadName || 'Lead'}`;
            else if (l.action === 'contact_lead')
                title = `Pitched Lead via ${meta.channel || 'WhatsApp/Email'}`;
            else if (l.action === 'task')
                title = `Task Action: ${meta.title || 'Task'}`;
            return {
                id: l.id,
                action: l.action,
                title,
                entity: l.entity,
                entityId: l.entityId,
                meta,
                createdAt: l.createdAt,
            };
        });
    }
}
export const usersService = new UsersService();
//# sourceMappingURL=service.js.map