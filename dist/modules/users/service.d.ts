import { CreateUserInput, UpdateUserInput, UserDTO } from '../../shared/index.js';
export declare class UsersService {
    private isMongo;
    listUsers(): Promise<UserDTO[]>;
    createUser(data: CreateUserInput): Promise<UserDTO>;
    updateUser(userId: string, data: UpdateUserInput): Promise<UserDTO>;
    deleteUser(userId: string): Promise<void>;
    /** A user counts as online if we heard a heartbeat within this window (heartbeat is every ~30s). */
    static readonly ONLINE_WINDOW_MS = 100000;
    /** A gap longer than this between heartbeats closes the session and starts a new one. */
    static readonly SESSION_GAP_MS = 150000;
    /**
     * Record periodic heartbeat: extends the open session or starts a new one after a gap.
     */
    recordHeartbeat(userId: string, seconds: number, path?: string, userAgent?: string): Promise<void>;
    /** Seconds of [start,end] that fall inside [from,to). */
    private static overlap;
    /**
     * Per-day online time for the last N days plus the most recent sessions of one user.
     */
    getPresenceHistory(userId: string, days?: number): Promise<{
        daily: {
            date: string;
            seconds: number;
            sessions: number;
            firstSeen: string | null;
            lastSeen: string | null;
        }[];
        sessions: {
            id: string;
            startedAt: Date;
            endedAt: Date;
            live: boolean;
            seconds: number;
            path: string | null;
        }[];
    }>;
    /**
     * Record lead click/view event by a sales rep or manager
     */
    recordLeadView(userId: string, leadId: string, leadName?: string): Promise<void>;
    /**
     * Get team performance, screen times, and live activity metrics
     */
    getTeamPerformance(): Promise<{
        summary: {
            totalStaff: number;
            salesReps: number;
            managers: number;
            admins: number;
            activeNow: number;
            offlineNow: number;
            totalScreenTimeHours: number;
        };
        members: {
            id: string;
            name: string;
            email: string;
            role: string;
            active: boolean;
            isOnline: boolean;
            lastActive: string | Date | null;
            lastSeenAt: string | null;
            lastLoginAt: Date | null;
            onlineSince: string | null;
            onlineForSeconds: number;
            offlineForSeconds: number | null;
            todaySeconds: number;
            weekSeconds: number;
            sessionsToday: number;
            firstSeenToday: string | null;
            currentPath: string | null;
            screenTimeSeconds: number;
            screenTimeFormatted: string;
            leadsClicked: number;
            whatsappSent: number;
            emailsSent: number;
            callsMade: number;
            tasksCompleted: number;
            recentActivities: {
                id: string;
                action: string;
                description: string;
                time: Date;
            }[];
        }[];
    }>;
    /**
     * Get detailed activity log for a specific user
     */
    getUserActivities(targetUserId: string): Promise<{
        id: string;
        action: string;
        title: string;
        entity: string;
        entityId: string | null;
        meta: any;
        createdAt: Date;
    }[]>;
}
export declare const usersService: UsersService;
//# sourceMappingURL=service.d.ts.map