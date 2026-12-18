export declare function isValidWebhook(url: string): boolean;
export declare function getDiscordWebhook(): Promise<string | null>;
export declare function setDiscordWebhook(url: string | null, userId?: string): Promise<void>;
export type DiscordEvent = {
    title: string;
    description?: string;
    color?: number;
    fields?: Array<{
        name: string;
        value: string;
        inline?: boolean;
    }>;
};
export declare function postToWebhook(url: string, ev: DiscordEvent): Promise<{
    ok: boolean;
    error?: string;
}>;
/** Fire-and-forget alert. Never throws and never blocks the caller. */
export declare function notifyDiscord(ev: DiscordEvent): void;
//# sourceMappingURL=discord.d.ts.map