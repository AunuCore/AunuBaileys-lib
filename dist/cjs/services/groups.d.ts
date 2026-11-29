import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/node.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export interface GroupParticipant {
    id: string;
    admin?: string;
    phoneNumber?: string;
    lid?: string;
}
export interface GroupMetadata {
    id: string;
    subject: string;
    owner?: string;
    creation?: number;
    size?: number;
    participants: GroupParticipant[];
    announce: boolean;
    restrict: boolean;
    ephemeralDuration?: number;
    description?: string;
    descriptionId?: string;
    joinApprovalMode: boolean;
    memberAddMode: 'admin' | 'all_member';
    isCommunity: boolean;
    linkedParent?: string;
}
export interface ParticipantOutcome {
    jid: string;
    status: string;
}
export type ParticipantAction = 'add' | 'remove' | 'promote' | 'demote';
/** Parse one <group> node into metadata; throws a structured error when malformed. */
export declare const parseGroupNode: (group: BinaryNode | undefined) => GroupMetadata;
export declare class GroupsService implements DomainService {
    private readonly port;
    private readonly bus?;
    readonly name = "groups";
    private readonly iq;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap> | undefined);
    start(): void;
    dispose(): void;
    private groupQuery;
    getGroupMetadata(jid: string): Promise<GroupMetadata>;
    createGroup(subject: string, participants: string[]): Promise<GroupMetadata>;
    leaveGroup(jid: string): Promise<void>;
    updateSubject(jid: string, subject: string): Promise<void>;
    updateDescription(jid: string, description?: string): Promise<void>;
    participantsUpdate(jid: string, participants: string[], action: ParticipantAction): Promise<ParticipantOutcome[]>;
    inviteCode(jid: string): Promise<string>;
    revokeInviteCode(jid: string): Promise<string>;
    acceptInvite(code: string): Promise<string>;
    acceptInviteWithStatus(code: string): Promise<{
        status: 'joined' | 'pending';
        jid?: string;
    }>;
    getInviteInfo(code: string): Promise<GroupMetadata>;
    settingUpdate(jid: string, setting: {
        announce?: boolean;
        restrict?: boolean;
    }): Promise<void>;
    toggleEphemeral(jid: string, durationSeconds: number): Promise<void>;
    joinApprovalMode(jid: string, on: boolean): Promise<void>;
    memberAddMode(jid: string, mode: 'admin' | 'all_member'): Promise<void>;
    fetchAllParticipating(): Promise<Record<string, GroupMetadata>>;
}
//# sourceMappingURL=groups.d.ts.map