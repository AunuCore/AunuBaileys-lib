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
/**
 * HB-974 addendum 17: the per-participant outcome status.
 * An ABSENT error attribute is the recorded success ('200');
 * a PRESENT one must be a short digit status. attrOf maps
 * '' to undefined, so an entry carrying error="" used to
 * read as absent and fabricate a '200' the server never
 * stated — applied, and emitted as a roster change. Any
 * other present value (' 403 ', 'bogus!', a 5000-char
 * string) rode into the outcome verbatim. A present but
 * malformed error earns no outcome at all (undefined),
 * like an entry naming no participant.
 */
export declare const participantOutcomeStatus: (entry: BinaryNode) => string | undefined;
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
    /**
     * HB-914: omitted when the group node carries a member_add_mode
     * text that is not one of the two recorded values — surfacing
     * the restrictive default for a text the server never recorded
     * would fabricate the setting. An ABSENT child keeps the
     * restrictive 'admin' default.
     */
    memberAddMode?: 'admin' | 'all_member';
    isCommunity: boolean;
    linkedParent?: string;
    /** Recorded group encryption keys (D-1722-A), when the group node carries them. */
    encryptionKeys?: GroupEncryptionKeys;
    /**
     * HB-1078: who last set the subject (the `s_o` /
     * `s_o_pn` / `s_o_username` attributes) and when
     * (`s_t`, epoch seconds), when the group node states
     * them in their recorded domains.
     */
    subjectAuthor?: string;
    subjectAuthorPn?: string;
    subjectAuthorUsername?: string;
    subjectSetAt?: number;
    /**
     * HB-1078: who set the winning description (its
     * `participant` / `participant_pn` /
     * `participant_username` attributes) and when (its
     * `t`, epoch seconds). The attribution pairs with
     * the description body it rode on, like the id.
     */
    descriptionAuthor?: string;
    descriptionAuthorPn?: string;
    descriptionAuthorUsername?: string;
    descriptionSetAt?: number;
    /** HB-1078: the owner's PN / username forms (`creator_pn` / `creator_username`), when stated. */
    ownerPn?: string;
    ownerUsername?: string;
    /**
     * HB-897 addendum 21 (fix1754): present (true) only when
     * the roster read was truncated by the examined budget
     * or the storage cap, so `participants` is a partial
     * roster — a junk prefix ahead of the participants used
     * to answer participants=[] size=0 indistinguishable
     * from a genuinely empty group. Absent means the roster
     * is the whole stated roster.
     */
    rosterTruncated?: boolean;
}
export interface ParticipantOutcome {
    jid: string;
    status: string;
}
export type ParticipantAction = 'add' | 'remove' | 'promote' | 'demote';
/** HB-1081: the two recorded membership-request verdicts. */
export type GroupRequestAction = 'approve' | 'reject';
/** Message-key-like handle of the invite message being accepted (only `chat` rides the stanza). */
export interface GroupInviteKeyInput {
    chat: string;
    id?: string;
    fromMe?: boolean;
    participant?: string;
}
export interface GroupInviteMessageInput {
    groupJid: string;
    inviteCode: string;
    inviteExpiration?: number;
}
/** Cap on membership-approval requests read from one response. */
export declare const MAX_APPROVAL_REQUESTS = 1024;
/** Read the per-participant outcomes under one named response node. */
export declare const parseParticipantOutcomes: (node: BinaryNode | undefined, operation: string, participantList: string[], errorCode?: string, examinedBudget?: {
    remaining: number;
}) => ParticipantOutcome[];
/**
 * HB-852 addendum 3: a requested participant the response never
 * named — or named only with a malformed status, which earns no
 * outcome in the parser above — used to vanish from the result
 * while the call resolved as a partial success (mirrors groups).
 * Every requested participant earns an explicit outcome; an
 * unanswered one is 'missing', never a fabricated '200'. The fill
 * runs after candidate selection, so an empty first container
 * still yields to a fuller one behind it.
 */
export declare const fillMissingOutcomes: (outcomes: ParticipantOutcome[], participantList: string[]) => ParticipantOutcome[];
/**
 * Read the approval-request records under one named
 * response node. The request entries are plain attribute
 * records on the wire; copy only string attributes into a
 * fresh record so the caller never receives the response
 * node's own map.
 */
export declare const parseApprovalRequestRecords: (node: BinaryNode, examinedBudget?: {
    remaining: number;
}, errorCode?: string) => Record<string, string>[];
export declare const copyGroupMetadata: (metadata: GroupMetadata) => GroupMetadata;
/**
 * Parse one <group> node into metadata; throws a structured
 * error when malformed. HB-897 addendum 8: the parse also
 * reports whether the roster it read is truncated — the
 * examined budget ran out mid-walk, or unique participants
 * were seen past the storage cap — so a cache writer never
 * stores a partial roster as a complete one.
 */
export declare const parseGroupNodeWithTruncation: (group: BinaryNode | undefined, participantBudget?: number, pinnedId?: string, examinedBudget?: {
    remaining: number;
}) => {
    metadata: GroupMetadata;
    rosterTruncated: boolean;
};
/** Parse one <group> node into metadata; throws a structured error when malformed. */
export declare const parseGroupNode: (group: BinaryNode | undefined, participantBudget?: number, pinnedId?: string, examinedBudget?: {
    remaining: number;
}) => GroupMetadata;
export interface GroupsServiceOptions {
    /**
     * D-1703-C: bound of the built-in group-metadata cache (LRU).
     * Concurrent fetches for one group coalesce onto a single query;
     * the service's own mutating methods invalidate the entry, and
     * hosts can invalidate explicitly via invalidateGroupMetadata.
     * Default 256; 0 disables the cache.
     */
    metadataCacheSize?: number;
    /**
     * HB-795 addendum 83: aggregate retained-byte budget of the
     * metadata cache. The count bound alone retained up to
     * ~9.2M chars at the default size (a full roster entry
     * measures ~36k chars). Default 16 MiB; 0 disables the
     * cache like a size of 0. The newest entry is always
     * retained, so one entry past the budget still serves.
     */
    metadataCacheBytes?: number;
}
export declare class GroupsService implements DomainService {
    private readonly port;
    private readonly bus?;
    readonly name = "groups";
    private readonly iq;
    private readonly metadataCache;
    /** HB-795 addendum 83: per-entry retained-byte charge and the running aggregate the byte budget judges. */
    private readonly metadataEntryBytes;
    private metadataCacheBytesTotal;
    private readonly metadataCacheBytes;
    private readonly metadataInFlight;
    private metadataFlightsRunning;
    /** HB-795: identity of the newest fetch per key; only that fetch may write the cache. */
    private readonly metadataFetchTicket;
    /**
     * HB-795 add. 2 / HB-912: per-key write sequence of the metadata
     * cache. Every cache write, merge, or invalidation moves the
     * sequence for its key, so a bulk result sent before the newer
     * write can tell it is stale and must not overwrite the fresher
     * entry (see fetchAllParticipating). The map is bounded by the
     * cache itself — evicting an entry drops its sequence too.
     * HB-795 addendum 45: sequence values come from one global
     * counter, never a per-key +1 — a per-key sequence reset to 1
     * after eviction and aliased a bulk snapshot taken at 1, so
     * the guard waved a pre-fetch record over the refetched
     * entry. Pruning returns a key to "no sequence", which
     * would alias a snapshot that also read none, so the bulk
     * guard compares epoch + sequence + the per-key prune
     * marks (addendum 47).
     */
    private readonly metadataCacheSeq;
    private metadataSeqCounter;
    private metadataCacheEpoch;
    /**
     * HB-795 addendum 47: per-key prune marks. Eviction
     * used to delete the evicted key's sequence, so the
     * bulk guard read "sequence gone" as "a newer write
     * landed" and dropped a fresh bulk record whose only
     * sin was being evicted by a sibling record in the
     * same pass; and a tombstone prune moved the global
     * epoch, staling every uncached record in flight.
     * Eviction now keeps the sequence as a tombstone
     * (bounded by the same prune budget), and a prune
     * records its key here instead of moving the epoch —
     * the guard stales only the pruned key. The epoch
     * remains the dispose/overflow fallback.
     */
    private readonly metadataPrunedSeq;
    private metadataPruneCounter;
    /** HB-631 add. 1: set by dispose(), cleared by start() — cache writes are refused while disposed, so an in-flight create resolving after dispose() cannot resurrect a cache entry the dispose cleared. */
    private disposedFlag;
    /** HB-912: unsubscribe handle for the groups.update merge listener. */
    private unsubscribeGroupsUpdate;
    /** HB-912 add. 1: unsubscribe handle for the group-participants.update invalidation listener. */
    private unsubscribeGroupParticipantsUpdate;
    /**
     * HB-899 addenda 13/15: the cache-listener generation. A bus
     * whose on() registered the handler and then answered a
     * dead handle (revoked callable, non-function) leaves the
     * registration behind with no working release path; the
     * generation moves on rollback/dispose so the orphaned
     * handler stays inert instead of merging updates for a
     * service that never started (or already stopped).
     */
    private cacheSubscriptionGeneration;
    private groupsUpdateHandler;
    private groupParticipantsHandler;
    /** HB-1035 addendum 35: unsubscribe handle for the core participating-sync subscription. */
    private unsubscribeParticipatingSync;
    /** HB-1035 addendum 35: generation of the participating-sync subscription — a handler stranded by a dead unsubscribe handle stays inert past it. */
    private participatingSyncGeneration;
    /** Cache handlers / participating handle whose async release ack has not settled yet (fix1928/fix1929). */
    private readonly pendingCacheReleases;
    private pendingParticipatingRelease;
    /**
     * HB-631 addendum 4: the disposed latch reaches the method
     * surface — dispose() used to set the flag that only the
     * cache writer read, so every query and emit of a disposed
     * service still departed. A disposed service refuses with
     * the structured disposed verdict the app-state patcher
     * already speaks; start() clears the latch.
     */
    private assertLive;
    /**
     * HB-631 addendum 9: a mutator pins the cache epoch at
     * its head; its post-await emit and invalidation land
     * only while that epoch still stands. dispose() moves
     * the epoch, so a mutator whose query was in flight
     * across a dispose -> start cycle keeps its result for
     * its caller but publishes nothing into the new
     * lifecycle and drops no fresh entry there (the
     * cache-write pin of addendum 4, extended to the emit
     * and invalidation side).
     */
    private epochCurrent;
    private readonly metadataCacheSize;
    /**
     * HB-1004 addendum 204: the bus emit slot, snapshotted
     * and bound at construction. Every emit site read
     * `this.bus?.emit` live, so an emit getter turning
     * hostile after construction threw raw AFTER the write
     * had landed — a created group was already cached when
     * its upsert emit threw, inviting a retry that creates
     * a second group.
     */
    private readonly busEmit;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap> | undefined, options?: GroupsServiceOptions);
    /**
     * HB-1035 addendum 35: ingest participating results
     * the core fetched while answering dirty marks, so
     * the groups clean vouches for a sync this cache
     * actually received (cache write + absent eviction +
     * groups.update, the fetchAllParticipating tail).
     * Installed by this idempotent helper from the
     * constructor AND start(), released by dispose() —
     * the HB-918 cache-listener discipline. A port
     * without the optional subscription simply never
     * delivers a core result, as before.
     */
    /** Release the participating handle, clearing it only on a released verdict (fix1928). */
    private releaseParticipatingSync;
    private subscribeParticipatingSync;
    /**
     * HB-1004 addendum 204: forward one event through the
     * bound snapshot, isolated — a host emit that throws
     * synchronously (or returns a rejecting thenable)
     * loses this event only; it must never fail a call
     * whose write already landed, nor replace the
     * original error on a failure path (the settingUpdate
     * finally emit included).
     */
    private emitEvent;
    /**
     * HB-912 / HB-912 add. 1: the cache-coherence subscriptions —
     * inbound group notifications change the group's state on the
     * server while the cached metadata keeps serving the
     * pre-notification values, so groups.update payloads merge into
     * the cached entry (see mergeGroupUpdate) and a
     * group-participants.update drops the entry (the roster is only
     * ever read from a full fetch; a partial participant list must
     * never overwrite the full roster).
     *
     * HB-918: the subscriptions are installed by this idempotent
     * helper, called from the constructor AND from start(). They
     * used to live only in the constructor while dispose() removed
     * them and start() was a no-op, so one disposeAll -> startAll
     * cycle killed the HB-912 coherence permanently and silently.
     * Now dispose() clears the handles and the next start()
     * re-installs them; a start() on a live service is a no-op.
     */
    /**
     * HB-1004 addendum 158: subscribe through a pinned,
     * guarded read of the bus slot — a throwing on getter
     * or on() call used to escape construction/start raw.
     */
    private subscribeBus;
    /**
     * HB-899 addenda 13/15: release one cache subscription by
     * every path the bus offers — the unsubscribe handle when
     * it is live, and the bus's own off() for the registration
     * a dead handle stranded. A bus without off() leaves the
     * registration to the generation guard, which keeps the
     * orphaned handler inert.
     */
    private releaseCacheSubscription;
    /** Release one cache pair, clearing its fields only on a released verdict (fix1929). */
    private releaseCachePair;
    private subscribeCacheListeners;
    start(): void;
    dispose(): void;
    /**
     * HB-795 add. 5: move a key's write sequence WITHOUT writing
     * the cache, leaving a generation trace even for a key that
     * was never cached. Deleting the sequence left no trace for
     * such a key (a Map.delete of an absent key is a no-op), so
     * the bulk guard in fetchAllParticipating compared undefined
     * against undefined and let a stale bulk record land after a
     * newer invalidation or merge. Tombstone entries for
     * never-cached keys are bounded: once the sequence map grows
     * past the tombstone cap, the oldest entries for keys the
     * cache does not hold are pruned (invariant A).
     */
    private bumpCacheSeq;
    /**
     * HB-795 addendum 47: bound the tombstones (sequences
     * of keys the cache does not hold) at the tombstone
     * budget, oldest first. A pruned key records its
     * prune mark so a bulk snapshot spanning the prune
     * stales that key alone; only a prune-mark overflow
     * (the marks themselves outnumbering the budget)
     * falls back to moving the epoch.
     */
    private pruneSeqTombstones;
    /** D-1703-C: drop one cached metadata entry, or the whole cache when no jid is given. */
    invalidateGroupMetadata(jid?: string): void;
    /** HB-795 addendum 83: drop one cached entry and release its byte charge. */
    private dropMetadataEntry;
    /** HB-795 addendum 83: empty the cache and its byte accounting together. */
    private clearMetadataCache;
    /**
     * HB-795 addendum 83: evict oldest entries until both the
     * count cap and the byte budget hold. The newest entry is
     * always retained — one entry past the budget still serves
     * its next read, and the per-field caps bound it.
     */
    private evictMetadataOverflow;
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
    /**
     * HB-849 add. 3: queries addressed to the group server itself
     * (create / leave / invite) bypass normalizeGroupId, which now
     * refuses the bare server address as a caller-supplied group id.
     */
    private groupServerQuery;
    getGroupMetadata(jid: string, options?: {
        fresh?: boolean;
    }): Promise<GroupMetadata>;
    createGroup(subject: string, participants: string[]): Promise<GroupMetadata>;
    leaveGroup(jid: string): Promise<void>;
    updateSubject(jid: string, subject: string): Promise<void>;
    updateDescription(jid: string, description?: string): Promise<void>;
    participantsUpdate(jid: string, participants: string[], action: ParticipantAction): Promise<ParticipantOutcome[]>;
    /**
     * HB-1081: the join-request surface. Notifications
     * already emit `group.join-request`, and this
     * service can switch joinApprovalMode on — but the
     * host had no way to list or answer the requests
     * that mode collects. The wire is the shared
     * membership_approval_requests /
     * membership_requests_action shape the community
     * surface already speaks; the parsers are the
     * shared ones above.
     */
    requestParticipantsList(jid: string): Promise<Record<string, string>[]>;
    requestParticipantsUpdate(jid: string, participants: string[], action: GroupRequestAction): Promise<ParticipantOutcome[]>;
    revokeInviteV4(groupJid: string, invitedJid: string): Promise<true>;
    acceptInviteV4(key: GroupInviteKeyInput, inviteMessage: GroupInviteMessageInput): Promise<string>;
    inviteCode(jid: string): Promise<string>;
    revokeInviteCode(jid: string): Promise<string>;
    /**
     * HB-939: the invite code rides as a stanza attribute — a
     * non-string code used to be dropped by the encoder in
     * silence, so the invite departed with no code at all and the
     * caller learned about it only as a server error or timeout.
     * Refuse a non-string or empty code at the boundary of every
     * invite method, before any query is sent (the HB-765 guard
     * shape, mirroring the HB-849 choke-point discipline).
     */
    private assertInviteCode;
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
    /**
     * HB-1035 addendum 35: apply one participating result
     * to the cache and the bus — the shared tail of the
     * explicit fetch above and of a core participating
     * result the dirty-mark answer fetched (subscribed
     * through SessionPort.onParticipatingSync). The
     * snapshots pin the freshness guards to the moment
     * the producing query was sent; a core result
     * snapshots at ingest, which the core dispatches
     * synchronously on the fetch's resolution.
     */
    private applyParticipatingResult;
}
//# sourceMappingURL=groups.d.ts.map