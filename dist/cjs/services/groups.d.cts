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
}
export interface ParticipantOutcome {
    jid: string;
    status: string;
}
export type ParticipantAction = 'add' | 'remove' | 'promote' | 'demote';
/**
 * HB-794: callers never receive the cached object itself — a host that
 * mutates a returned metadata would otherwise poison the cache for
 * every later fetch. GroupMetadata is a flat record plus a flat
 * participant list, so a two-level copy is a complete copy.
 */
export declare const copyGroupMetadata: (metadata: GroupMetadata) => GroupMetadata;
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
    /**
     * HB-631 addendum 4: the disposed latch reaches the method
     * surface — dispose() used to set the flag that only the
     * cache writer read, so every query and emit of a disposed
     * service still departed. A disposed service refuses with
     * the structured disposed verdict the app-state patcher
     * already speaks; start() clears the latch.
     */
    private assertLive;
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
}
//# sourceMappingURL=groups.d.ts.map