import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/node.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
/**
 * Bot-product values recorded for the participant `bot_product`
 * attribute (D-1722-A): the closed set the wire schema names. A
 * participant attribute outside this set is not a recorded value and
 * is not surfaced — the parser never fabricates a product identity.
 */
export declare const GROUP_BOT_PRODUCTS: readonly ["1p_Caravan", "1p_CoExV2", "1p_GroupMuse", "1p_MAIBAHubChat", "1p_MetaAI", "1p_MetaAIThread", "1p_Muse", "1p_TEE", "1p_WAForWork", "1p_WAIAS", "3p_Agent"];
export type GroupBotProduct = (typeof GROUP_BOT_PRODUCTS)[number];
export interface GroupParticipant {
    id: string;
    admin?: string;
    phoneNumber?: string;
    lid?: string;
    /** Recorded bot product of a bot participant (D-1722-A), when the stanza names one. */
    botProduct?: GroupBotProduct;
}
/** One recorded group encryption key (D-1722-A): numeric id/update stamps plus the raw key bytes. */
export interface GroupEncryptionKeyMaterial {
    keyId: number;
    keyUpdateTime: number;
    key: Uint8Array;
}
/**
 * The `<encryption_keys>` child of a group node (D-1722-A), which
 * replaces the removed `light_e2ee` node in the recorded schema: a
 * group encryption key, plus a membership form key when present.
 */
export interface GroupEncryptionKeys {
    groupEncryptionKey: GroupEncryptionKeyMaterial;
    membershipFormKey?: GroupEncryptionKeyMaterial;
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
    /** Recorded group encryption keys (D-1722-A), when the group node carries them. */
    encryptionKeys?: GroupEncryptionKeys;
}
export interface ParticipantOutcome {
    jid: string;
    status: string;
}
export type ParticipantAction = 'add' | 'remove' | 'promote' | 'demote';
/** Parse one <group> node into metadata; throws a structured error when malformed. */
export declare const parseGroupNode: (group: BinaryNode | undefined) => GroupMetadata;
export interface GroupsServiceOptions {
    /**
     * D-1703-C: bound of the built-in group-metadata cache (LRU).
     * Concurrent fetches for one group coalesce onto a single query;
     * the service's own mutating methods invalidate the entry, and
     * hosts can invalidate explicitly via invalidateGroupMetadata.
     * Default 256; 0 disables the cache.
     */
    metadataCacheSize?: number;
}
export declare class GroupsService implements DomainService {
    private readonly port;
    private readonly bus?;
    readonly name = "groups";
    private readonly iq;
    private readonly metadataCache;
    private readonly metadataInFlight;
    /** HB-795: identity of the newest fetch per key; only that fetch may write the cache. */
    private readonly metadataFetchTicket;
    /**
     * HB-795 add. 2 / HB-912: per-key write sequence of the metadata
     * cache. Every cache write, merge, or invalidation moves the
     * sequence for its key, so a bulk result sent before the newer
     * write can tell it is stale and must not overwrite the fresher
     * entry (see fetchAllParticipating). The map is bounded by the
     * cache itself — evicting an entry drops its sequence too.
     */
    private readonly metadataCacheSeq;
    /** HB-912: unsubscribe handle for the groups.update merge listener. */
    private readonly unsubscribeGroupsUpdate;
    /** HB-912 add. 1: unsubscribe handle for the group-participants.update invalidation listener. */
    private readonly unsubscribeGroupParticipantsUpdate;
    private readonly metadataCacheSize;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap> | undefined, options?: GroupsServiceOptions);
    start(): void;
    dispose(): void;
    /** D-1703-C: drop one cached metadata entry, or the whole cache when no jid is given. */
    invalidateGroupMetadata(jid?: string): void;
    private cacheMetadata;
    /**
     * HB-912: merge one partial groups.update into the cached entry.
     * Only scalar fields the notifications and the service's own
     * mutators actually change are merged, and only into an entry
     * that is already cached — an uncached group refetches fresh on
     * its next read. A full record (fetchAllParticipating) carries a
     * participants array; it is owned by the cache-write path and its
     * HB-795 add. 2 write sequence, so it never merges here — merging
     * one would re-introduce the stale-bulk overwrite. Fields that
     * are not part of GroupMetadata (pictureId, inviteCode) are
     * ignored. The merge moves the key's write sequence whether or
     * not a value visibly changed: the notification is a post-send
     * server event, so any bulk result sent before it is older than
     * the merged state.
     */
    private mergeGroupUpdate;
    private groupQuery;
    getGroupMetadata(jid: string, options?: {
        fresh?: boolean;
    }): Promise<GroupMetadata>;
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
        memberAddMode?: 'admin' | 'all_member';
    }): Promise<void>;
    toggleEphemeral(jid: string, durationSeconds: number): Promise<void>;
    joinApprovalMode(jid: string, on: boolean): Promise<void>;
    memberAddMode(jid: string, mode: 'admin' | 'all_member'): Promise<void>;
    fetchAllParticipating(): Promise<Record<string, GroupMetadata>>;
}
//# sourceMappingURL=groups.d.ts.map