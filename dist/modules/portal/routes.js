import { Router } from 'express';
import { prisma } from '../../db/prisma.js';
import { authenticateToken } from '../../middleware/auth.js';
import { tasksService } from '../tasks/service.js';
export const portalRoutes = Router();
portalRoutes.use(authenticateToken);
/**
 * "My Portal": everything assigned to the signed-in member in one call.
 * Admins/managers may pass ?userId= to preview a teammate's portal.
 */
portalRoutes.get('/me', async (req, res) => {
    try {
        const viewer = req.user;
        const isLead = viewer.role === 'admin' || viewer.role === 'manager';
        const userId = isLead && req.query.userId ? String(req.query.userId) : viewer.id;
        const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true, email: true, role: true } });
        if (!user)
            return res.status(404).json({ success: false, error: 'User not found' });
        const startOfDay = new Date();
        startOfDay.setHours(0, 0, 0, 0);
        const mine = { ownerId: userId, archivedAt: null };
        const [byStatus, leads, newLeads, meetings, tasks, doneToday] = await Promise.all([
            prisma.lead.groupBy({ by: ['status'], where: mine, _count: { _all: true } }),
            prisma.lead.findMany({
                where: mine,
                orderBy: { updatedAt: 'desc' },
                take: 25,
                select: { id: true, name: true, city: true, country: true, status: true, phoneNorm: true, emails: true, categoryName: true, updatedAt: true, tags: true },
            }),
            prisma.lead.findMany({
                where: { ...mine, status: 'new' },
                orderBy: { createdAt: 'desc' },
                take: 10,
                select: { id: true, name: true, city: true, country: true, phoneNorm: true, categoryName: true },
            }),
            prisma.meeting.findMany({
                where: { userId, status: 'scheduled', startTime: { gte: new Date(Date.now() - 3600_000) } },
                orderBy: { startTime: 'asc' },
                take: 10,
            }),
            tasksService.listTasks(userId, 'sales').catch(() => []),
            prisma.leadEvent.count({ where: { actorId: userId, createdAt: { gte: startOfDay } } }),
        ]);
        const counts = {};
        byStatus.forEach((r) => (counts[r.status] = r._count._all));
        const total = Object.values(counts).reduce((a, b) => a + b, 0);
        const openTasks = tasks.filter((t) => t.status !== 'done' && t.status !== 'completed');
        res.json({
            success: true,
            data: {
                user,
                stats: {
                    assigned: total,
                    fresh: counts['new'] || 0,
                    inProgress: total - (counts['new'] || 0) - (counts['won'] || 0) - (counts['lost'] || 0),
                    won: counts['won'] || 0,
                    lost: counts['lost'] || 0,
                    openTasks: openTasks.length,
                    actionsToday: doneToday,
                },
                byStatus: counts,
                leads,
                newLeads,
                meetings,
                tasks: openTasks.slice(0, 15),
            },
        });
    }
    catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});
//# sourceMappingURL=routes.js.map