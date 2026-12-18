import { notifyDiscord } from '../../services/discord.js';
import { prisma } from '../../db/prisma.js';
import { geminiProvider } from '../../integrations/ai/gemini.js';
import { keyPool } from '../../services/keyPool.js';
import { logger } from '../../services/logger.js';
import { env } from '../../config/bootstrap.js';
import { emailService } from '../email/service.js';
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
/** Several ready-made service packages so auto-generated proposals vary instead of repeating. */
const PACKAGE_TEMPLATES = [
    {
        title: 'Website & Online Booking Revamp for {{name}}',
        summary: 'A fast, mobile-first website with online enquiry/booking so {{name}} converts more visitors in {{city}} into paying clients.',
        items: [
            { item: 'Modern responsive website (up to 6 pages)', qty: 1, rate: 600 },
            { item: 'Enquiry / booking forms + WhatsApp button', qty: 1, rate: 150 },
            { item: 'Basic on-page SEO & speed optimisation', qty: 1, rate: 200 },
        ],
    },
    {
        title: 'Local SEO & Google Maps Growth Plan for {{name}}',
        summary: 'Rank {{name}} higher on Google Maps in {{city}} with profile optimisation, review growth and local citations.',
        items: [
            { item: 'Google Business Profile optimisation', qty: 1, rate: 200 },
            { item: 'Local SEO & citations setup', qty: 1, rate: 300 },
            { item: 'Monthly review & ranking management', qty: 3, rate: 150 },
        ],
    },
    {
        title: 'Meta Ads & Lead Funnel for {{name}}',
        summary: 'Pixel tracking, retargeting and a lead-generation funnel to bring qualified enquiries to {{name}} every week.',
        items: [
            { item: 'Meta Pixel + conversion tracking setup', qty: 1, rate: 150 },
            { item: 'Ad creatives & campaign build', qty: 1, rate: 350 },
            { item: 'Monthly ad management & reporting', qty: 3, rate: 250 },
        ],
    },
    {
        title: 'WhatsApp Sales Automation for {{name}}',
        summary: 'Turn WhatsApp into a sales channel for {{name}}: catalogue, instant replies and automated follow-ups.',
        items: [
            { item: 'WhatsApp catalogue & quick-reply setup', qty: 1, rate: 250 },
            { item: 'Automated follow-up flows', qty: 1, rate: 300 },
            { item: 'Team training & handover', qty: 1, rate: 100 },
        ],
    },
    {
        title: 'Complete Digital Presence Package for {{name}}',
        summary: 'Website, local SEO and ads in one package, built to grow {{name}} in {{city}} with a clear monthly plan.',
        items: [
            { item: 'Brand-ready website', qty: 1, rate: 700 },
            { item: 'Local SEO & Maps optimisation', qty: 1, rate: 300 },
            { item: 'Social & ads kickoff campaign', qty: 1, rate: 400 },
        ],
    },
];
function randomPackage(lead) {
    const tpl = PACKAGE_TEMPLATES[Math.floor(Math.random() * PACKAGE_TEMPLATES.length)];
    const fill = (t) => t.replace(/{{name}}/g, lead.name).replace(/{{city}}/g, lead.city || 'your area');
    // small random price variation so proposals are not identical
    const factor = 0.9 + Math.random() * 0.3;
    return {
        title: fill(tpl.title),
        notes: fill(tpl.summary),
        items: tpl.items.map((it) => ({ ...it, rate: Math.round((it.rate * factor) / 10) * 10 })),
    };
}
function buildProposalEmail(opts) {
    const rows = opts.items
        .map((it) => `<tr><td style="padding:8px 0;border-bottom:1px solid #eee">${esc(it.item)}</td>` +
        `<td style="padding:8px 0;border-bottom:1px solid #eee;text-align:right">${it.qty} × ${opts.currency} ${Number(it.rate).toLocaleString()}</td></tr>`)
        .join('');
    const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#111">` +
        `<p>Hi ${esc(opts.leadName)},</p>` +
        `<p>We prepared a proposal for you: <strong>${esc(opts.title)}</strong>.</p>` +
        (opts.notes ? `<p style="color:#444">${esc(opts.notes)}</p>` : '') +
        `<table style="width:100%;border-collapse:collapse;font-size:14px">${rows}` +
        `<tr><td style="padding:10px 0;font-weight:bold">Total</td><td style="padding:10px 0;text-align:right;font-weight:bold">${opts.currency} ${opts.total.toLocaleString()}</td></tr></table>` +
        `<p style="margin:24px 0"><a href="${esc(opts.link)}" style="background:#111;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;display:inline-block">View &amp; accept proposal</a></p>` +
        `<p style="font-size:12px;color:#777">Or open this link: ${esc(opts.link)}</p>` +
        `<p>Happy to jump on a quick call whenever suits you.</p></div>`;
    const text = `Hi ${opts.leadName},\n\nWe prepared a proposal for you: ${opts.title}\nTotal: ${opts.currency} ${opts.total.toLocaleString()}\n\nView & accept: ${opts.link}\n`;
    return { html, text };
}
export class ProposalsService {
    /**
     * Create a new commercial proposal with unique public token
     */
    async createProposal(input) {
        const totalAmount = input.items.reduce((sum, it) => sum + it.qty * it.rate, 0);
        const proposal = await prisma.proposal.create({
            data: {
                leadId: input.leadId,
                userId: input.userId,
                title: input.title,
                currency: input.currency || 'USD',
                items: input.items,
                totalAmount,
                status: 'draft',
                notes: input.notes,
                validUntil: input.validUntil,
            },
        });
        // Record on lead timeline
        await prisma.leadEvent.create({
            data: {
                leadId: input.leadId,
                type: 'proposal',
                actorId: input.userId,
                payload: {
                    proposalId: proposal.id,
                    title: proposal.title,
                    totalAmount,
                    currency: proposal.currency,
                    token: proposal.token,
                },
            },
        });
        // Advance lead status to 'proposal' if not already won
        const lead = await prisma.lead.findUnique({ where: { id: input.leadId } });
        if (lead && lead.status !== 'won') {
            await prisma.lead.update({
                where: { id: input.leadId },
                data: { status: 'proposal' },
            });
        }
        return proposal;
    }
    /**
     * List proposals for CRM dashboard
     */
    async listProposals(query) {
        const where = {};
        if (query.leadId)
            where.leadId = query.leadId;
        if (query.userId)
            where.userId = query.userId;
        return prisma.proposal.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            take: 50,
        });
    }
    /**
     * Get single proposal by ID
     */
    async getProposalById(id) {
        return prisma.proposal.findUnique({ where: { id } });
    }
    /**
     * Public Client Portal: Get proposal by public token (tracks viewedAt)
     */
    async getProposalByToken(token) {
        const proposal = await prisma.proposal.findUnique({ where: { token } });
        if (!proposal)
            return null;
        // Track first view
        if (!proposal.viewedAt) {
            await prisma.proposal.update({
                where: { id: proposal.id },
                data: { viewedAt: new Date(), status: proposal.status === 'draft' ? 'sent' : proposal.status },
            });
            notifyDiscord({ title: '👀 Proposal viewed by client', description: proposal.title });
            await prisma.leadEvent.create({
                data: {
                    leadId: proposal.leadId,
                    type: 'proposal',
                    payload: {
                        action: 'proposal_viewed',
                        title: proposal.title,
                        token,
                    },
                },
            });
        }
        const lead = await prisma.lead.findUnique({
            where: { id: proposal.leadId },
            select: { name: true, city: true, country: true, website: true },
        });
        return { ...proposal, lead };
    }
    /**
     * Public Client Portal: Accept or reject proposal
     */
    async updatePublicProposalAction(token, action, clientNotes) {
        const proposal = await prisma.proposal.findUnique({ where: { token } });
        if (!proposal)
            throw new Error('Proposal not found');
        const newStatus = action === 'accept' ? 'accepted' : 'rejected';
        const acceptedAt = action === 'accept' ? new Date() : null;
        const updated = await prisma.proposal.update({
            where: { id: proposal.id },
            data: {
                status: newStatus,
                acceptedAt,
                notes: clientNotes ? `${proposal.notes || ''}\nClient feedback: ${clientNotes}`.trim() : proposal.notes,
            },
        });
        notifyDiscord({
            title: action === 'accept' ? '🎉 Proposal ACCEPTED' : '❌ Proposal rejected',
            description: proposal.title,
            color: action === 'accept' ? 0x10b981 : 0xef4444,
            fields: [{ name: 'Amount', value: `${proposal.totalAmount} ${proposal.currency}`, inline: true }, ...(clientNotes ? [{ name: 'Client note', value: clientNotes }] : [])],
        });
        // If accepted, advance lead status to 'won'
        if (action === 'accept') {
            const lead = await prisma.lead.findUnique({ where: { id: proposal.leadId } });
            if (lead) {
                await prisma.lead.update({
                    where: { id: proposal.leadId },
                    data: { status: 'won' },
                });
            }
        }
        // Log event on lead timeline
        await prisma.leadEvent.create({
            data: {
                leadId: proposal.leadId,
                type: 'status',
                payload: {
                    action: action === 'accept' ? 'proposal_accepted' : 'proposal_rejected',
                    proposalTitle: proposal.title,
                    totalAmount: proposal.totalAmount,
                    currency: proposal.currency,
                    clientNotes,
                },
            },
        });
        return updated;
    }
    /**
     * Email the proposal (with public client-portal link) to the lead and mark it as sent.
     */
    async sendProposalEmail(proposalId, userId, toOverride) {
        const proposal = await prisma.proposal.findUnique({ where: { id: proposalId } });
        if (!proposal)
            throw new Error('Proposal not found');
        const lead = await prisma.lead.findUnique({ where: { id: proposal.leadId } });
        if (!lead)
            throw new Error('Lead not found');
        const to = (toOverride || (Array.isArray(lead.emails) ? lead.emails[0] : '') || '').trim();
        if (!to)
            throw new Error(`${lead.name} has no email address`);
        const link = `${env.CLIENT_ORIGIN.replace(/\/$/, '')}/p/${proposal.token}`;
        const { html, text } = buildProposalEmail({
            leadName: lead.name,
            title: proposal.title,
            currency: proposal.currency,
            items: proposal.items || [],
            total: proposal.totalAmount,
            notes: proposal.notes,
            link,
        });
        const result = await emailService.sendEmail({
            leadId: lead.id,
            userId,
            to,
            subject: `Proposal: ${proposal.title}`,
            bodyHtml: html,
            bodyText: text,
        });
        await prisma.proposal.update({
            where: { id: proposal.id },
            data: { status: proposal.status === 'draft' ? 'sent' : proposal.status },
        });
        return { to, link, delivered: !!result.delivered, notice: result.deliveryNotice };
    }
    /**
     * Create proposals automatically for random (or chosen) leads, optionally emailing each one.
     */
    async autoGenerateBatch(input) {
        const count = Math.min(Math.max(Math.floor(input.count) || 1, 1), 20);
        let leads;
        if (input.leadIds && input.leadIds.length > 0) {
            leads = await prisma.lead.findMany({ where: { id: { in: input.leadIds } } });
        }
        else {
            const alreadyProposed = await prisma.proposal.findMany({ select: { leadId: true } });
            const skip = Array.from(new Set(alreadyProposed.map((p) => p.leadId)));
            const pool = await prisma.lead.findMany({
                where: {
                    id: { notIn: skip },
                    status: { notIn: ['won', 'lost', 'dead'] },
                },
                take: 300,
                orderBy: { createdAt: 'desc' },
            });
            // when emailing, prefer leads that actually have an email
            const usable = input.autoSend ? pool.filter((l) => Array.isArray(l.emails) && l.emails.length > 0) : pool;
            leads = usable.sort(() => Math.random() - 0.5).slice(0, count);
        }
        const results = [];
        for (const lead of leads) {
            try {
                let draft = randomPackage(lead);
                if (input.useAI) {
                    try {
                        draft = await this.generateAIProposalDraft(lead.id);
                    }
                    catch { }
                }
                const proposal = await this.createProposal({
                    leadId: lead.id,
                    userId: input.userId,
                    title: draft.title,
                    items: draft.items,
                    notes: draft.notes,
                    validUntil: new Date(Date.now() + 14 * 86400000),
                });
                const row = { leadId: lead.id, leadName: lead.name, proposalId: proposal.id };
                if (input.autoSend) {
                    try {
                        const r = await this.sendProposalEmail(proposal.id, input.userId);
                        row.sent = r.delivered;
                        row.note = r.delivered ? `Emailed to ${r.to}` : r.notice || 'Saved (no mail provider configured)';
                    }
                    catch (err) {
                        row.sent = false;
                        row.note = err.message;
                    }
                }
                results.push(row);
            }
            catch (err) {
                results.push({ leadId: lead.id, leadName: lead.name, note: err.message });
            }
        }
        return {
            requested: count,
            created: results.filter((r) => r.proposalId).length,
            emailed: results.filter((r) => r.sent).length,
            results,
        };
    }
    /**
     * Generate Proposal Scope & Items with Gemini AI
     */
    async generateAIProposalDraft(leadId) {
        const lead = await prisma.lead.findUnique({ where: { id: leadId } });
        if (!lead)
            throw new Error('Lead not found');
        const prompt = `You are a B2B sales strategist. Create a tailored service proposal for this business:
Business Name: ${lead.name}
Category: ${lead.categoryName || 'Local Business'}
Location: ${lead.city}, ${lead.country}
Website: ${lead.website || 'None'}

Return ONLY a valid JSON object in this exact format:
{
  "title": "Comprehensive Growth & Digital Strategy Proposal for ${lead.name}",
  "notes": "A 2-3 paragraph executive summary outlining the value proposition, deliverables, and projected timeline.",
  "items": [
    { "item": "Core Service / Setup", "qty": 1, "rate": 500 },
    { "item": "Monthly Retainer / Optimization", "qty": 1, "rate": 750 },
    { "item": "Audit & Strategy Session", "qty": 1, "rate": 250 }
  ]
}`;
        // Try available active key from keyPool for gemini
        const keys = await keyPool.getAvailableKeys('gemini');
        const rawKey = keys[0]?.rawKey || process.env.GEMINI_API_KEY || '';
        if (!rawKey) {
            // Fallback proposal if no Gemini key available
            return randomPackage(lead);
        }
        try {
            const generatedText = await geminiProvider.generate(prompt, { apiKey: rawKey });
            const cleanJson = generatedText.replace(/```json|```/g, '').trim();
            const parsed = JSON.parse(cleanJson);
            return {
                title: parsed.title || `Growth Proposal for ${lead.name}`,
                notes: parsed.notes || 'Executive proposal summary.',
                items: Array.isArray(parsed.items) && parsed.items.length > 0
                    ? parsed.items
                    : [{ item: 'Strategic Growth Services', qty: 1, rate: 1000 }],
            };
        }
        catch (err) {
            logger.warn('proposals', `AI Proposal generation fallback: ${err.message}`);
            return randomPackage(lead);
        }
    }
}
export const proposalsService = new ProposalsService();
//# sourceMappingURL=service.js.map