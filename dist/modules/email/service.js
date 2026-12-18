import { prisma } from '../../db/prisma.js';
import { encrypt, decrypt } from '../../services/crypto.js';
import { logger } from '../../services/logger.js';
import nodemailer from 'nodemailer';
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
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
                logger.info('email', `Accepted email to ${options.to} via Resend`);
                return { delivered: true, provider: 'resend', providerMessageId: data.id, configured: true };
            }
            logger.warn('email', `Resend delivery failed for ${options.to}: ${data.message || res.status}`);
            return { delivered: false, provider: 'resend', error: `Resend: ${data.message || `HTTP ${res.status}`}`, configured: true };
        }
        catch (err) {
            return { delivered: false, provider: 'resend', error: `Resend: ${err.message}`, configured: true };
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
            const data = await res.json().catch(() => ({}));
            if (res.ok) {
                logger.info('email', `Accepted email to ${options.to} via Brevo`);
                return { delivered: true, provider: 'brevo', providerMessageId: data.messageId, configured: true };
            }
            return { delivered: false, provider: 'brevo', error: `Brevo: ${data.message || `HTTP ${res.status}`}`, configured: true };
        }
        catch (err) {
            return { delivered: false, provider: 'brevo', error: `Brevo: ${err.message}`, configured: true };
        }
    }
    logger.warn('email', `No external SMTP/Resend configured. Email saved in CRM database as internal record for: ${options.to}`);
    return { delivered: false, configured: false, error: 'No email provider (Resend/Brevo API key) is configured on the server, so nothing was actually sent.' };
}
/**
 * Send through the member's own mailbox (Gmail App Password or any SMTP server).
 * credentials JSON: gmail -> { appPassword } (or { pass }); smtp -> { host, port, user, pass, secure? }
 */
async function dispatchViaAccount(account, options) {
    let creds;
    try {
        creds = JSON.parse(decrypt(account.credentialsEnc));
    }
    catch {
        return { delivered: false, configured: true, provider: account.provider, error: 'Saved mailbox credentials could not be read. Re-add the account.' };
    }
    const isGmail = account.provider === 'gmail';
    const user = creds.user || account.email;
    const pass = String(creds.appPassword || creds.pass || '').replace(/\s+/g, '');
    if (!pass)
        return { delivered: false, configured: true, provider: account.provider, error: 'Mailbox has no password saved.' };
    try {
        const transport = nodemailer.createTransport(isGmail
            ? { host: 'smtp.gmail.com', port: 465, secure: true, auth: { user, pass } }
            : { host: creds.host, port: Number(creds.port) || 587, secure: creds.secure ?? Number(creds.port) === 465, auth: { user, pass } });
        const info = await transport.sendMail({
            from: `"${account.senderName.replace(/"/g, '')}" <${account.email}>`,
            to: options.to,
            subject: options.subject,
            html: options.html,
            text: options.text,
        });
        logger.info('email', `Sent email to ${options.to} via ${account.provider} mailbox ${account.email}`);
        return { delivered: true, configured: true, provider: account.provider, providerMessageId: String(info.messageId || '') };
    }
    catch (err) {
        const hint = isGmail && /Invalid login|535|Username and Password/i.test(err.message)
            ? ' (use a 16-character Google App Password; 2-step verification must be on)'
            : '';
        return { delivered: false, configured: true, provider: account.provider, error: `${account.provider}: ${err.message}${hint}` };
    }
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
        // Shown as "From" in the CRM. Own mailbox wins; otherwise the sender configured on the server (MAIL_FROM).
        const envFrom = process.env.MAIL_FROM || '';
        const envAddress = envFrom.match(/<([^>]+)>/)?.[1] || (envFrom.includes('@') ? envFrom.trim() : '');
        let fromEmail = envAddress || 'crm@crm.local';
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
        // Member's own Gmail/SMTP mailbox wins when set as default; otherwise Resend/Brevo from the server env
        const dispatchResult = account && (account.provider === 'gmail' || account.provider === 'smtp')
            ? await dispatchViaAccount(account, { to: input.to, subject, html: bodyHtml, text: bodyText })
            : await dispatchExternalEmail({
                from: fromEmail,
                to: input.to,
                subject,
                html: bodyHtml,
                text: bodyText,
            });
        // sent = provider accepted it; failed = provider rejected it; mock_sent = no provider configured
        const messageStatus = dispatchResult.delivered ? 'sent' : dispatchResult.configured ? 'failed' : 'mock_sent';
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
                error: dispatchResult.error || null,
                // "<provider>:<provider message id>" so the real delivery status can be looked up later
                messageId: dispatchResult.providerMessageId
                    ? `${dispatchResult.provider}:${dispatchResult.providerMessageId}`
                    : `msg_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`,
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
            deliveryNotice: dispatchResult.delivered ? `Accepted by ${dispatchResult.provider}. Delivery status will update shortly.` : dispatchResult.error,
        };
    }
    /**
     * Ask the mail provider what really happened to a message (delivered / bounced / spam ...)
     * and store it on the message.
     */
    async refreshStatus(id) {
        const msg = await prisma.emailMessage.findUnique({ where: { id } });
        if (!msg)
            throw new Error('Email not found');
        const m = (msg.messageId || '').match(/^(resend|brevo):(.+)$/);
        if (!m || msg.direction !== 'outbound')
            return msg; // nothing to track
        const [, provider, pid] = m;
        let resendKey = process.env.RESEND_API_KEY;
        let brevoKey = process.env.BREVO_API_KEY;
        try {
            const { keyPool } = await import('../../services/keyPool.js');
            if (!resendKey)
                resendKey = (await keyPool.getAvailableKeys('resend'))[0]?.rawKey;
            if (!brevoKey)
                brevoKey = (await keyPool.getAvailableKeys('brevo'))[0]?.rawKey;
        }
        catch { }
        let status = msg.status;
        let error = msg.error;
        try {
            if (provider === 'resend' && resendKey) {
                const res = await fetch(`https://api.resend.com/emails/${encodeURIComponent(pid)}`, {
                    headers: { Authorization: `Bearer ${resendKey}` },
                });
                const data = await res.json().catch(() => ({}));
                if (res.ok) {
                    const map = {
                        delivered: 'delivered',
                        opened: 'delivered',
                        clicked: 'delivered',
                        bounced: 'bounced',
                        complained: 'spam',
                        delivery_delayed: 'delayed',
                        sent: 'sent',
                        failed: 'failed',
                    };
                    status = map[data.last_event] || msg.status;
                    if (status === 'bounced')
                        error = 'Recipient server rejected the email (bounced). The address may not exist.';
                    if (status === 'spam')
                        error = 'Recipient marked this email as spam.';
                    if (status === 'delayed')
                        error = 'Delivery delayed — the recipient server has not accepted it yet.';
                }
            }
            else if (provider === 'brevo' && brevoKey) {
                const res = await fetch(`https://api.brevo.com/v3/smtp/statistics/events?messageId=${encodeURIComponent(pid)}&limit=50`, { headers: { 'api-key': brevoKey } });
                const data = await res.json().catch(() => ({}));
                if (res.ok) {
                    const events = (data.events || []).map((e) => String(e.event));
                    const has = (...n) => n.some((x) => events.includes(x));
                    if (has('spam')) {
                        status = 'spam';
                        error = 'Recipient marked this email as spam.';
                    }
                    else if (has('hardBounces', 'invalid')) {
                        status = 'bounced';
                        error = 'Recipient address is invalid or rejected the email (hard bounce).';
                    }
                    else if (has('softBounces', 'blocked')) {
                        status = 'bounced';
                        error = 'Recipient server temporarily rejected or blocked the email.';
                    }
                    else if (has('delivered', 'opened', 'clicks', 'uniqueOpened')) {
                        status = 'delivered';
                        error = null;
                    }
                    else if (has('deferred')) {
                        status = 'delayed';
                        error = 'Delivery deferred — the recipient server has not accepted it yet.';
                    }
                }
            }
        }
        catch (err) {
            logger.warn('email', `Status refresh failed for ${id}: ${err.message}`);
        }
        if (status !== msg.status || error !== msg.error) {
            return prisma.emailMessage.update({ where: { id }, data: { status, error } });
        }
        return msg;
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
        // Prove the mailbox login works BEFORE saving, so the user gets an immediate, clear error.
        if (input.provider === 'gmail' || input.provider === 'smtp') {
            const c = input.credentials || {};
            const pass = String(c.appPassword || c.pass || '').replace(/\s+/g, '');
            const user = c.user || input.email;
            const transport = nodemailer.createTransport(input.provider === 'gmail'
                ? { host: 'smtp.gmail.com', port: 465, secure: true, auth: { user, pass } }
                : { host: c.host, port: Number(c.port) || 587, secure: c.secure ?? Number(c.port) === 465, auth: { user, pass } });
            try {
                await transport.verify();
            }
            catch (err) {
                throw new Error(`Mailbox login failed: ${err.message}` +
                    (input.provider === 'gmail' ? ' — use a 16-character Google App Password (Google Account → Security → 2-Step Verification → App passwords).' : ''));
            }
            input.credentials = { ...c, appPassword: undefined, pass };
        }
        const credentialsEnc = encrypt(JSON.stringify(input.credentials));
        if (input.isDefault) {
            await prisma.emailAccount.updateMany({
                where: { userId: input.userId },
                data: { isDefault: false },
            });
        }
        const created = await prisma.emailAccount.create({
            data: {
                userId: input.userId,
                provider: input.provider,
                email: input.email,
                senderName: input.senderName,
                credentialsEnc,
                isDefault: input.isDefault ?? true,
            },
        });
        // never send the encrypted credentials back to the browser
        const { credentialsEnc: _omit, ...safe } = created;
        return safe;
    }
    async removeEmailAccount(userId, id) {
        await prisma.emailAccount.deleteMany({ where: { id, userId } });
        return { success: true };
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