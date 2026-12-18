import { prisma } from '../../db/prisma.js';
import { AppError } from '../../services/errors.js';
import { env } from '../../config/bootstrap.js';
import { notifyDiscord } from '../../services/discord.js';
/** Random unguessable room code for the CRM's own call rooms (served at /room/<code>). */
export function generateRoomCode() {
    const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
    const pick = (len) => Array.from({ length: len }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
    return `${pick(4)}-${pick(4)}-${pick(4)}`;
}
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
export class MeetingsService {
    /**
     * Email the room link + time to the participant (the receiver).
     * Never throws: scheduling must succeed even if mail is not configured.
     */
    async sendInvite(meeting, to, userId, recipientName) {
        const when = meeting.startTime.toUTCString().replace('GMT', 'UTC');
        const link = meeting.meetLink || '';
        const subject = `Meeting invite: ${meeting.title}`;
        const hello = recipientName ? `Hi ${esc(recipientName)},` : 'Hello,';
        const html = `<p>${hello}</p>` +
            `<p>You are invited to <b>${esc(meeting.title)}</b>.</p>` +
            `<p><b>When:</b> ${esc(when)}</p>` +
            `<p><a href="${esc(link)}" style="display:inline-block;padding:10px 18px;background:#059669;color:#fff;border-radius:8px;text-decoration:none">Join the video meeting</a></p>` +
            `<p>Or open this link: <a href="${esc(link)}">${esc(link)}</a></p>` +
            `<p style="color:#666;font-size:12px">No account or app needed. Just open the link in your browser and allow camera/microphone.</p>`;
        const text = `${recipientName ? `Hi ${recipientName},` : 'Hello,'}\n\nYou are invited to ${meeting.title}.\nWhen: ${when}\nJoin: ${link}\n`;
        try {
            const { emailService } = await import('../email/service.js');
            const sent = await emailService.sendEmail({
                userId,
                to,
                subject,
                bodyHtml: html,
                bodyText: text,
                // attach to the lead timeline only for real leads
                leadId: meeting.leadId !== 'team' && meeting.leadId !== 'general' ? meeting.leadId : undefined,
            });
            return { to, delivered: !!sent.delivered, notice: sent.deliveryNotice };
        }
        catch (err) {
            return { to, delivered: false, notice: err?.message || 'Email failed' };
        }
    }
    /** Resend the invite for an existing meeting (to a given address, or the lead's first email). */
    async resendInvite(id, userId, email) {
        const meeting = await prisma.meeting.findUnique({ where: { id } });
        if (!meeting)
            throw new AppError('Meeting not found', 404);
        let to = email?.trim();
        let name;
        if (!to && meeting.leadId !== 'team' && meeting.leadId !== 'general') {
            const lead = await prisma.lead.findUnique({ where: { id: meeting.leadId } }).catch(() => null);
            const emails = Array.isArray(lead?.emails) ? lead.emails : [];
            to = emails[0];
            name = lead?.name;
        }
        if (!to)
            throw new AppError('No email address available for this meeting', 400);
        return this.sendInvite(meeting, to, userId, name);
    }
    /**
     * Schedule a meeting with a lead with a CRM-hosted video room link
     */
    async scheduleMeeting(input) {
        let meetLink = input.meetLink?.trim();
        if (!meetLink) {
            // Own-server room (WebRTC via this CRM), no third-party meeting service
            meetLink = `${env.CLIENT_ORIGIN.replace(/\/$/, '')}/room/${generateRoomCode()}`;
        }
        const targetLeadId = input.leadId?.trim() || 'team';
        let lead = null;
        if (targetLeadId !== 'team' && targetLeadId !== 'general') {
            lead = await prisma.lead.findUnique({ where: { id: targetLeadId } }).catch(() => null);
        }
        const meeting = await prisma.meeting.create({
            data: {
                leadId: targetLeadId,
                userId: input.userId,
                title: input.title,
                startTime: input.startTime,
                endTime: input.endTime,
                meetLink,
                notes: input.notes,
                status: 'scheduled',
            },
        });
        // Email the receiver BEFORE advancing the lead status (sendEmail touches lead status).
        const leadEmails = Array.isArray(lead?.emails) ? lead.emails : [];
        const inviteTo = input.inviteEmail?.trim() || leadEmails[0];
        let invite = null;
        if (inviteTo) {
            invite = await this.sendInvite(meeting, inviteTo, input.userId, input.guestName || lead?.name);
        }
        if (lead) {
            // Advance lead status to 'meeting'
            await prisma.lead.update({
                where: { id: targetLeadId },
                data: { status: 'meeting' },
            }).catch(() => { });
            // Log on lead timeline with video call details
            await prisma.leadEvent.create({
                data: {
                    leadId: targetLeadId,
                    type: 'meeting',
                    actorId: input.userId,
                    payload: {
                        meetingId: meeting.id,
                        title: meeting.title,
                        startTime: meeting.startTime,
                        meetLink: meeting.meetLink,
                        notes: meeting.notes,
                    },
                },
            }).catch(() => { });
        }
        notifyDiscord({
            title: '📅 Meeting scheduled',
            description: meeting.title,
            fields: [
                { name: 'With', value: lead?.name || input.guestName || 'Team', inline: true },
                { name: 'When (UTC)', value: meeting.startTime.toUTCString(), inline: true },
                { name: 'Join link', value: meeting.meetLink || '-' },
            ],
        });
        return { ...meeting, invite };
    }
    /**
     * List scheduled meetings enriched with lead details
     */
    async listMeetings(query) {
        const where = {};
        if (query.leadId)
            where.leadId = query.leadId;
        if (query.userId)
            where.userId = query.userId;
        const meetings = await prisma.meeting.findMany({
            where,
            orderBy: { startTime: 'desc' },
            take: 100,
        });
        // Enrich meetings with lead information (business name, location, contact)
        const leadIds = Array.from(new Set(meetings.map((m) => m.leadId).filter(Boolean)));
        if (leadIds.length === 0)
            return meetings;
        const leads = await prisma.lead.findMany({
            where: { id: { in: leadIds } },
            select: {
                id: true,
                name: true,
                city: true,
                country: true,
                website: true,
                phoneNorm: true,
                phones: true,
                emails: true,
                tags: true,
            },
        });
        const leadMap = new Map(leads.map((l) => [l.id, l]));
        return meetings.map((m) => {
            let matchedLead = leadMap.get(m.leadId);
            if (!matchedLead && (m.leadId === 'team' || m.leadId === 'general')) {
                matchedLead = {
                    id: m.leadId,
                    name: 'Internal Team / Own Meeting',
                    city: 'Direct Room',
                    country: 'Online',
                };
            }
            return {
                ...m,
                lead: matchedLead || null,
            };
        });
    }
    /**
     * Update meeting status or notes
     */
    async updateMeeting(id, data) {
        const meeting = await prisma.meeting.update({
            where: { id },
            data,
        });
        if (data.status) {
            await prisma.leadEvent.create({
                data: {
                    leadId: meeting.leadId,
                    type: 'meeting',
                    actorId: meeting.userId,
                    payload: {
                        meetingId: meeting.id,
                        action: 'status_changed',
                        status: data.status,
                    },
                },
            });
        }
        return meeting;
    }
    /**
     * Delete / cancel a scheduled meeting
     */
    async deleteMeeting(id) {
        const existing = await prisma.meeting.findUnique({ where: { id } });
        if (!existing)
            throw new AppError('Meeting not found', 404);
        await prisma.meeting.delete({ where: { id } });
        return { success: true };
    }
}
export const meetingsService = new MeetingsService();
//# sourceMappingURL=service.js.map