export interface ScheduleMeetingInput {
    leadId: string;
    userId: string;
    title: string;
    startTime: Date;
    endTime?: Date;
    meetLink?: string;
    notes?: string;
}
/** Random unguessable room code for the CRM's own call rooms (served at /room/<code>). */
export declare function generateRoomCode(): string;
export interface InviteResult {
    to: string;
    delivered: boolean;
    notice?: string;
}
export declare class MeetingsService {
    /**
     * Email the room link + time to the participant (the receiver).
     * Never throws: scheduling must succeed even if mail is not configured.
     */
    sendInvite(meeting: {
        id: string;
        title: string;
        startTime: Date;
        meetLink: string | null;
        leadId: string;
    }, to: string, userId: string, recipientName?: string): Promise<InviteResult>;
    /** Resend the invite for an existing meeting (to a given address, or the lead's first email). */
    resendInvite(id: string, userId: string, email?: string): Promise<InviteResult>;
    /**
     * Schedule a meeting with a lead with a CRM-hosted video room link
     */
    scheduleMeeting(input: ScheduleMeetingInput & {
        inviteEmail?: string;
        guestName?: string;
    }): Promise<{
        invite: InviteResult | null;
        status: string;
        createdAt: Date;
        updatedAt: Date;
        id: string;
        userId: string;
        leadId: string;
        notes: string | null;
        title: string;
        startTime: Date;
        endTime: Date | null;
        meetLink: string | null;
        aiSummary: string | null;
    }>;
    /**
     * List scheduled meetings enriched with lead details
     */
    listMeetings(query: {
        leadId?: string;
        userId?: string;
    }): Promise<{
        status: string;
        createdAt: Date;
        updatedAt: Date;
        id: string;
        userId: string;
        leadId: string;
        notes: string | null;
        title: string;
        startTime: Date;
        endTime: Date | null;
        meetLink: string | null;
        aiSummary: string | null;
    }[]>;
    /**
     * Update meeting status or notes
     */
    updateMeeting(id: string, data: {
        status?: string;
        notes?: string;
        aiSummary?: string;
    }): Promise<{
        status: string;
        createdAt: Date;
        updatedAt: Date;
        id: string;
        userId: string;
        leadId: string;
        notes: string | null;
        title: string;
        startTime: Date;
        endTime: Date | null;
        meetLink: string | null;
        aiSummary: string | null;
    }>;
    /**
     * Delete / cancel a scheduled meeting
     */
    deleteMeeting(id: string): Promise<{
        success: boolean;
    }>;
}
export declare const meetingsService: MeetingsService;
//# sourceMappingURL=service.d.ts.map