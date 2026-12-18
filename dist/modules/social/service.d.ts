/**
 * Social Leads: pulls public posts from Reddit / Twitter(X) where people say they need a
 * service, scores buying-intent with AI and lets the team turn them into CRM leads.
 * Nothing is ever auto-posted: replies/DMs are done by a human (avoids spam bans).
 */
export type Platform = 'reddit' | 'twitter';
export declare class SocialService {
    listWatches(): Promise<{
        active: boolean;
        createdAt: Date;
        id: string;
        query: string;
        lastError: string | null;
        platform: string;
        community: string | null;
        lastRunAt: Date | null;
    }[]>;
    addWatch(input: {
        platform: string;
        query: string;
        community?: string;
    }): Promise<{
        active: boolean;
        createdAt: Date;
        id: string;
        query: string;
        lastError: string | null;
        platform: string;
        community: string | null;
        lastRunAt: Date | null;
    }>;
    updateWatch(id: string, data: {
        active?: boolean;
    }): Promise<{
        active: boolean;
        createdAt: Date;
        id: string;
        query: string;
        lastError: string | null;
        platform: string;
        community: string | null;
        lastRunAt: Date | null;
    }>;
    deleteWatch(id: string): Promise<{
        success: boolean;
    }>;
    /** Run every active watch (or a single one) and store new posts. */
    scan(watchId?: string): Promise<{
        skipped: boolean;
        newPosts: number;
        errors: string[];
    }>;
    list(query: {
        platform?: string;
        status?: string;
        minScore?: number;
    }): Promise<{
        items: {
            status: string;
            createdAt: Date;
            id: string;
            query: string | null;
            score: number | null;
            leadId: string | null;
            body: string;
            title: string | null;
            platform: string;
            community: string | null;
            externalId: string;
            author: string;
            url: string;
            postedAt: Date;
            scoreReason: string | null;
        }[];
        counts: {
            [k: string]: number;
        };
    }>;
    setStatus(id: string, status: string): Promise<{
        status: string;
        createdAt: Date;
        id: string;
        query: string | null;
        score: number | null;
        leadId: string | null;
        body: string;
        title: string | null;
        platform: string;
        community: string | null;
        externalId: string;
        author: string;
        url: string;
        postedAt: Date;
        scoreReason: string | null;
    }>;
    /** Turn a social post into a normal CRM lead (so it enters the usual pipeline). */
    convertToLead(id: string, userId: string): Promise<{
        leadId: string;
        existing: boolean;
    }>;
    /** AI-drafted, helpful first reply. The human reviews and posts it manually. */
    draftReply(id: string, offer?: string): Promise<{
        draft: string;
    }>;
}
export declare const socialService: SocialService;
/** Background auto-scan (called from server.ts). */
export declare function startSocialScheduler(intervalMs?: number): void;
//# sourceMappingURL=service.d.ts.map