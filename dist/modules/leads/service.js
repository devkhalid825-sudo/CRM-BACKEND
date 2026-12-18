import { notifyDiscord } from '../../services/discord.js';
import ExcelJS from 'exceljs';
import { prisma } from '../../db/prisma.js';
import { extractEmailsFromWebsite } from '../../services/scraper.js';
import { scanLeadWebsiteForMeta } from '../../services/metaDetector.js';
import { AppError } from '../../services/errors.js';
import { keyPool } from '../../services/keyPool.js';
import { geminiProvider } from '../../integrations/ai/gemini.js';
export class LeadsService {
    async getLeads(filters, userRole, userId) {
        const page = Math.max(filters.page || 1, 1);
        const limit = Math.min(filters.limit || 50, 200);
        const skip = (page - 1) * limit;
        const where = {
            archivedAt: null,
        };
        // Role-based scoping
        if (userRole === 'sales' && userId) {
            where.ownerId = userId;
        }
        else if (filters.ownerId) {
            where.ownerId = filters.ownerId;
        }
        if (filters.country)
            where.country = filters.country;
        if (filters.city)
            where.city = { equals: filters.city, mode: 'insensitive' };
        if (filters.categoryId)
            where.categoryId = filters.categoryId;
        // Status and outreach stage filter
        if (filters.status && filters.status !== 'all') {
            if (filters.status === 'uncontacted' || filters.status === 'new') {
                where.status = 'new';
            }
            else if (filters.status === 'contacted_whatsapp') {
                where.status = { in: ['contacted_whatsapp', 'contacted_both'] };
            }
            else if (filters.status === 'contacted_email') {
                where.status = { in: ['contacted_email', 'contacted_both'] };
            }
            else if (filters.status === 'contacted_all' || filters.status === 'applied') {
                where.status = { in: ['contacted', 'contacted_whatsapp', 'contacted_email', 'contacted_both', 'follow_up', 'meeting', 'proposal'] };
            }
            else if (filters.status === 'follow_up') {
                where.status = 'follow_up';
            }
            else {
                where.status = filters.status;
            }
        }
        if (filters.search) {
            where.OR = [
                { name: { contains: filters.search, mode: 'insensitive' } },
                { address: { contains: filters.search, mode: 'insensitive' } },
                { website: { contains: filters.search, mode: 'insensitive' } },
            ];
        }
        const isMeta = filters.metaIntegrated === 'true' || filters.metaIntegrated === true;
        const isAds = filters.runningAds === 'true' || filters.runningAds === true;
        const filterWhatsApp = filters.hasWhatsApp === 'true' || filters.hasWhatsApp === true;
        const filterEmail = filters.hasEmail === 'true' || filters.hasEmail === true;
        const filterBoth = filters.bothChannels === 'true' || filters.bothChannels === true;
        try {
            // Query with filters
            let items = await prisma.lead.findMany({
                where,
                orderBy: { createdAt: 'desc' },
            });
            // In-memory filter for flexible JSON tags & adsInfo
            if (isMeta || isAds || filters.tag || filterWhatsApp || filterEmail || filterBoth) {
                items = items.filter((lead) => {
                    const leadTags = Array.isArray(lead.tags) ? lead.tags : [];
                    const ads = lead.adsInfo || {};
                    if (isMeta) {
                        const hasMeta = leadTags.includes('Meta Integrated') ||
                            leadTags.includes('Meta Pixel Active') ||
                            ads.pixelDetected === true ||
                            lead.source === 'meta_integrated';
                        if (!hasMeta)
                            return false;
                    }
                    if (isAds) {
                        const hasAds = leadTags.includes('Meta Ads Active') ||
                            ads.running === true;
                        if (!hasAds)
                            return false;
                    }
                    if (filters.tag && !leadTags.includes(filters.tag)) {
                        return false;
                    }
                    const hasValidPhone = !!(lead.phoneNorm && lead.phoneNorm.length >= 8);
                    const hasValidEmail = Array.isArray(lead.emails) && lead.emails.length > 0;
                    if (filterWhatsApp && !hasValidPhone)
                        return false;
                    if (filterEmail && !hasValidEmail)
                        return false;
                    if (filterBoth && (!hasValidPhone || !hasValidEmail))
                        return false;
                    return true;
                });
            }
            const total = items.length;
            const paginatedItems = items.slice(skip, skip + limit);
            return {
                items: paginatedItems,
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit),
            };
        }
        catch {
            // Direct simple fallback
            const [items, total] = await Promise.all([
                prisma.lead.findMany({
                    where: { archivedAt: null },
                    skip,
                    take: limit,
                    orderBy: { createdAt: 'desc' },
                }),
                prisma.lead.count({ where: { archivedAt: null } }),
            ]);
            return {
                items,
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit),
            };
        }
    }
    async getLeadById(id) {
        return prisma.lead.findUnique({ where: { id } });
    }
    async updateLead(id, data) {
        const existing = await prisma.lead.findUnique({ where: { id } });
        if (!existing) {
            throw new AppError(`Lead with ID '${id}' not found`, 404);
        }
        const updated = await prisma.lead.update({
            where: { id },
            data,
        });
        if (data?.status && data.status !== existing.status && ['hot', 'meeting', 'proposal', 'won', 'lost'].includes(String(data.status))) {
            notifyDiscord({
                title: `Lead → ${String(data.status).toUpperCase()}`,
                description: existing.name,
                color: data.status === 'lost' ? 0xef4444 : 0x10b981,
                fields: [
                    { name: 'Was', value: existing.status, inline: true },
                    { name: 'City', value: [existing.city, existing.country].filter(Boolean).join(', ') || '-', inline: true },
                ],
            });
        }
        return updated;
    }
    /**
     * Automatically marks lead as contacted on WhatsApp or Email,
     * updates status, tags, and writes timeline audit event.
     */
    async markContacted(id, channel, actorId, note) {
        const lead = await prisma.lead.findUnique({ where: { id } });
        if (!lead)
            throw new AppError(`Lead with ID '${id}' not found`, 404);
        const currentTags = Array.isArray(lead.tags) ? lead.tags : [];
        const newTag = channel === 'whatsapp' ? 'WhatsApp Sent' : 'Email Sent';
        const updatedTags = Array.from(new Set([...currentTags, newTag]));
        let newStatus = lead.status;
        if (channel === 'whatsapp') {
            newStatus = lead.status === 'contacted_email' ? 'contacted_both' : 'contacted_whatsapp';
        }
        else if (channel === 'email') {
            newStatus = lead.status === 'contacted_whatsapp' ? 'contacted_both' : 'contacted_email';
        }
        const updated = await prisma.lead.update({
            where: { id },
            data: {
                status: newStatus,
                tags: updatedTags,
            },
        });
        // Record on timeline
        await prisma.leadEvent.create({
            data: {
                leadId: id,
                type: channel === 'whatsapp' ? 'whatsapp' : 'email_out',
                actorId: actorId || 'system',
                payload: {
                    channel,
                    action: 'outreach_contacted',
                    note: note || `Outreach initiated via ${channel === 'whatsapp' ? 'WhatsApp' : 'Email'}`,
                    timestamp: new Date().toISOString(),
                },
            },
        }).catch(() => { });
        return updated;
    }
    /**
     * Scrapes website of a single lead to discover verified contact emails AND direct WhatsApp numbers
     */
    async scrapeLeadContacts(id) {
        const lead = await prisma.lead.findUnique({ where: { id } });
        if (!lead)
            throw new AppError(`Lead with ID '${id}' not found`, 404);
        if (!lead.website)
            return { lead, emailsFound: 0, whatsAppFound: 0, emails: [], whatsApp: [] };
        const { extractContactsFromWebsite } = await import('../../services/scraper.js');
        const contacts = await extractContactsFromWebsite(lead.website);
        const existingEmails = Array.isArray(lead.emails) ? lead.emails : [];
        const mergedEmails = Array.from(new Set([...existingEmails, ...contacts.emails]));
        const existingPhones = Array.isArray(lead.phones) ? lead.phones : [];
        const mergedPhones = Array.from(new Set([...existingPhones, ...contacts.whatsAppNumbers]));
        const existingTags = Array.isArray(lead.tags) ? lead.tags : [];
        const updatedTags = new Set(existingTags);
        if (contacts.emails.length > 0) {
            updatedTags.add('Verified Email');
        }
        let updatedPhoneNorm = lead.phoneNorm;
        if (contacts.whatsAppNumbers.length > 0) {
            updatedTags.add('Verified WhatsApp');
            if (!updatedPhoneNorm || updatedPhoneNorm.length < 8) {
                updatedPhoneNorm = contacts.whatsAppNumbers[0];
            }
        }
        else if (contacts.hasWhatsApp) {
            updatedTags.add('WhatsApp Chat Widget');
        }
        const updated = await prisma.lead.update({
            where: { id },
            data: {
                emails: mergedEmails,
                phones: mergedPhones,
                phoneNorm: updatedPhoneNorm,
                tags: Array.from(updatedTags),
            },
        });
        return {
            lead: updated,
            emailsFound: contacts.emails.length,
            whatsAppFound: contacts.whatsAppNumbers.length,
            emails: contacts.emails,
            whatsApp: contacts.whatsAppNumbers,
        };
    }
    /**
     * Scrapes website of a single lead to discover contact emails
     */
    async scrapeLeadEmail(id) {
        const lead = await prisma.lead.findUnique({ where: { id } });
        if (!lead)
            throw new AppError(`Lead with ID '${id}' not found`, 404);
        if (!lead.website)
            return { lead, found: 0, emails: [] };
        const emails = await extractEmailsFromWebsite(lead.website);
        if (emails.length > 0) {
            const existingEmails = Array.isArray(lead.emails) ? lead.emails : [];
            const mergedEmails = Array.from(new Set([...existingEmails, ...emails]));
            const existingTags = Array.isArray(lead.tags) ? lead.tags : [];
            const updatedTags = Array.from(new Set([...existingTags, 'Has Email']));
            const updated = await prisma.lead.update({
                where: { id },
                data: {
                    emails: mergedEmails,
                    tags: updatedTags,
                },
            });
            return { lead: updated, found: emails.length, emails };
        }
        return { lead, found: 0, emails: [] };
    }
    /**
     * Scans lead website for Meta Pixel, Instagram, Facebook links, and active Ads status
     */
    async scanLeadMeta(id) {
        const lead = await prisma.lead.findUnique({ where: { id } });
        if (!lead)
            throw new AppError(`Lead with ID '${id}' not found`, 404);
        const metaResult = await scanLeadWebsiteForMeta(lead.website || '', lead.name);
        const existingTags = Array.isArray(lead.tags) ? lead.tags : [];
        const newTags = new Set(existingTags);
        if (metaResult.isMetaIntegrated) {
            newTags.add('Meta Integrated');
        }
        if (metaResult.hasMetaPixel) {
            newTags.add('Meta Pixel Active');
            newTags.delete('Missing Meta Pixel');
        }
        else if (lead.website && !metaResult.scanFailed) {
            newTags.add('Missing Meta Pixel');
        }
        else if (lead.website) {
            newTags.add('Pixel Unchecked'); // site unreachable / blocked: result unknown, don't claim "missing"
        }
        const updated = await prisma.lead.update({
            where: { id },
            data: {
                tags: Array.from(newTags),
                adsInfo: {
                    running: metaResult.runningGoogleAds, // Meta ads status needs Ad Library API; pixel != ads
                    platforms: metaResult.runningGoogleAds ? ['Google'] : [],
                    scanFailed: !!metaResult.scanFailed,
                    pixelMaybeViaGtm: !!metaResult.pixelMaybeViaGtm,
                    pixelDetected: metaResult.hasMetaPixel,
                    pixelIds: metaResult.pixelIds,
                    facebookUrl: metaResult.facebookUrl,
                    instagramUrl: metaResult.instagramUrl,
                    adLibraryUrl: metaResult.adLibraryUrl,
                    checkedAt: new Date().toISOString(),
                },
            },
        });
        return { lead: updated, metaResult };
    }
    /**
     * Batch scans leads for Meta Pixel & Ads Intelligence
     */
    async scanAllLeadsMeta(limit = 50) {
        const leads = await prisma.lead.findMany({
            where: {
                website: { not: null },
            },
            take: limit,
            orderBy: { createdAt: 'desc' },
        });
        let scannedCount = 0;
        let metaCount = 0;
        for (const lead of leads) {
            try {
                const res = await this.scanLeadMeta(lead.id);
                scannedCount++;
                if (res.metaResult.isMetaIntegrated)
                    metaCount++;
            }
            catch {
                // ignore individual errors
            }
        }
        return { scanned: scannedCount, metaIntegrated: metaCount };
    }
    /**
     * Batch enriches all leads that have a website but no email
     */
    async enrichAllLeadEmails(limit = 50) {
        const leads = await prisma.lead.findMany({
            where: {
                website: { not: null },
                emails: { equals: [] },
            },
            take: limit,
        });
        let enrichedCount = 0;
        for (const lead of leads) {
            if (lead.website) {
                try {
                    const res = await this.scrapeLeadEmail(lead.id);
                    if (res.found > 0)
                        enrichedCount++;
                }
                catch {
                    // ignore individual scraper errors
                }
            }
        }
        return { scanned: leads.length, enriched: enrichedCount };
    }
    /**
     * Deep batch extracts verified WhatsApp numbers and emails across leads with websites
     */
    async enrichAllLeadContacts(limit = 50) {
        const leads = await prisma.lead.findMany({
            where: {
                website: { not: null },
                archivedAt: null,
            },
            take: Math.min(limit, 100),
            orderBy: { updatedAt: 'desc' },
        });
        let totalEmailsFound = 0;
        let totalWhatsAppFound = 0;
        const enriched = [];
        const BATCH_SIZE = 5;
        for (let i = 0; i < leads.length; i += BATCH_SIZE) {
            const chunk = leads.slice(i, i + BATCH_SIZE);
            const results = await Promise.all(chunk.map((l) => this.scrapeLeadContacts(l.id).catch(() => null)));
            for (const res of results) {
                if (res && (res.emailsFound > 0 || res.whatsAppFound > 0)) {
                    totalEmailsFound += res.emailsFound;
                    totalWhatsAppFound += res.whatsAppFound;
                    enriched.push({
                        id: res.lead.id,
                        name: res.lead.name,
                        emails: res.emails,
                        whatsApp: res.whatsApp,
                    });
                }
            }
        }
        return {
            scanned: leads.length,
            totalEmailsFound,
            totalWhatsAppFound,
            enrichedCount: enriched.length,
            enriched,
        };
    }
    /**
     * Analyzes a company's profile to discover needs and pitches
     */
    async analyzeLeadNeeds(leadId) {
        const lead = await prisma.lead.findUnique({ where: { id: leadId } });
        if (!lead)
            throw new AppError('Lead not found', 404);
        const prompt = `You are a world-class B2B digital agency sales strategist. Analyze this prospective business client and identify what tech and digital services they need most:
- Custom Website Development (Next.js / WordPress / Web Apps)
- Mobile App Development (iOS, Android, Flutter)
- Custom CRM & Lead Automation Systems
- Shopify & E-Commerce Store Architecture
- AI Video Ads & Explainer Video Production
- Commercial Product Photography & AI Visuals
- SEO & Google Search Ranking
- Dedicated Remote Staff Augmentation

Business Name: ${lead.name}
Category/Industry: ${lead.categoryName || 'Business'}
Location: ${lead.city}, ${lead.country}
Website: ${lead.website || 'No website available'}
Rating: ${lead.rating || 'N/A'}
Current Tags: ${Array.isArray(lead.tags) ? lead.tags.join(', ') : 'None'}

Return ONLY a valid JSON object:
{
  "neededServices": ["Service 1", "Service 2", "Service 3", "Service 4"],
  "businessOpportunity": "1-2 sentences explaining growth opportunities.",
  "painPoints": ["Pain point 1", "Pain point 2"],
  "whatsappPitchScript": "Catchy 2-sentence WhatsApp outreach message.",
  "callPitchHook": "1-sentence cold call hook.",
  "remoteStaffPitch": "Remote developer offer saving 60% cost.",
  "estimatedDealValue": "$800 - $2,500/mo"
}`;
        // Meta Pixel & Ads quick check
        let hasMetaPixel = false;
        let pixelIds = [];
        if (lead.website) {
            try {
                const metaRes = await scanLeadWebsiteForMeta(lead.website, lead.name);
                hasMetaPixel = metaRes.hasMetaPixel;
                pixelIds = metaRes.pixelIds;
            }
            catch {
                // ignore
            }
        }
        const metaAudit = {
            hasWebsite: !!lead.website,
            hasMetaPixel,
            pixelIds,
            adLibraryUrl: `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=ALL&q=${encodeURIComponent(lead.name)}`,
            adStatus: !lead.website
                ? 'No Website (High-Priority Website/Funnel Pitch)'
                : !hasMetaPixel
                    ? 'Website Found, Missing Meta Pixel (Wasted Ad Spend)'
                    : 'Meta Pixel Installed (Retargeting-ready, UGC Creatives & ROAS Scaling pitch)',
            metaPitchScript: !lead.website
                ? `Hi ${lead.name}, noticed your brand advertising on Meta/Instagram! Since you don't have a dedicated landing page or store, you're losing over 50% of interested buyers. We can build a fast, high-converting mobile store with Meta Pixel in 48 hours to double your sales!`
                : !hasMetaPixel
                    ? `Hi ${lead.name}, I checked your website and noticed your Meta Tracking Pixel isn't active. This means Facebook cannot track purchases or retarget buyers, wasting your daily ad budget. We can fix your Pixel + Conversions API so your ROAS increases immediately.`
                    : `Hi ${lead.name}, saw your ads on Instagram! Static photo ads get very low click rates today. We create scroll-stopping UGC (User-Generated Content) video ads and high-converting hooks that 2x your ROAS. Would you like to see 2 quick video concepts for ${lead.name}?`,
            recommendedService: !lead.website
                ? 'Landing Page / E-Commerce Store Development ($500 - $1,200)'
                : !hasMetaPixel
                    ? 'Meta Pixel & Conversion API Setup + Funnel Optimization ($350 - $600)'
                    : 'High-Converting UGC Video Ads & Ad Creatives ($400 - $800/mo)',
        };
        const remoteStaffPitch = `Hi ${lead.name}, noticed your growing team in ${lead.city}! Instead of spending $5,000+/mo on local tech hires, we provide dedicated, pre-vetted remote software developers, video editors, and digital marketers starting at $1,200/mo. Can I send you 2 senior candidate profiles?`;
        const websitePitch = !lead.website
            ? `Hi ${lead.name}, came across your business in ${lead.city} with great reviews, but noticed you don't have an official website or online store yet. Over 65% of local customers search online before buying. We can build a fast, high-converting mobile website with direct WhatsApp ordering in 48 hours to capture these lost sales. Open to a quick 2-minute mockup preview?`
            : `Hi ${lead.name}, noticed your website in ${lead.city} is missing modern mobile funnels and fast WhatsApp checkout. We can revamp it with a clean modern design that loads in 1 second and doubles your visitor conversions. Can I send you a quick preview?`;
        const aiPhotographyPitch = `Hi ${lead.name}, noticed your brand in ${lead.city}! Traditional commercial photoshoots cost thousands in studio rentals, models, and lighting. With our specialized AI Commercial Photography engine, we produce studio-grade 4K product shoots, lifestyle catalog imagery, and luxury brand visuals at 80% lower cost. Would you like to see 3 sample AI product shoots tailored for ${lead.name}?`;
        const aiVideoAdsPitch = `Hi ${lead.name}, static image ads are seeing lower click rates on Instagram and Meta today. We create scroll-stopping AI video ads, viral 9:16 Reels, and UGC motion creatives specifically engineered to stop customer thumbs, lower Cost-Per-Click, and scale your brand's sales. Would you be open to seeing a 15-second video ad concept we drafted for ${lead.name}?`;
        let result = {
            neededServices: [
                lead.website ? 'Custom Web App / Next.js Redesign' : 'Modern Website Development (Next.js / WordPress)',
                'Commercial Product Photography & AI Visuals',
                'AI Video Ads, Viral Reels & UGC Creatives',
                'Meta Pixel & Conversion API Funnel Setup',
                'Shopify & E-Commerce Store Architecture',
                'Custom CRM & WhatsApp Lead Automation',
                'SEO & High-Intent Google Search Ranking',
            ],
            businessOpportunity: `${lead.name} in ${lead.city} has high scaling potential. They can significantly increase revenue by launching high-converting digital web funnels, AI product shoots, and viral video ad creatives.`,
            painPoints: [
                lead.website ? 'Website may lack high-converting funnels or mobile responsiveness' : 'Missing official web platform, losing customers to modern competitors',
                'High cost of traditional photography studios and videographers',
                'Missing or unoptimized Meta Pixel tracking wasting ad spend',
                'Need for scroll-stopping video ads and commercial visual content',
            ],
            websitePitch,
            aiPhotographyPitch,
            aiVideoAdsPitch,
            metaPixelPitch: metaAudit.metaPitchScript,
            whatsappPitchScript: !lead.website ? websitePitch : aiVideoAdsPitch,
            callPitchHook: !lead.website
                ? `Hi, I saw ${lead.name} in ${lead.city} and noticed you don't have a website yet to capture online customers. Do you have 30 seconds?`
                : `Hi, I noticed ${lead.name} on Instagram and saw a huge opportunity to double your ad engagement with AI video creatives. Do you have 30 seconds?`,
            remoteStaffPitch,
            estimatedDealValue: '$800 - $2,500/mo',
            metaAudit,
        };
        // Try Gemini AI if available
        try {
            const keys = await keyPool.getAvailableKeys('gemini');
            const rawKey = keys[0]?.rawKey || process.env.GEMINI_API_KEY || '';
            if (rawKey) {
                const generated = await geminiProvider.generate(prompt, { apiKey: rawKey });
                const clean = generated.replace(/```json|```/g, '').trim();
                const parsed = JSON.parse(clean);
                result = { ...result, ...parsed, metaAudit };
            }
        }
        catch {
            // fallback to rich heuristics
        }
        return result;
    }
    /**
     * Generates a fully-formatted Excel workbook (.xlsx) with Meta & Ads intel
     */
    async generateExcelWorkbook(filters, userRole, userId) {
        const { items } = await this.getLeads({ ...filters, limit: 5000 }, userRole, userId);
        const workbook = new ExcelJS.Workbook();
        workbook.creator = 'Global Lead CRM';
        workbook.created = new Date();
        const sheet = workbook.addWorksheet('Business Leads', {
            views: [{ state: 'frozen', ySplit: 1 }],
        });
        sheet.columns = [
            { header: 'Business Name', key: 'name', width: 28 },
            { header: 'Phone Number', key: 'phone', width: 18 },
            { header: 'Email Address', key: 'email', width: 25 },
            { header: 'Website', key: 'website', width: 25 },
            { header: 'Meta Integrated', key: 'metaIntegrated', width: 18 },
            { header: 'Active Meta Ads', key: 'runningAds', width: 18 },
            { header: 'Meta Ad Library', key: 'adLibraryUrl', width: 35 },
            { header: 'Address', key: 'address', width: 30 },
            { header: 'City', key: 'city', width: 15 },
            { header: 'Country', key: 'country', width: 12 },
            { header: 'Rating', key: 'rating', width: 10 },
            { header: 'Status', key: 'status', width: 14 },
            { header: 'Tags', key: 'tags', width: 22 },
            { header: 'Lead Source', key: 'source', width: 16 },
            { header: 'Added Date', key: 'createdAt', width: 18 },
        ];
        // Format Header Row
        sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
        sheet.getRow(1).fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FF16A34A' }, // Emerald green
        };
        for (const lead of items) {
            const phones = Array.isArray(lead.phones) ? lead.phones.join(', ') : lead.phoneNorm || '';
            const emails = Array.isArray(lead.emails) ? lead.emails.join(', ') : '';
            const tags = Array.isArray(lead.tags) ? lead.tags.join(', ') : '';
            const ads = lead.adsInfo || {};
            const isMetaIntegrated = tags.includes('Meta Integrated') || ads.pixelDetected ? 'YES' : 'NO';
            const isRunningAds = tags.includes('Meta Ads Active') || ads.running ? 'YES' : 'NO';
            const adLibraryUrl = ads.adLibraryUrl ||
                `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=ALL&q=${encodeURIComponent(lead.name)}`;
            sheet.addRow({
                name: lead.name,
                phone: phones,
                email: emails,
                website: lead.website || '',
                metaIntegrated: isMetaIntegrated,
                runningAds: isRunningAds,
                adLibraryUrl,
                address: lead.address || '',
                city: lead.city,
                country: lead.country,
                rating: lead.rating || 'N/A',
                status: lead.status.toUpperCase(),
                tags,
                source: lead.source,
                createdAt: new Date(lead.createdAt).toLocaleDateString(),
            });
        }
        return await workbook.xlsx.writeBuffer();
    }
}
export const leadsService = new LeadsService();
//# sourceMappingURL=service.js.map