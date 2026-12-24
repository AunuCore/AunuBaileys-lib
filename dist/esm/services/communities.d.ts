import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/node.js';
import type { ServiceEventMap } from './events-config.js';
import { type GroupMetadata, type GroupParticipant, type ParticipantAction, type ParticipantOutcome } from './groups.js';
import type { DomainService } from './host.js';
export interface CommunityMetadata {
    id: string;
    subject: string;
    owner?: string;
    creation?: number;
    size: number;
    participants: GroupParticipant[];
    announce: boolean;
    restrict: boolean;
    joinApprovalMode: boolean;
    isCommunity: boolean;
    linkedParent?: string;
    description?: string;
    descriptionId?: string;
    ephemeralDuration?: number;
    /**
     * Omitted when the community node carries a member_add_mode text
     * that is not one of the two recorded values — surfacing the
     * restrictive default for a text the server never recorded would
     * fabricate the setting. An ABSENT child keeps the restrictive
     * 'admin' default (mirrors the group parser).
     */
    memberAddMode?: 'admin' | 'all_member';
    addressingMode?: string;
    /** HB-1078: subject attribution (`s_o` family + `s_t`), when stated in domain. */
    subjectAuthor?: string;
    subjectAuthorPn?: string;
    subjectAuthorUsername?: string;
    subjectSetAt?: number;
    /** HB-1078: the winning description's attribution (its `participant` family + `t`), paired with its body. */
    descriptionAuthor?: string;
    descriptionAuthorPn?: string;
    descriptionAuthorUsername?: string;
    descriptionSetAt?: number;
    /** HB-1078: the owner's PN / username forms (`creator_pn` / `creator_username`), when stated. */
    ownerPn?: string;
    ownerUsername?: string;
}
/** One linked sub-group entry of a community (the <sub_groups> listing shape). */
export interface CommunityLinkedGroup {
    id: string;
    subject: string;
    creation?: number;
    owner?: string;
    size?: number;
}
export interface CommunityLinkedGroupsResult {
    communityJid: string;
    isCommunity: boolean;
    linkedGroups: CommunityLinkedGroup[];
}
/** Message-key-like handle of the invite message being accepted (only `chat` rides the stanza). */
export interface CommunityInviteKeyInput {
    chat: string;
    id?: string;
    fromMe?: boolean;
    participant?: string;
}
export interface CommunityInviteMessageInput {
    groupJid: string;
    inviteCode: string;
    inviteExpiration?: number;
}
export type CommunityRequestAction = 'approve' | 'reject';
export type CommunitySetting = 'announcement' | 'not_announcement' | 'locked' | 'unlocked';
export type CommunityMemberAddMode = 'admin_add' | 'all_member_add';
export type CommunityJoinApprovalState = 'on' | 'off';
/** Parse one <community> node into metadata; throws a structured error when malformed. */
export declare const parseCommunityNode: (community: BinaryNode | undefined, participantBudget?: number, pinnedId?: string, examinedBudget?: {
    remaining: number;
}) => CommunityMetadata;
export declare class CommunitiesService implements DomainService {
    private readonly port;
    private readonly bus?;
    readonly name = "communities";
    private readonly iq;
    /**
     * HB-1004 addendum 204: the bus emit slot, snapshotted
     * and bound at construction. Every emit site read
     * `this.bus?.emit` live, so an emit getter turning
     * hostile after construction threw raw AFTER the write
     * had landed — and in mutate()'s catch path the emit
     * throw replaced the original failure.
     */
    private readonly busEmit;
    /** HB-631 addendum 4: the disposed latch — dispose() was a no-op, so every community query and emit still departed from a disposed service. */
    private disposedFlag;
    private lifecycleEpoch;
    /**
     * HB-795 addendum 60: community ids this service has
     * seen (participating bulk answers, metadata reads),
     * insertion-ordered and capped. A complete bulk
     * answer that does not name a seen id proves the
     * membership ended, so the group cache entry for it
     * is invalidated instead of serving pre-leave
     * metadata forever (the group bulk pass's addendum
     * 54, mirrored).
     */
    private readonly seenCommunityIds;
    /**
     * HB-795 addendum 92: the per-id write sequence the
     * bulk guard consults (the group bulk pass's add. 2/33
     * discipline, mirrored). Mutators and single reads
     * move it; a bulk query snapshots it at send, and a
     * record whose sequence moved since is older than
     * the write that moved it. Pruned sequences record
     * a prune mark so a snapshot spanning the prune
     * stales that key alone; only a prune-mark overflow
     * moves the sequence epoch (the group addendum 47
     * shape). The fresh copies are the latest full
     * records this service itself published — a stale
     * bulk record is replaced by its fresh copy in the
     * return, or by absence when none is held.
     */
    private readonly communityWriteSeq;
    private readonly communityWritePrunedSeq;
    private readonly communityFreshRecords;
    private communityWriteSeqCounter;
    private communityWritePruneCounter;
    private communityWriteSeqEpoch;
    /** HB-1035 addendum 36: unsubscribe handle for the core participating-sync subscription. */
    private unsubscribeParticipatingSync;
    /** HB-1035 addendum 36: generation of the participating-sync subscription — a handler stranded by a dead unsubscribe handle stays inert past it. */
    private participatingSyncGeneration;
    /** Participating handle whose async release ack has not settled yet (fix2117). */
    private pendingParticipatingRelease;
    private assertLive;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap> | undefined);
    /**
     * HB-1035 addendum 36: ingest participating results
     * the core fetched while answering communities
     * dirty marks, so the `groups` clean vouches for a
     * sync this surface actually received (the
     * communityFetchAllParticipating tail). Installed
     * from the constructor AND start(), released by
     * dispose() — the GroupsService discipline. A port
     * without the optional subscription simply never
     * delivers a core result, as before.
     */
    /**
     * fix2117 (HB-676 addendum 249): release the participating
     * handle, clearing it only on a released verdict — dispose
     * used to empty the handle and settle the unsubscribe
     * without judging its ack, so even a false/null (or, after
     * fix2113, a definitive-record) refusal dropped the handle
     * and a restart registered a second handler over the
     * leaked one, one leaked registration per dispose/start
     * cycle. The groups participating-sync discipline: a
     * refused or still-pending ack retains the handle, and
     * start retries the release before subscribing fresh. A
     * throwing or dead handle keeps the legacy released
     * verdict; the generation guard silences its handler.
     */
    private releaseParticipatingSync;
    private subscribeParticipatingSync;
    /** HB-795 addendum 60: remember one seen community id under the seen cap, oldest first out. */
    private noteSeenCommunity;
    /** HB-795 addendum 92: move one id's write sequence — a write landed for it after any bulk snapshot taken before this move. */
    private bumpCommunityWriteSeq;
    /** HB-795 addendum 92: keep the fresh full copy a stale bulk record is replaced by, under the seen cap. */
    private storeFreshCommunityRecord;
    /**
     * HB-1004 addendum 204: forward one event through the
     * bound snapshot, isolated — a host emit that throws
     * synchronously (or returns a rejecting thenable)
     * loses this event only; it must never fail a call
     * whose write already landed, nor replace the
     * original error on a failure path.
     */
    private emitEvent;
    start(): void;
    dispose(): void;
    private communityQuery;
    /**
     * HB-849 add. 4: queries addressed to the group server itself
     * (create / leave / invite / participating) bypass
     * normalizeId, which now refuses the bare server address as a
     * caller-supplied community id.
     */
    private communityServerQuery;
    /**
     * HB-865 add. 3: a community is the same @g.us id the group
     * service caches metadata for, but community mutators used to
     * succeed silently — no emit, no invalidation — so the cached
     * subject/roster stayed stale forever after an own write.
     * Announce the change on the same bus events the group
     * mutators use: a partial groups.update merges the changed
     * scalar fields into the cached entry, and a
     * group-participants.update drops the entry so the next read
     * refetches the roster.
     */
    private emitCommunityUpdate;
    /**
     * HB-865 add. 4: a community is the same @g.us id the group
     * service caches metadata for (no TTL), but a community
     * mutator whose response was lost after the server applied
     * the write threw with no event at all, so the pre-write
     * cache was served forever — the group mutators already
     * invalidate on failure (HB-865 add. 1). The invalidation
     * rides group-participants.update, the event whose listener
     * drops the cached entry; a bare groups.update would merge
     * nothing and leave the entry standing. `id` must already be
     * normalized so the catch path itself cannot throw and mask
     * the original failure.
     */
    private emitCacheInvalidation;
    private mutate;
    communityMetadata(jid: string): Promise<CommunityMetadata>;
    communityCreate(subject: string, body?: string): Promise<GroupMetadata>;
    communityCreateGroup(subject: string, participants: string[], parentCommunityJid: string): Promise<GroupMetadata>;
    communityLinkGroup(groupJid: string, communityJid: string): Promise<void>;
    communityUnlinkGroup(groupJid: string, communityJid: string): Promise<void>;
    /**
     * The group-metadata read the linked-groups flow needs first:
     * the caller's jid may be a sub-group, and only its full group
     * node names the linked parent community.
     */
    private fetchGroupMetadata;
    communityFetchLinkedGroups(jid: string): Promise<CommunityLinkedGroupsResult>;
    communityLeave(id: string): Promise<void>;
    communityUpdateSubject(jid: string, subject: string): Promise<void>;
    communityRequestParticipantsList(jid: string): Promise<Record<string, string>[]>;
    communityRequestParticipantsUpdate(jid: string, participants: string[], action: CommunityRequestAction): Promise<ParticipantOutcome[]>;
    communityParticipantsUpdate(jid: string, participants: string[], action: ParticipantAction): Promise<ParticipantOutcome[]>;
    communityUpdateDescription(jid: string, description?: string): Promise<string>;
    communityInviteCode(jid: string): Promise<string>;
    communityRevokeInvite(jid: string): Promise<string>;
    communityAcceptInvite(code: string): Promise<string>;
    communityRevokeInviteV4(communityJid: string, invitedJid: string): Promise<true>;
    communityAcceptInviteV4(key: CommunityInviteKeyInput, inviteMessage: CommunityInviteMessageInput): Promise<string>;
    communityGetInviteInfo(code: string): Promise<CommunityMetadata>;
    communityToggleEphemeral(jid: string, expiration: number): Promise<void>;
    communitySettingUpdate(jid: string, setting: CommunitySetting): Promise<void>;
    communityMemberAddMode(jid: string, mode: CommunityMemberAddMode): Promise<void>;
    communityJoinApprovalMode(jid: string, mode: CommunityJoinApprovalState): Promise<void>;
    communityFetchAllParticipating(): Promise<Record<string, CommunityMetadata>>;
    /**
     * HB-1035 addendum 36: apply one participating
     * communities result — the shared tail of the
     * explicit fetch above and of a core result the
     * communities dirty-mark answer fetched (subscribed
     * through SessionPort.onParticipatingSync).
     */
    private applyCommunityParticipatingResult;
}
//# sourceMappingURL=communities.d.ts.map