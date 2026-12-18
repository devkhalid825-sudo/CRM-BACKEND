import { prisma } from '../../db/prisma.js';
import { encrypt } from '../../services/crypto.js';
import { logger } from '../../services/logger.js';
/**
 * Real outbound delivery engine supporting Resend and Brevo APIs
 */
async function dispatchExternalEmail(options) {
    let resendKey = process.env.RESEND_API_KEY;
    let brevoKey = process.env.BREVO_API_KEY;
    if (!brevoKey && !resendKey) {
        try {
            const { keyPool } = await import('../../services/keyPool.js');
            const brevoKeys = await keyPool.getAvailableKeys('brevo');
            if (brevoKeys.length > 0)
                brevoKey = brevoKeys[0].rawKey;
            const resendKeys = await keyPool.getAvailableKeys('resend');
            if (resendKeys.length > 0)
                resendKey = resendKeys[0].rawKey;
        }
        catch { }
    }
    if (resendKey) {
        try {
            const fromAddr = process.env.MAIL_FROM || 'Global CRM <onboarding@resend.dev>';
            const res = await fetch('https://api.resend.com/emails', {
                method: 'POST',
                headers: {
                    Authorization: `Bearer ${resendKey}`,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    from: fromAddr,
                    to: [options.to],
                    subject: options.subject,
                    html: options.html,
                    text: options.text,
                }),
            });
            if (res.ok) {
                logger.info('email', `Delivered real email to ${options.to} via Resend`);
                return { delivered: true, provider: 'resend' };
            }
            const data = await res.json().catch(() => ({}));
            logger.warn('email', `Resend delivery failed for ${options.to}: ${data.message || res.status}`);
            return { delivered: false, error: data.message || `HTTP ${res.status}` };
        }
        catch (err) {
            return { delivered: false, error: err.message };
        }
    }
    if (brevoKey) {
        try {
            const rawFrom = process.env.MAIL_FROM || 'devkhalid825@gmail.com';
            const emailMatch = rawFrom.match(/<([^>]+)>/);
            const fromEmail = emailMatch ? emailMatch[1] : rawFrom.trim();
            const fromName = rawFrom.includes('<') ? rawFrom.split('<')[0].trim() : 'Global CRM';
            const res = await fetch('https://api.brevo.com/v3/smtp/email', {
                method: 'POST',
                headers: {
                    'api-key': brevoKey,
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({
                    sender: { email: fromEmail, name: fromName || 'Global CRM' },
                    to: [{ email: options.to }],
                    subject: options.subject,
                    htmlContent: options.html,
                    textContent: options.text,
                }),
            });
            if (res.ok) {
                logger.info('email', `Delivered real email to ${options.to} via Brevo`);
                return { delivered: true, provider: 'brevo' };
            }
            const data = await res.json().catch(() => ({}));
            return { delivered: false, error: data.message || `HTTP ${res.status}` };
        }
        catch (err) {
            return { delivered: false, error: err.message };
        }
    }
    logger.warn('email', `No external SMTP/Resend configured. Email saved in CRM database as internal record for: ${options.to}`);
    return { delivered: false, error: 'No external SMTP or Resend/Brevo API key configured in .env' };
}
export async function isEmailProviderConfigured() {
    if (process.env.RESEND_API_KEY || process.env.BREVO_API_KEY)
        return true;
    try {
        const { keyPool } = await import('../../services/keyPool.js');
        return ((await keyPool.getAvailableKeys('brevo')).length > 0 || (await keyPool.getAvailableKeys('resend')).length > 0);
    }
    catch {
        return false;
    }
}
const bulkRunning = new Set();
export class EmailService {
    /** Leads that have at least one valid email, filtered by audience */
    async resolveBulkAudience(audience, leadIds, limit = 100) {
        const where = { archivedAt: null };
        if (audience === 'selected')
            where.id = { in: leadIds || [] };
        if (audience === 'status_new')
            where.status = 'new';
        const leads = await prisma.lead.findMany({ where, orderBy: { createdAt: 'desc' }, take: 5000 });
        let alreadyEmailed = new Set();
        if (audience === 'not_emailed') {
            const sent = await prisma.emailMessage.findMany({
                where: { direction: 'outbound', leadId: { not: null } },
                select: { leadId: true },
                distinct: ['leadId'],
            });
            alreadyEmailed = new Set(sent.map((m) => m.leadId));
        }
        const out = [];
        for (const l of leads) {
            if (alreadyEmailed.has(l.id))
                continue;
            const list = Array.isArray(l.emails) ? l.emails : [];
            const email = list.map((e) => String(e).trim()).find((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
            if (email)
                out.push({ id: l.id, name: l.name, email });
            if (out.length >= limit)
                break;
        }
        return out;
    }
    /** Sends in the background (slowly, to protect sender reputation). Returns the number queued. */
    async startBulkSend(input) {
        if (bulkRunning.has(input.userId))
            throw new Error('A bulk send is already running for your account');
        const limit = Math.min(Math.max(input.limit || 100, 1), 200);
        const targets = await this.resolveBulkAudience(input.audience, input.leadIds, limit);
        if (targets.length === 0)
            return { queued: 0 };
        const html = input.bodyText
            .split(/\n{2,}/)
            .map((p) => `<p>${p.replace(/\n/g, '<br>')}</p>`)
            .join('');
        bulkRunning.add(input.userId);
        (async () => {
            let ok = 0;
            let failed = 0;
            for (const t of targets) {
                try {
                    await this.sendEmail({
                        leadId: t.id,
                        userId: input.userId,
                        to: t.email,
                        subject: input.subject,
                        bodyText: input.bodyText,
                        bodyHtml: html,
                    });
                    ok++;
                }
                catch (e) {
                    failed++;
                    logger.warn('email', `Bulk send to ${t.email} failed: ${e?.message}`);
                }
                await new Promise((r) => setTimeout(r, 1500));
            }
            logger.info('email', `Bulk send finished: ${ok} sent, ${failed} failed`);
            bulkRunning.delete(input.userId);
        })().catch(() => bulkRunning.delete(input.userId));
        return { queued: targets.length };
    }
    /**
     * Seed default sales email templates if none exist
     */
    async ensureDefaultTemplates() {
        const count = await prisma.emailTemplate.count();
        if (count > 0)
            return;
        const defaults = [
            {
                name: 'Cold Outreach - Digital Growth',
                subject: 'Quick question regarding {{name}} online presence',
                bodyHtml: '<p>Hi {{name}},</p><p>I noticed your business in {{city}} and loved the work you are doing in the {{category}} sector. Are you currently taking on new clients this month?</p><p>We specialize in driving high-intent customer acquisition for local leaders. Would you be open to a brief 5-minute chat this week?</p><p>Best regards,<br/>The Growth Team</p>',
                bodyText: 'Hi {{name}},\n\nI noticed your business in {{city}} and loved the work you are doing in the {{category}} sector. Are you currently taking on new clients this month?\n\nWould you be open to a brief 5-minute chat this week?\n\nBest regards,\nThe Growth Team',
                category: 'outreach',
                variables: ['name', 'city', 'category'],
            },
            {
                name: 'First Follow-Up (No Reply)',
                subject: 'Following up: Growth strategy for {{name}}',
                bodyHtml: '<p>Hi {{name}},</p><p>Following up on my previous note. I know you are busy managing operations at {{name}}. Just wanted to see if exploring new qualified leads is on your radar this quarter?</p><p>Let me know if Tuesday or Thursday works better for a quick call.</p><p>Best regards,</p>',
                bodyText: 'Hi {{name}},\n\nFollowing up on my previous note. I know you are busy managing operations. Just wanted to see if exploring new qualified leads is on your radar this quarter?\n\nBest regards,',
                category: 'followup',
                variables: ['name'],
            },
            {
                name: 'Meeting Confirmation',
                subject: 'Confirmed: Strategy Meeting with {{name}}',
                bodyHtml: '<p>Hi {{name}},</p><p>Thank you for connecting! Looking forward to our scheduled discussion to review your growth roadmap.</p><p>Feel free to reply directly to this email if you need to adjust our meeting time.</p>',
                bodyText: 'Hi {{name}},\n\nThank you for connecting! Looking forward to our scheduled discussion to review your growth roadmap.\n\nBest regards,',
                category: 'meeting',
                variables: ['name'],
            },
        ];
        for (const t of defaults) {
            await prisma.emailTemplate.create({ data: t });
        }
        logger.info('email', `Seeded ${defaults.length} default commercial email templates.`);
    }
    /**
     * Send an email and attach it to the Lead timeline
     */
    async sendEmail(input) {
        let fromEmail = 'crm@crm.local';
        const account = await prisma.emailAccount.findFirst({
            where: { userId: input.userId, isDefault: true },
        });
        if (account) {
            fromEmail = account.email;
        }
        // Replace variables in subject and body if leadId is provided
        let subject = input.subject;
        let bodyHtml = input.bodyHtml || `<p>${input.bodyText || ''}</p>`;
        let bodyText = input.bodyText || '';
        if (input.leadId) {
            const lead = await prisma.lead.findUnique({ where: { id: input.leadId } });
            if (lead) {
                const replaceMap = {
                    name: lead.name,
                    city: lead.city,
                    country: lead.country,
                    category: lead.categoryName || 'business',
                    website: lead.website || '',
                };
                for (const [k, v] of Object.entries(replaceMap)) {
                    const reg = new RegExp(`{{${k}}}`, 'g');
                    subject = subject.replace(reg, v);
                    bodyHtml = bodyHtml.replace(reg, v);
                    bodyText = bodyText.replace(reg, v);
                }
            }
        }
        // Dispatch real external email if Resend or Brevo is configured
        const dispatchResult = await dispatchExternalEmail({
            from: fromEmail,
            to: input.to,
            subject,
            html: bodyHtml,
            text: bodyText,
        });
        const messageStatus = dispatchResult.delivered ? 'sent' : 'mock_sent';
        // Save EmailMessage record
        const message = await prisma.emailMessage.create({
            data: {
                leadId: input.leadId,
                userId: input.userId,
                direction: 'outbound',
                from: fromEmail,
                to: input.to,
                subject,
                bodyHtml,
                bodyText,
                status: messageStatus,
                messageId: `msg_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
            },
        });
        // Automatically record event on lead timeline
        if (input.leadId) {
            await prisma.leadEvent.create({
                data: {
                    leadId: input.leadId,
                    type: 'email_out',
                    actorId: input.userId,
                    payload: {
                        subject,
                        to: input.to,
                        from: fromEmail,
                        messageId: message.id,
                    },
                },
            });
            // Update lead status and tags
            const lead = await prisma.lead.findUnique({ where: { id: input.leadId } });
            if (lead) {
                const currentTags = Array.isArray(lead.tags) ? lead.tags : [];
                const updatedTags = Array.from(new Set([...currentTags, 'Email Sent']));
                const newStatus = lead.status === 'contacted_whatsapp' || lead.status === 'contacted_both'
                    ? 'contacted_both'
                    : 'contacted_email';
                await prisma.lead.update({
                    where: { id: input.leadId },
                    data: {
                        status: newStatus,
                        tags: updatedTags,
                    },
                }).catch(() => { });
            }
        }
        return {
            ...message,
            delivered: dispatchResult.delivered,
            deliveryNotice: dispatchResult.delivered ? 'Sent via live mail provider' : dispatchResult.error,
        };
    }
    /**
     * List email messages
     */
    async listEmails(query) {
        const where = {};
        if (query.leadId)
            where.leadId = query.leadId;
        if (query.userId)
            where.userId = query.userId;
        return prisma.emailMessage.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            take: query.limit || 50,
        });
    }
    /**
     * List email templates
     */
    async getTemplates() {
        await this.ensureDefaultTemplates();
        return prisma.emailTemplate.findMany({
            orderBy: { createdAt: 'asc' },
        });
    }
    /**
     * Create an email template
     */
    async createTemplate(input) {
        return prisma.emailTemplate.create({
            data: {
                name: input.name,
                subject: input.subject,
                bodyHtml: input.bodyHtml,
                bodyText: input.bodyText,
                category: input.category || 'general',
            },
        });
    }
    /**
     * Add email account credentials (encrypted)
     */
    async addEmailAccount(input) {
        const credentialsEnc = encrypt(JSON.stringify(input.credentials));
        if (input.isDefault) {
            await prisma.emailAccount.updateMany({
                where: { userId: input.userId },
                data: { isDefault: false },
            });
        }
        return prisma.emailAccount.create({
            data: {
                userId: input.userId,
                provider: input.provider,
                email: input.email,
                senderName: input.senderName,
                credentialsEnc,
                isDefault: input.isDefault ?? true,
            },
        });
    }
    /**
     * List accounts configured for user
     */
    async getEmailAccounts(userId) {
        const accounts = await prisma.emailAccount.findMany({
            where: { userId },
            orderBy: { createdAt: 'desc' },
        });
        return accounts.map((a) => ({
            id: a.id,
            email: a.email,
            provider: a.provider,
            senderName: a.senderName,
            isDefault: a.isDefault,
            createdAt: a.createdAt,
        }));
    }
}
export const emailService = new EmailService();
//# sourceMappingURL=service.js.map