"use strict";
// Group domain service.
//
// Wire facts (namespace, stanza shapes, response layout) follow the
// recorded protocol facts for the 'w:g2' namespace; the parsing and
// error policy are this layer's own: a response without the expected
// payload node is a structured error, and per-participant outcomes are
// read from the response stanza — a participant the server marks with
// an error attribute keeps that status, never a fabricated '200'.
Object.defineProperty(exports, "__esModule", { value: true });
exports.GroupsService = exports.parseGroupNode = exports.copyGroupMetadata = exports.GROUP_BOT_PRODUCTS = void 0;
const node_crypto_1 = require("node:crypto");
const errors_js_1 = require("../kernel/errors.js");
const iq_js_1 = require("./iq.js");
/**
 * Bot-product values recorded for the participant `bot_product`
 * attribute (D-1722-A): the closed set the wire schema names. A
 * participant attribute outside this set is not a recorded value and
 * is not surfaced — the parser never fabricates a product identity.
 */
exports.GROUP_BOT_PRODUCTS = [
    '1p_Caravan',
    '1p_CoExV2',
    '1p_GroupMuse',
    '1p_MAIBAHubChat',
    '1p_MetaAI',
    '1p_MetaAIThread',
    '1p_Muse',
    '1p_TEE',
    '1p_WAForWork',
    '1p_WAIAS',
    '3p_Agent'
];
const GROUP_BOT_PRODUCT_SET = new Set(exports.GROUP_BOT_PRODUCTS);
const MAX_PARTICIPANTS = 1024;
/**
 * HB-982 addendum 10: nested caps multiplied — 2048 groups x 1024
 * participants materialised over two million participant objects in
 * one bulk return (copied again into cache and emit). A bulk pass
 * shares one total participant budget across every group it parses.
 */
const MAX_TOTAL_PARTICIPANTS = 65_536;
/** Cap on groups taken from one participating-groups result (invariant A: every collection is bounded). */
const MAX_PARTICIPATING_GROUPS = 2048;
/** HB-795 add. 5: cap on write-sequence entries (cache keys plus invalidation/merge tombstones). */
const MAX_SEQ_TOMBSTONES = 4096;
/** Longest disappearing-message duration the server offers (90 days). */
const MAX_EPHEMERAL_DURATION_SECONDS = 7_776_000;
const newKey = () => (0, node_crypto_1.randomBytes)(10).toString('hex');
/**
 * One normalization for group ids: a bare id keys as the full @g.us
 * jid everywhere (HB-793). HB-804: a non-string id used to throw a
 * raw TypeError from `.includes` here — for leaveGroup only after
 * its query had already departed — so refuse it at this choke
 * point with a structured error instead.
 */
const normalizeGroupId = (id, errorCode = 'service/invalid-request') => {
    if (typeof id !== 'string') {
        throw new errors_js_1.KernelError(errorCode, 'a group id must be a string', {});
    }
    // HB-849 add. 3: an empty or whitespace-only id used to
    // normalize to the group server address itself ('@g.us') or a
    // whitespace userpart (' @g.us'), so the query departed to the
    // server address and resolved as a success. An id with no
    // userpart, no domain, or any whitespace names no group.
    // HB-1018 addendum 24 / HB-982 addendum 17: control bytes and
    // overlong ids name no group either — the shared predicate caps
    // length before the split below and refuses both alphabets.
    if (!(0, iq_js_1.isCleanIdentifier)(id) || id.startsWith('@') || id.endsWith('@')) {
        throw new errors_js_1.KernelError(errorCode, 'a group id must carry a non-empty userpart', {});
    }
    // HB-849 addendum 5: an id carrying '@' used to pass verbatim
    // whatever its domain — '123@newsletter' departed as a group
    // query, '123@g.us@evil.example' as a multi-@ address, and the
    // cache keyed an id no legitimate metadata could ever match.
    // A qualified group id is exactly one '@' on the g.us domain;
    // a bare id still keys as the full @g.us jid.
    if (id.includes('@')) {
        const parts = id.split('@');
        if (parts.length !== 2 || parts[1] !== 'g.us') {
            throw new errors_js_1.KernelError(errorCode, 'a group id must be a bare id or a @g.us jid', {});
        }
        return id;
    }
    return `${id}@g.us`;
};
/**
 * HB-794: callers never receive the cached object itself — a host that
 * mutates a returned metadata would otherwise poison the cache for
 * every later fetch. GroupMetadata is a flat record plus a flat
 * participant list, so a two-level copy is a complete copy.
 */
const copyGroupMetadata = (metadata) => ({
    ...metadata,
    participants: metadata.participants.map((participant) => ({ ...participant })),
    ...(metadata.encryptionKeys !== undefined
        ? {
            encryptionKeys: {
                groupEncryptionKey: {
                    ...metadata.encryptionKeys.groupEncryptionKey,
                    key: new Uint8Array(metadata.encryptionKeys.groupEncryptionKey.key)
                },
                ...(metadata.encryptionKeys.membershipFormKey !== undefined
                    ? {
                        membershipFormKey: {
                            ...metadata.encryptionKeys.membershipFormKey,
                            key: new Uint8Array(metadata.encryptionKeys.membershipFormKey.key)
                        }
                    }
                    : {})
            }
        }
        : {})
});
exports.copyGroupMetadata = copyGroupMetadata;
/**
 * Strict non-negative integer parse for server-supplied values
 * that are surfaced to the host as facts (HB-897, mirroring the
 * HB-888 helper in newsletter.ts and the HB-856/HB-859 helper in
 * notifications.ts): unlike sanitizeInt, which collapses garbage
 * to its fallback, a value that is not a finite non-negative number
 * (or a non-empty string that parses to one) is rejected as
 * undefined, so the caller can omit the field instead of surfacing
 * a fabricated 0 the server never sent.
 */
const strictNonNegativeInt = (value) => {
    // Only a plain decimal integer states a count or a stamp:
    // Number() alone would also accept hex ('0x10'), fractions
    // ('1.5'), exponents ('1e400' -> Infinity), whitespace (' '
    // -> 0) and unsafe integers (rounded), and clamping or
    // truncating those would fabricate a value the server never
    // sent.
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    }
    if (typeof value !== 'string' || !/^\d+$/.test(value)) {
        return undefined;
    }
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
};
/**
 * HB-1018 add. 14: a blank identifier from the wire names nobody,
 * yet the truthy guards below stored/emitted ' ' as a fact (and a
 * blank linkedParent even became a query target that killed a
 * legitimate call). A blank inbound field counts as absent:
 * identifiers refuse whitespace anywhere, display text refuses a
 * trim-empty value (the notifications add. 13 shape).
 */
const nonBlankId = (value) => (0, iq_js_1.isCleanIdentifier)(value) ? value : undefined;
const nonBlankText = (value) => value !== undefined && value.trim().length > 0 ? value : undefined;
/**
 * Parse one recorded encryption-key child (D-1722-A): `key_id` /
 * `key_update_time` numeric attributes plus raw key bytes as the node
 * content. A child without byte content is not a key — it yields
 * undefined instead of a fabricated empty key.
 */
const parseGroupEncryptionKey = (node) => {
    if (node === undefined || !(node.content instanceof Uint8Array) || node.content.length === 0) {
        return undefined;
    }
    // HB-897: sanitizeInt collapsed a present-but-garbage key_id /
    // key_update_time ("abc") to its 0 fallback, fabricating a key
    // identity the server never issued. A key child whose numeric
    // attributes do not parse is not a usable key — it yields
    // undefined, like a child without byte content. An absent
    // attribute keeps the previous 0 default (not part of the
    // filing); only present garbage is refused.
    const keyIdRaw = (0, iq_js_1.attrOf)(node, 'key_id');
    const keyUpdateTimeRaw = (0, iq_js_1.attrOf)(node, 'key_update_time');
    const keyId = keyIdRaw === undefined ? 0 : strictNonNegativeInt(keyIdRaw);
    const keyUpdateTime = keyUpdateTimeRaw === undefined ? 0 : strictNonNegativeInt(keyUpdateTimeRaw);
    if (keyId === undefined || keyUpdateTime === undefined) {
        return undefined;
    }
    return {
        keyId,
        keyUpdateTime,
        // HB-1004 add. 49: copy the wire bytes — the parsed key used
        // to alias the response node's own buffer, so mutating the
        // metadata key rewrote the node (and every re-parse of it).
        key: new Uint8Array(node.content)
    };
};
/** Parse one <group> node into metadata; throws a structured error when malformed. */
const parseGroupNode = (group, participantBudget = MAX_PARTICIPANTS) => {
    if (!group) {
        throw new errors_js_1.KernelError('groups/invalid-response', 'group response carried no group node', {});
    }
    const rawId = (0, iq_js_1.attrOf)(group, 'id');
    if (!rawId) {
        throw new errors_js_1.KernelError('groups/invalid-response', 'group node carried no id', {});
    }
    const id = normalizeGroupId(rawId, 'groups/invalid-response');
    // HB-982 addendum 8: one pass over the children collects the
    // bounded participant list and every first-of-tag node the
    // fields below need. The old shape rescanned the whole content
    // per childOf (~9 scans) plus a full filter before the
    // participant slice, so a huge roster cost ~20x its size in tag
    // reads. The walk stops early once the participant cap is full
    // and every wanted tag has been seen.
    // HB-982 addendum 10: participantBudget is the caller's share of
    // a bulk total; a single-group parse keeps the per-group cap.
    const participantCap = Math.max(0, Math.min(MAX_PARTICIPANTS, Math.trunc(participantBudget) || 0));
    const firstByTag = new Map();
    const wantedTags = [
        'description',
        'announcement',
        'locked',
        'membership_approval_mode',
        'parent',
        'member_add_mode',
        'ephemeral',
        'linked_parent',
        'encryption_keys'
    ];
    const participants = [];
    let participantsSeen = 0;
    for (const { tag, node: entry } of (0, iq_js_1.iterateChildren)(group)) {
        if (tag !== 'participant') {
            if (wantedTags.includes(tag) && !firstByTag.has(tag)) {
                firstByTag.set(tag, entry);
            }
        }
        else if (participantsSeen < participantCap) {
            participantsSeen += 1;
            const participantId = (0, iq_js_1.participantIdOf)(entry);
            if (participantId) {
                const participant = { id: participantId };
                const admin = nonBlankId((0, iq_js_1.attrOf)(entry, 'type'));
                if (admin !== undefined) {
                    participant.admin = admin;
                }
                const phoneNumber = nonBlankId((0, iq_js_1.attrOf)(entry, 'phone_number'));
                if (phoneNumber !== undefined) {
                    participant.phoneNumber = phoneNumber;
                }
                const lid = nonBlankId((0, iq_js_1.attrOf)(entry, 'lid'));
                if (lid !== undefined) {
                    participant.lid = lid;
                }
                const botProduct = (0, iq_js_1.attrOf)(entry, 'bot_product');
                if (botProduct !== undefined && GROUP_BOT_PRODUCT_SET.has(botProduct)) {
                    participant.botProduct = botProduct;
                }
                participants.push(participant);
            }
        }
        else {
            participantsSeen += 1;
        }
        if (participantsSeen >= participantCap && firstByTag.size >= wantedTags.length) {
            break;
        }
    }
    const descNode = firstByTag.get('description');
    // HB-897 add. 1: sanitizeInt CLAMPS a finite-but-invalid size
    // ("-5" -> 0, a huge value -> MAX_SAFE_INTEGER) instead of
    // falling back, fabricating a group size the server never
    // stated while participants are present. Parse strictly — a
    // non-negative safe integer is the server's size; anything
    // else (and absence) falls back to the participant count,
    // the same fallback the garbage-string case always had.
    // HB-897 add. 3: the Number() parse above still accepted
    // non-decimal-integer forms (' ' -> 0, '0x10' -> 16, '1.5'
    // -> 1 by truncation); the strict helper rejects those, so
    // they fall back to the participant count like any other
    // unstated size.
    const size = strictNonNegativeInt((0, iq_js_1.attrOf)(group, 'size')) ?? participants.length;
    const metadata = {
        id,
        subject: nonBlankText((0, iq_js_1.attrOf)(group, 'subject')) ?? '',
        size,
        participants,
        announce: firstByTag.has('announcement'),
        restrict: firstByTag.has('locked'),
        joinApprovalMode: firstByTag.has('membership_approval_mode'),
        isCommunity: firstByTag.has('parent')
    };
    // HB-914: the same binary coercion as the notification path —
    // any text other than 'all_member_add' used to parse as
    // 'admin', fabricating the setting. Only the two recorded
    // texts state a mode; an absent child keeps the restrictive
    // 'admin' default, and a present-but-unrecorded text leaves
    // the field unstated instead of inventing one.
    const memberAddText = (0, iq_js_1.textOf)(firstByTag.get('member_add_mode'));
    if (memberAddText === undefined || memberAddText === 'admin_add') {
        metadata.memberAddMode = 'admin';
    }
    else if (memberAddText === 'all_member_add') {
        metadata.memberAddMode = 'all_member';
    }
    const owner = nonBlankId((0, iq_js_1.attrOf)(group, 'creator'));
    if (owner !== undefined) {
        metadata.owner = owner;
    }
    const creation = (0, iq_js_1.attrOf)(group, 'creation');
    if (creation !== undefined) {
        // HB-897: a garbage creation stamp used to collapse to the
        // fabricated epoch 0; omit the field instead, like absence.
        const parsed = strictNonNegativeInt(creation);
        if (parsed !== undefined) {
            metadata.creation = parsed;
        }
    }
    const ephemeral = (0, iq_js_1.attrOf)(firstByTag.get('ephemeral'), 'expiration');
    if (ephemeral !== undefined) {
        // HB-897: same collapse as creation — a garbage expiration
        // used to surface as a fabricated "ephemeral off" (0).
        const parsed = strictNonNegativeInt(ephemeral);
        // HB-912 add. 3: a duration above the 90-day server maximum
        // is not a stated setting — the cache merge already refuses
        // it, so caching it here made event and cache disagree.
        if (parsed !== undefined && parsed <= MAX_EPHEMERAL_DURATION_SECONDS) {
            metadata.ephemeralDuration = parsed;
        }
    }
    if (descNode) {
        const description = nonBlankText((0, iq_js_1.textOf)((0, iq_js_1.childOf)(descNode, 'body')));
        if (description !== undefined) {
            metadata.description = description;
        }
        const descriptionId = nonBlankId((0, iq_js_1.attrOf)(descNode, 'id'));
        if (descriptionId !== undefined) {
            metadata.descriptionId = descriptionId;
        }
    }
    const linkedParent = nonBlankId((0, iq_js_1.attrOf)(firstByTag.get('linked_parent'), 'jid'));
    if (linkedParent !== undefined) {
        metadata.linkedParent = linkedParent;
    }
    // D-1722-A: the recorded `<encryption_keys>` child replaces the
    // removed `light_e2ee` node. The group encryption key is the
    // required child — an `<encryption_keys>` node without a usable
    // one carries no recorded key material and surfaces nothing.
    const encryptionKeysNode = firstByTag.get('encryption_keys');
    if (encryptionKeysNode !== undefined) {
        const groupEncryptionKey = parseGroupEncryptionKey((0, iq_js_1.childOf)(encryptionKeysNode, 'group_encryption_key'));
        if (groupEncryptionKey !== undefined) {
            const membershipFormKey = parseGroupEncryptionKey((0, iq_js_1.childOf)(encryptionKeysNode, 'membership_form_key'));
            metadata.encryptionKeys = {
                groupEncryptionKey,
                ...(membershipFormKey !== undefined ? { membershipFormKey } : {})
            };
        }
    }
    return metadata;
};
exports.parseGroupNode = parseGroupNode;
const parseMetadataResponse = (result) => {
    return (0, exports.parseGroupNode)((0, iq_js_1.childOf)(result, 'group'));
};
const DEFAULT_METADATA_CACHE_SIZE = 256;
class GroupsService {
    port;
    bus;
    name = 'groups';
    iq;
    metadataCache = new Map();
    metadataInFlight = new Map();
    /** HB-795: identity of the newest fetch per key; only that fetch may write the cache. */
    metadataFetchTicket = new Map();
    /**
     * HB-795 add. 2 / HB-912: per-key write sequence of the metadata
     * cache. Every cache write, merge, or invalidation moves the
     * sequence for its key, so a bulk result sent before the newer
     * write can tell it is stale and must not overwrite the fresher
     * entry (see fetchAllParticipating). The map is bounded by the
     * cache itself — evicting an entry drops its sequence too.
     */
    metadataCacheSeq = new Map();
    /** HB-631 add. 1: set by dispose(), cleared by start() — cache writes are refused while disposed, so an in-flight create resolving after dispose() cannot resurrect a cache entry the dispose cleared. */
    disposedFlag = false;
    /** HB-912: unsubscribe handle for the groups.update merge listener. */
    unsubscribeGroupsUpdate;
    /** HB-912 add. 1: unsubscribe handle for the group-participants.update invalidation listener. */
    unsubscribeGroupParticipantsUpdate;
    metadataCacheSize;
    constructor(port, bus, options) {
        this.port = port;
        this.bus = bus;
        // HB-776: a null port used to be stored verbatim and surface
        // as a raw TypeError on the first method call; refuse it at
        // construction with a structured error instead.
        if (typeof port !== 'object' || port === null) {
            throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService requires a session port', {});
        }
        const size = options?.metadataCacheSize;
        this.metadataCacheSize =
            size === undefined ? DEFAULT_METADATA_CACHE_SIZE : Number.isSafeInteger(size) && size >= 0 ? size : DEFAULT_METADATA_CACHE_SIZE;
        this.iq = new iq_js_1.IqClient(port);
        this.subscribeCacheListeners();
    }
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
    subscribeCacheListeners() {
        if (this.bus === undefined) {
            return;
        }
        if (this.unsubscribeGroupsUpdate === undefined) {
            this.unsubscribeGroupsUpdate = this.bus.on('groups.update', (payload) => {
                for (const update of payload.groups) {
                    this.mergeGroupUpdate(update);
                }
            });
        }
        if (this.unsubscribeGroupParticipantsUpdate === undefined) {
            this.unsubscribeGroupParticipantsUpdate = this.bus.on('group-participants.update', (payload) => {
                // HB-1004 add. 44: snapshot the id once — a getter that
                // flips between the type check and the invalidation
                // used to invalidate a different group than the one
                // the event named.
                const payloadId = payload.id;
                if (typeof payloadId === 'string') {
                    try {
                        this.invalidateGroupMetadata(payloadId);
                    }
                    catch {
                        // A malformed id names no cached group; a bus
                        // listener must not throw back into the emitter.
                    }
                }
            });
        }
    }
    start() {
        this.disposedFlag = false;
        this.subscribeCacheListeners();
    }
    dispose() {
        this.disposedFlag = true;
        this.unsubscribeGroupsUpdate?.();
        this.unsubscribeGroupsUpdate = undefined;
        this.unsubscribeGroupParticipantsUpdate?.();
        this.unsubscribeGroupParticipantsUpdate = undefined;
        this.metadataCache.clear();
        this.metadataInFlight.clear();
        this.metadataFetchTicket.clear();
        this.metadataCacheSeq.clear();
    }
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
    bumpCacheSeq(key) {
        this.metadataCacheSeq.set(key, (this.metadataCacheSeq.get(key) ?? 0) + 1);
        if (!this.metadataCache.has(key) && this.metadataCacheSeq.size > MAX_SEQ_TOMBSTONES) {
            for (const candidate of this.metadataCacheSeq.keys()) {
                if (this.metadataCacheSeq.size <= MAX_SEQ_TOMBSTONES) {
                    break;
                }
                if (!this.metadataCache.has(candidate)) {
                    this.metadataCacheSeq.delete(candidate);
                }
            }
        }
    }
    /** D-1703-C: drop one cached metadata entry, or the whole cache when no jid is given. */
    invalidateGroupMetadata(jid) {
        if (jid === undefined) {
            // HB-795 add. 5: every key the service knows about keeps
            // a moved sequence, so a bulk result snapshotted before
            // the total invalidation cannot repopulate any of them.
            for (const key of new Set([
                ...this.metadataCache.keys(),
                ...this.metadataCacheSeq.keys(),
                ...this.metadataFetchTicket.keys(),
                ...this.metadataInFlight.keys()
            ])) {
                this.bumpCacheSeq(key);
            }
            this.metadataCache.clear();
            // HB-795 add. 3: retiring the tickets is what stops a
            // fetch that was already in flight from writing its
            // stale snapshot back over the invalidation when it
            // resolves — the fetch keeps its own result for its
            // caller, it only loses the right to write the cache.
            // A later fetch mints a fresh ticket and writes as
            // usual, so the retirement is not permanent.
            this.metadataFetchTicket.clear();
            // HB-795 add. 4 (B1): the in-flight entry goes too — a
            // caller arriving AFTER the invalidation used to attach
            // to the pre-invalidation fetch and receive its stale
            // snapshot with no fresh query. The detached fetch
            // keeps its own result for its original caller.
            this.metadataInFlight.clear();
            return;
        }
        const key = normalizeGroupId(jid);
        this.metadataCache.delete(key);
        // HB-795 add. 2 + add. 5: moving (not dropping) the sequence
        // marks the key changed — a bulk result snapshotted before
        // this invalidation sees a different sequence and must not
        // repopulate the entry, including for a key that was never
        // cached, where the old delete left no trace at all.
        this.bumpCacheSeq(key);
        // HB-795 add. 3: same generation move for the single-fetch
        // write path, which consults only the ticket (see
        // getGroupMetadata) — without it the in-flight fetch
        // resurrects the dropped entry when it resolves.
        this.metadataFetchTicket.delete(key);
        // HB-795 add. 4 (B1): detach the in-flight fetch so a later
        // caller starts a fresh query instead of attaching to the
        // pre-invalidation snapshot.
        this.metadataInFlight.delete(key);
    }
    cacheMetadata(metadata) {
        // HB-631 add. 1: a write landing after dispose() (an
        // in-flight createGroup resolving late) resurrects the
        // entry dispose() cleared — and with the update listeners
        // gone, nothing would ever invalidate it again. The
        // single-fetch path is already ticket-guarded against
        // this (HB-795 add. 3); the cache writer itself is the
        // choke point every path shares.
        if (this.disposedFlag) {
            return;
        }
        if (this.metadataCacheSize === 0) {
            return;
        }
        this.metadataCache.delete(metadata.id);
        this.metadataCache.set(metadata.id, metadata);
        // HB-795 add. 2: record the write in the per-key sequence.
        this.metadataCacheSeq.set(metadata.id, (this.metadataCacheSeq.get(metadata.id) ?? 0) + 1);
        while (this.metadataCache.size > this.metadataCacheSize) {
            const oldest = this.metadataCache.keys().next().value;
            this.metadataCache.delete(oldest);
            this.metadataCacheSeq.delete(oldest);
        }
    }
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
    mergeGroupUpdate(update) {
        if (typeof update !== 'object' || update === null || Array.isArray(update)) {
            return;
        }
        const record = update;
        // HB-1004 add. 44: snapshot every field exactly once. Each
        // field used to be read twice (type check, then assignment),
        // so a getter flipping between the reads wrote wrong-typed
        // values (subject 42, announce "false") into the cache, and
        // a flipping id retargeted the merge to another group.
        const participants = record.participants;
        if (Array.isArray(participants)) {
            return;
        }
        const id = record.id;
        if (typeof id !== 'string') {
            return;
        }
        const subject = record.subject;
        const description = record.description;
        const descriptionId = record.descriptionId;
        const announce = record.announce;
        const restrict = record.restrict;
        const joinApprovalMode = record.joinApprovalMode;
        const ephemeralDuration = record.ephemeralDuration;
        const memberAddMode = record.memberAddMode;
        // HB-912 add. 2: ephemeralDuration was merged on a bare
        // typeof check, so NaN / negative / fractional / huge
        // values landed in the cache and were served as fact. Only
        // the range toggleEphemeral itself accepts may merge.
        const ephemeralValid = typeof ephemeralDuration === 'number' &&
            Number.isSafeInteger(ephemeralDuration) &&
            ephemeralDuration >= 0 &&
            ephemeralDuration <= MAX_EPHEMERAL_DURATION_SECONDS;
        const hasMergeableField = typeof subject === 'string' ||
            typeof description === 'string' ||
            typeof descriptionId === 'string' ||
            typeof announce === 'boolean' ||
            typeof restrict === 'boolean' ||
            typeof joinApprovalMode === 'boolean' ||
            ephemeralValid ||
            memberAddMode === 'admin' ||
            memberAddMode === 'all_member';
        // HB-672 add. 5: an update carrying no mergeable field (the
        // picture-delete { id } shape) merged nothing yet still
        // bumped the write sequence and retired an in-flight
        // fetch's ticket. A merge that changes no metadata field
        // must leave the cache generation untouched.
        if (!hasMergeableField) {
            return;
        }
        let key;
        try {
            key = normalizeGroupId(id);
        }
        catch {
            return;
        }
        // HB-795 add. 3 + add. 4 (B2) + add. 5: the merge is a
        // post-send server event, so it is newer than any in-flight
        // fetch's snapshot — retire the fetch's ticket and move the
        // key's write sequence BEFORE the cached check, so the
        // generation move lands even when nothing is cached yet:
        // a merge on an empty cache used to return here without
        // leaving any trace, and the in-flight fetch (or a stale
        // bulk result) then wrote its pre-merge snapshot over a
        // change it never saw.
        this.metadataFetchTicket.delete(key);
        this.bumpCacheSeq(key);
        const cached = this.metadataCache.get(key);
        if (cached === undefined) {
            return;
        }
        if (typeof subject === 'string') {
            cached.subject = subject;
        }
        if (typeof description === 'string') {
            cached.description = description;
        }
        if (typeof descriptionId === 'string') {
            cached.descriptionId = descriptionId;
        }
        if (typeof announce === 'boolean') {
            cached.announce = announce;
        }
        if (typeof restrict === 'boolean') {
            cached.restrict = restrict;
        }
        if (typeof joinApprovalMode === 'boolean') {
            cached.joinApprovalMode = joinApprovalMode;
        }
        if (ephemeralValid) {
            cached.ephemeralDuration = ephemeralDuration;
        }
        if (memberAddMode === 'admin' || memberAddMode === 'all_member') {
            cached.memberAddMode = memberAddMode;
        }
        // The ticket retirement and sequence move for this merge
        // already landed above the cached check (HB-795 add. 4 B2 /
        // add. 5), so the in-flight fetch cannot overwrite the
        // merged entry when it resolves either.
    }
    groupQuery(jid, type, children) {
        // HB-849 (+ add. 1): the id used to be passed through raw as
        // the query's `to` — a non-string went out with no valid
        // address at all (its failure only surfaced later, in a
        // method's tail call), and a bare string id addressed a
        // non-group jid on write paths while the read path
        // normalized the same id. Normalize at this choke point so
        // every group method addresses the wire the same way, and a
        // non-string is refused before anything is sent.
        return this.iq.queryIq({ to: normalizeGroupId(jid), xmlns: 'w:g2', type, children });
    }
    /**
     * HB-849 add. 3: queries addressed to the group server itself
     * (create / leave / invite) bypass normalizeGroupId, which now
     * refuses the bare server address as a caller-supplied group id.
     */
    groupServerQuery(type, children) {
        return this.iq.queryIq({ to: iq_js_1.GROUP_SERVER_JID, xmlns: 'w:g2', type, children });
    }
    async getGroupMetadata(jid, options) {
        // HB-793: the cache is keyed by the normalized id parseGroupNode
        // produces, so lookups, coalescing and the query itself must use
        // that form — a bare caller id otherwise never hits the cache.
        const key = normalizeGroupId(jid);
        // Snapshot once (HB-1004 addendum 25): a getter-backed options
        // object answering false then true skipped both the cache
        // check's in-flight registration and coalescing.
        const fresh = options?.fresh === true;
        if (!fresh) {
            const cached = this.metadataCache.get(key);
            if (cached !== undefined) {
                // LRU touch: a hit makes the entry the most recent.
                this.metadataCache.delete(key);
                this.metadataCache.set(key, cached);
                return (0, exports.copyGroupMetadata)(cached);
            }
            const inFlight = this.metadataInFlight.get(key);
            if (inFlight !== undefined) {
                return inFlight.then((metadata) => (0, exports.copyGroupMetadata)(metadata));
            }
        }
        // HB-795: only the newest fetch for a key may write the cache.
        // A fetch that resolves after a fresher one started keeps its
        // own result for its caller but must not overwrite fresher
        // cache state.
        const ticket = {};
        this.metadataFetchTicket.set(key, ticket);
        const fetch = (async () => {
            const result = await this.groupQuery(key, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }]);
            const metadata = parseMetadataResponse(result);
            // HB-1007: the response identity was never checked against
            // the request — metadata for a different group was
            // returned to this caller and cached under the other id,
            // while the requested group stayed uncached. A response
            // naming another group answers a question nobody asked.
            if (metadata.id !== key) {
                throw new errors_js_1.KernelError('groups/invalid-response', 'group metadata response named a different group than requested', {
                    requested: key,
                    received: metadata.id
                });
            }
            if (this.metadataFetchTicket.get(key) === ticket) {
                this.cacheMetadata(metadata);
            }
            return metadata;
        })();
        if (!fresh) {
            this.metadataInFlight.set(key, fetch);
        }
        void fetch.then(() => {
            if (this.metadataInFlight.get(key) === fetch)
                this.metadataInFlight.delete(key);
            if (this.metadataFetchTicket.get(key) === ticket)
                this.metadataFetchTicket.delete(key);
        }, () => {
            if (this.metadataInFlight.get(key) === fetch)
                this.metadataInFlight.delete(key);
            if (this.metadataFetchTicket.get(key) === ticket)
                this.metadataFetchTicket.delete(key);
        });
        // HB-794: even the fetching caller receives a copy, so the
        // object held by the cache is never reachable from outside.
        return fetch.then((metadata) => (0, exports.copyGroupMetadata)(metadata));
    }
    async createGroup(subject, participants) {
        // HB-805: a non-string subject used to be dropped by the
        // encoder, so the group was created without the requested
        // subject while the call resolved as a success.
        // HB-851 addendum 2: a whitespace-only subject names no
        // group — it departed verbatim and the call resolved.
        if (typeof subject !== 'string' || subject.trim().length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'createGroup requires a non-empty string subject', {});
        }
        // HB-803: a non-array participants value (a string or number
        // carries a length too) used to pass the cap check below and
        // then throw a raw TypeError from .map; a null value threw
        // on the length read itself.
        if (!Array.isArray(participants)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'createGroup requires an array of participant jids', {});
        }
        // HB-982 addendum 9: the cap is checked on length BEFORE
        // the snapshot spread and per-element validation — a
        // 100k-entry caller array used to be copied and validated
        // in full before the 1024 cap refused it.
        if (participants.length > MAX_PARTICIPANTS) {
            throw new errors_js_1.KernelError('service/invalid-request', `createGroup accepts at most ${MAX_PARTICIPANTS} participants per group, got ${participants.length}`, { count: participants.length, max: MAX_PARTICIPANTS });
        }
        // HB-1004 add. 30: snapshot the elements once, before
        // validation — the wire map used to re-read the caller's
        // array, so an element getter valid at validation could
        // depart as an empty or retargeted jid.
        const participantList = [...participants];
        // HB-851 (+ add. 1): an element that is not a non-empty
        // string used to go out as a <participant> whose jid the
        // encoder dropped (or an empty jid verbatim), so the group
        // was created without that member while the call resolved.
        for (const participant of participantList) {
            // HB-851 addendum 2: whitespace-only is not a jid.
            // HB-1018 add. 14: whitespace anywhere in an identifier
            // names nobody either — it departed verbatim.
            if (!(0, iq_js_1.isCleanIdentifier)(participant)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'createGroup participants must be non-empty string jids', {});
            }
        }
        // A create is a single stanza that makes a single group, so an
        // oversize participant list cannot be batched the way list-shaped
        // calls are: splitting it would create several groups, or one
        // group silently missing members. It is refused above, before
        // the snapshot (HB-982 addendum 9).
        const result = await this.groupServerQuery('set', [
            {
                tag: 'create',
                attrs: { subject, key: newKey() },
                content: participantList.map((jid) => ({ tag: 'participant', attrs: { jid } }))
            }
        ]);
        let metadata;
        try {
            metadata = parseMetadataResponse(result);
        }
        catch (error) {
            // HB-882: the create stanza was already sent and the
            // group may already exist on the server — only its
            // identity is unrecoverable from a success response with
            // no usable group node. A bare parse error invites a
            // blind retry, which would create a SECOND group, so
            // the error carries the create's own facts and the
            // recovery route (reconcile via fetchAllParticipating)
            // instead of empty context.
            throw new errors_js_1.KernelError('groups/invalid-response', 'create group response carried no usable group node; the group may already exist on the server', {
                subject,
                participants: [...participantList],
                recovery: 'fetchAllParticipating',
                parseError: error instanceof Error ? error.message : String(error)
            });
        }
        // HB-794: the cache holds a copy — the returned object stays
        // reachable by the host. HB-1004 add. 49: the emit carries
        // its own copy too, so a listener mutating the upsert
        // cannot poison the object this caller receives.
        this.cacheMetadata((0, exports.copyGroupMetadata)(metadata));
        this.bus?.emit('groups.upsert', { groups: [(0, exports.copyGroupMetadata)(metadata)] });
        return metadata;
    }
    async leaveGroup(jid) {
        // HB-849 add. 1: the <group id> child is the other wire
        // surface carrying the caller's id (the query itself is
        // addressed to the group server) — a bare id used to ride
        // here verbatim while the read path normalized it. The
        // normalization also refuses a non-string id before the
        // query departs (HB-804's departed-then-failed facet).
        const id = normalizeGroupId(jid);
        try {
            await this.groupServerQuery('set', [{ tag: 'leave', attrs: {}, content: [{ tag: 'group', attrs: { id } }] }]);
        }
        catch (error) {
            // HB-865 add. 1: a failure here can mean the response was
            // lost AFTER the server applied the leave, so the cached
            // metadata must not keep claiming this account is still
            // a member — drop it before the error propagates.
            this.invalidateGroupMetadata(jid);
            throw error;
        }
        this.invalidateGroupMetadata(jid);
    }
    async updateSubject(jid, subject) {
        // HB-847: TextEncoder.encode stringifies almost anything
        // (42 -> "42", null -> "null", {} -> "[object Object]",
        // undefined -> ""), so a wrong-typed subject used to be
        // written to the group verbatim; the one input that did
        // throw (a Symbol) threw a raw TypeError. Refuse a
        // wrong-typed or empty subject at the boundary instead.
        // HB-851 addendum 3: whitespace-only names nothing either
        // (the createGroup guard) — it departed and was emitted.
        if (typeof subject !== 'string' || subject.trim().length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'updateSubject requires a non-empty string subject', {});
        }
        // HB-871: the emit below carries the normalized id — the wire
        // query and the metadata cache are keyed by that form, so
        // echoing the caller's raw id made hosts keying by the
        // normalized form silently miss the update.
        const id = normalizeGroupId(jid);
        try {
            await this.groupQuery(jid, 'set', [{ tag: 'subject', attrs: {}, content: new TextEncoder().encode(subject) }]);
        }
        catch (error) {
            // HB-865 add. 1: the write may already be applied on the
            // server (response lost after apply) — drop the cached
            // metadata before the error propagates so no later read
            // serves the pre-write subject as current.
            this.invalidateGroupMetadata(jid);
            throw error;
        }
        this.invalidateGroupMetadata(jid);
        this.bus?.emit('groups.update', { groups: [{ id, subject }] });
    }
    async updateDescription(jid, description) {
        // HB-848: a wrong-typed description used to be stringified
        // into the body when truthy (5 -> "5", true -> "true") and
        // to silently DELETE the description when falsy (0, null) —
        // while the emit echoed the raw wrong-typed value. Only a
        // string (set) or undefined (the explicit delete) is
        // meaningful, so the emit below only ever carries a
        // validated value.
        if (description !== undefined && typeof description !== 'string') {
            throw new errors_js_1.KernelError('service/invalid-request', 'updateDescription description must be a string when present', {});
        }
        // HB-871: the emit below carries the normalized id (see
        // updateSubject) — the wire and the cache use that form.
        const id = normalizeGroupId(jid);
        // HB-922: the metadata read only supplies the optional
        // `prev` token — a failed read (cache/transport) used to
        // fail the whole call before the write was ever tried,
        // even though the write is fully meaningful without prev.
        // A failed read now degrades to a prev-less write.
        let prev;
        try {
            const metadata = await this.getGroupMetadata(jid);
            prev = metadata.descriptionId;
        }
        catch {
            prev = undefined;
        }
        try {
            await this.groupQuery(jid, 'set', [
                {
                    tag: 'description',
                    attrs: {
                        ...(description ? { id: newKey() } : { delete: 'true' }),
                        ...(prev ? { prev } : {})
                    },
                    ...(description
                        ? { content: [{ tag: 'body', attrs: {}, content: new TextEncoder().encode(description) }] }
                        : {})
                }
            ]);
        }
        catch (error) {
            // HB-865 add. 1: the write may already be applied on the
            // server (response lost after apply) — and the metadata
            // read above just refreshed the cache with pre-write
            // state, so dropping it here matters doubly.
            this.invalidateGroupMetadata(jid);
            throw error;
        }
        this.invalidateGroupMetadata(jid);
        this.bus?.emit('groups.update', { groups: [{ id, ...(description !== undefined ? { description } : {}) }] });
    }
    async participantsUpdate(jid, participants, action) {
        // HB-1004 (+ add. 30): snapshot the caller's array once, at
        // the head. Validation used to run over the live array and
        // each batch was sliced from it after the previous batch's
        // await, so a mutation mid-flight sent unvalidated elements
        // (or silently dropped validated ones), and an element
        // getter could flip between validation and the wire.
        const participantList = Array.isArray(participants) ? [...participants] : participants;
        if (!Array.isArray(participantList) || participantList.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'participantsUpdate requires at least one participant', {});
        }
        // HB-852 (+ add. 1): an element that is not a non-empty
        // string used to go out as a <participant> whose jid the
        // encoder dropped (or an empty jid verbatim); the guarded
        // response side then produced no outcome for it, so the
        // call resolved as if the participant had been processed —
        // and a batch of only such elements still emitted a
        // group-participants.update naming nobody. Validate the
        // whole list before any stanza is sent.
        for (const participant of participantList) {
            // HB-851 addendum 3: whitespace-only is not a jid.
            // HB-1018 add. 14: whitespace anywhere in an identifier
            // names nobody either — it departed verbatim.
            if (!(0, iq_js_1.isCleanIdentifier)(participant)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'participantsUpdate participants must be non-empty string jids', {});
            }
        }
        // HB-954: the action was never guarded — it is used verbatim
        // as the stanza tag and as the response lookup key, so an
        // unrecorded string ('bogus', a typo) departed as a stanza
        // tag and resolved as if applied. Only the four recorded
        // actions may depart (the communityParticipantsUpdate shape).
        if (action !== 'add' && action !== 'remove' && action !== 'promote' && action !== 'demote') {
            throw new errors_js_1.KernelError('service/invalid-request', "participantsUpdate action must be 'add', 'remove', 'promote' or 'demote'", {});
        }
        // HB-871: the per-batch emit below carries the normalized id
        // (see updateSubject) — the wire and the cache use that form.
        const id = normalizeGroupId(jid);
        // One stanza carries at most MAX_PARTICIPANTS participants: send
        // a larger list as successive stanzas, merge the outcomes, and
        // emit one update per batch that actually reached the server, so
        // no requested participant is silently dropped.
        const outcomes = [];
        try {
            for (let offset = 0; offset < participantList.length; offset += MAX_PARTICIPANTS) {
                const batch = participantList.slice(offset, offset + MAX_PARTICIPANTS);
                const result = await this.groupQuery(jid, 'set', [
                    {
                        tag: action,
                        attrs: {},
                        content: batch.map((participant) => ({ tag: 'participant', attrs: { jid: participant } }))
                    }
                ]);
                const node = (0, iq_js_1.childOf)(result, action);
                if (!node) {
                    throw new errors_js_1.KernelError('groups/invalid-response', `participants update response carried no <${action}> node`, { action });
                }
                // An entry without a jid names no participant, so it earns no
                // outcome at all — reporting it with the default '200' would
                // fabricate a success the server never stated.
                const batchOutcomes = [];
                // HB-982: the response side is capped like every sibling
                // parser (parseGroupNode) — an anomalous response naming
                // far more participants than were requested must not
                // grow the outcomes or the emit without bound.
                // HB-1007: an outcome naming a jid this batch never
                // requested was accepted and, at status '200', emitted
                // as applied. Only requested jids earn outcomes; a
                // bare requested id matches its full-jid answer form.
                const requested = new Set(batch);
                const requestedBare = new Set(batch.filter((entry) => !entry.includes('@')));
                // HB-1007 addendum 2: a bare requested id matched an
                // answer on ANY domain ('6281@newsletter' was
                // accepted and emitted applied), and conflicting
                // duplicate outcomes for one jid were both kept.
                // Bare answers count only on participant domains,
                // and the first outcome per jid wins.
                const seenOutcomeJids = new Set();
                for (const entry of (0, iq_js_1.childrenNamed)(node, 'participant', MAX_PARTICIPANTS)) {
                    const entryJid = (0, iq_js_1.attrOf)(entry, 'jid');
                    if (!entryJid || seenOutcomeJids.has(entryJid)) {
                        continue;
                    }
                    const bareMatch = (entryJid.endsWith('@s.whatsapp.net') || entryJid.endsWith('@lid')) &&
                        requestedBare.has(entryJid.split('@')[0] ?? '');
                    if (!requested.has(entryJid) && !bareMatch) {
                        continue;
                    }
                    seenOutcomeJids.add(entryJid);
                    batchOutcomes.push({ jid: entryJid, status: (0, iq_js_1.attrOf)(entry, 'error') ?? '200' });
                }
                outcomes.push(...batchOutcomes);
                // HB-852 add. 1, layered with the element guard above
                // (mirroring HB-682 add. 1 on the inbound side): a batch
                // the server answered without naming any participant
                // changed nobody, so it earns no update event.
                // HB-852 add. 2: the event names only the participants
                // the server actually applied (status '200') — an
                // entry the server rejected (403/404/...) is recorded
                // in the outcomes, but naming it in the update would
                // claim a roster change that never happened, and the
                // event shape carries no status for a listener to
                // tell the difference. A batch where nothing was
                // applied earns no event at all, like the empty batch
                // of add. 1.
                const applied = batchOutcomes.filter((entry) => entry.status === '200');
                if (applied.length > 0) {
                    this.bus?.emit('group-participants.update', {
                        id,
                        participants: applied.map((entry) => entry.jid),
                        action
                    });
                }
            }
        }
        catch (error) {
            // HB-866: the batches before the failure DID reach the
            // server (their events already went out), so the cached
            // metadata is stale the moment this throws — drop it, and
            // let the outcomes those batches earned ride the error's
            // context instead of vanishing with the throw.
            this.invalidateGroupMetadata(jid);
            if (outcomes.length > 0 && error instanceof errors_js_1.KernelError) {
                throw new errors_js_1.KernelError(error.code, error.message, { ...(error.context ?? {}), partialOutcomes: [...outcomes] });
            }
            if (outcomes.length > 0) {
                // HB-866 add. 1: a NON-KernelError failure (a raw
                // host/transport error the port passed through
                // verbatim) used to bypass the wrap above, so the
                // successful batches' outcomes vanished with the
                // raw rethrow. Wrap it with the same context, the
                // original message verbatim.
                throw new errors_js_1.KernelError('groups/participants-update-failed', error instanceof Error ? error.message : String(error), {
                    partialOutcomes: [...outcomes]
                });
            }
            throw error;
        }
        this.invalidateGroupMetadata(jid);
        return outcomes;
    }
    async inviteCode(jid) {
        const result = await this.groupQuery(jid, 'get', [{ tag: 'invite', attrs: {} }]);
        const code = nonBlankId((0, iq_js_1.attrOf)((0, iq_js_1.childOf)(result, 'invite'), 'code'));
        if (!code) {
            throw new errors_js_1.KernelError('groups/invalid-response', 'invite response carried no code', {});
        }
        return code;
    }
    async revokeInviteCode(jid) {
        const result = await this.groupQuery(jid, 'set', [{ tag: 'invite', attrs: {} }]);
        const code = nonBlankId((0, iq_js_1.attrOf)((0, iq_js_1.childOf)(result, 'invite'), 'code'));
        if (!code) {
            throw new errors_js_1.KernelError('groups/invalid-response', 'revoke invite response carried no code', {});
        }
        return code;
    }
    /**
     * HB-939: the invite code rides as a stanza attribute — a
     * non-string code used to be dropped by the encoder in
     * silence, so the invite departed with no code at all and the
     * caller learned about it only as a server error or timeout.
     * Refuse a non-string or empty code at the boundary of every
     * invite method, before any query is sent (the HB-765 guard
     * shape, mirroring the HB-849 choke-point discipline).
     */
    assertInviteCode(code) {
        // HB-851 addendum 3: a whitespace-only code names no invite.
        // HB-1018 add. 14: whitespace anywhere in the code neither.
        if (!(0, iq_js_1.isCleanIdentifier)(code)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'an invite code must be a non-empty string', {});
        }
    }
    async acceptInvite(code) {
        this.assertInviteCode(code);
        const result = await this.groupServerQuery('set', [{ tag: 'invite', attrs: { code } }]);
        const joined = nonBlankId((0, iq_js_1.attrOf)((0, iq_js_1.childOf)(result, 'group'), 'jid'));
        if (!joined) {
            // HB-883: the invite was already consumed by the query
            // above, so on the server this account has joined — a
            // bare parse error would leave the host unable to name
            // the group it now belongs to. The error carries the
            // spent invite code and the recovery route (reconcile
            // via fetchAllParticipating against the pre-join set)
            // instead of empty context.
            throw new errors_js_1.KernelError('groups/invalid-response', 'accept invite response carried no group jid; the join may already have taken effect on the server', { inviteCode: code, recovery: 'fetchAllParticipating' });
        }
        return joined;
    }
    async acceptInviteWithStatus(code) {
        this.assertInviteCode(code);
        const result = await this.groupServerQuery('set', [{ tag: 'invite', attrs: { code } }]);
        const groupNode = (0, iq_js_1.childOf)(result, 'group');
        if (groupNode) {
            const joined = { status: 'joined' };
            const rawJid = (0, iq_js_1.attrOf)(groupNode, 'jid');
            const jid = nonBlankId(rawJid);
            // HB-1018 add. 14: a present-but-blank jid is a malformed
            // success, not an absent one — fall through to the
            // recovery error below instead of returning ' ' as fact.
            if (rawJid === undefined || jid !== undefined) {
                if (jid !== undefined) {
                    joined.jid = jid;
                }
                return joined;
            }
        }
        const approvalNode = (0, iq_js_1.childOf)(result, 'membership_approval_request');
        if (approvalNode) {
            const pending = { status: 'pending' };
            const rawJid = (0, iq_js_1.attrOf)(approvalNode, 'jid');
            const jid = nonBlankId(rawJid);
            if (rawJid === undefined || jid !== undefined) {
                if (jid !== undefined) {
                    pending.jid = jid;
                }
                return pending;
            }
        }
        // HB-921: the invite was already consumed by the query above
        // (the HB-883 mechanism), so a malformed response leaves the
        // caller not knowing whether the join took effect, is
        // pending, or failed — carry the spent code and the recovery
        // route in the error context, exactly as acceptInvite does.
        throw new errors_js_1.KernelError('groups/invalid-response', 'accept invite response carried neither a group nor an approval request node', { inviteCode: code, recovery: 'fetchAllParticipating' });
    }
    async getInviteInfo(code) {
        this.assertInviteCode(code);
        const result = await this.groupServerQuery('get', [{ tag: 'invite', attrs: { code } }]);
        return parseMetadataResponse(result);
    }
    async settingUpdate(jid, setting) {
        // HB-729: a wrong-typed truthy/falsy value used to coerce into the
        // opposite wire value ('false' -> announcement, 0 -> unlocked).
        // Refuse it at the boundary instead of sending a command that
        // contradicts the caller's intent.
        if (typeof setting !== 'object' || setting === null) {
            throw new errors_js_1.KernelError('service/invalid-request', 'group settingUpdate requires a setting object', {});
        }
        // HB-1004 add. 16: snapshot each field exactly once.
        // Validation, the empty check, the wire tag and the emit
        // used to re-read the caller's object, so a getter flipping
        // after validation reversed the command (announce false
        // departed as 'announcement') and emitted the flipped value.
        const announce = setting.announce;
        const restrict = setting.restrict;
        const memberAddMode = setting.memberAddMode;
        if (announce !== undefined && typeof announce !== 'boolean') {
            throw new errors_js_1.KernelError('service/invalid-request', 'group settingUpdate announce must be a boolean when present', {});
        }
        if (restrict !== undefined && typeof restrict !== 'boolean') {
            throw new errors_js_1.KernelError('service/invalid-request', 'group settingUpdate restrict must be a boolean when present', {});
        }
        // HB-751 add. 2: the setting used to have no memberAddMode key
        // at all, so a caller passing one alongside a valid setting got
        // a partial application with no signal — the announcement went
        // out, the member-add mode was silently dropped. Accept the
        // key with the same validation and wire shape as the dedicated
        // memberAddMode method below.
        if (memberAddMode !== undefined && memberAddMode !== 'admin' && memberAddMode !== 'all_member') {
            throw new errors_js_1.KernelError('service/invalid-request', "group settingUpdate memberAddMode must be 'admin' or 'all_member' when present", {});
        }
        // HB-729 add. 4: an empty setting (or one whose keys are all
        // undefined) used to resolve as a success while sending
        // nothing; refuse it like chatModify refuses an empty mod.
        if (announce === undefined && restrict === undefined && memberAddMode === undefined) {
            throw new errors_js_1.KernelError('service/invalid-request', 'group settingUpdate requires at least one defined setting', {});
        }
        // HB-871: the emit below carries the normalized id (see
        // updateSubject) — the wire and the cache use that form.
        const id = normalizeGroupId(jid);
        // HB-865 (+ add. 2): the two settings ride two separate
        // queries, and a write the server confirmed stays applied
        // even when the OTHER query fails afterwards. The applied
        // subset is therefore invalidated + emitted from the finally
        // block: a half-applied settingUpdate no longer leaves a
        // stale cache and a silent bus behind, and the caller can
        // tell "nothing applied" (no event) from "half applied"
        // (an event naming only the applied key).
        const applied = {};
        let attempted = false;
        try {
            if (announce !== undefined) {
                attempted = true;
                await this.groupQuery(jid, 'set', [{ tag: announce ? 'announcement' : 'not_announcement', attrs: {} }]);
                applied.announce = announce;
            }
            if (restrict !== undefined) {
                attempted = true;
                await this.groupQuery(jid, 'set', [{ tag: restrict ? 'locked' : 'unlocked', attrs: {} }]);
                applied.restrict = restrict;
            }
            if (memberAddMode !== undefined) {
                attempted = true;
                await this.groupQuery(jid, 'set', [
                    {
                        tag: 'member_add_mode',
                        attrs: {},
                        content: memberAddMode === 'all_member' ? 'all_member_add' : 'admin_add'
                    }
                ]);
                applied.memberAddMode = memberAddMode;
            }
        }
        finally {
            if (attempted) {
                this.invalidateGroupMetadata(jid);
            }
            if (applied.announce !== undefined || applied.restrict !== undefined || applied.memberAddMode !== undefined) {
                this.bus?.emit('groups.update', {
                    groups: [
                        {
                            id,
                            ...(applied.announce !== undefined ? { announce: applied.announce } : {}),
                            ...(applied.restrict !== undefined ? { restrict: applied.restrict } : {}),
                            ...(applied.memberAddMode !== undefined ? { memberAddMode: applied.memberAddMode } : {})
                        }
                    ]
                });
            }
        }
    }
    async toggleEphemeral(jid, durationSeconds) {
        // HB-727: sanitizeInt used to collapse every invalid input to 0,
        // which silently DISABLED disappearing messages (NaN, negatives,
        // Infinity and wrong-typed values all sent [not_ephemeral]), and
        // an unbounded value produced an expiration of ~285,000 years.
        // Like the HB-707 mute guard, refuse invalid input at the
        // boundary instead: 0 (disable) up to the 90-day server maximum.
        if (typeof durationSeconds !== 'number' ||
            !Number.isSafeInteger(durationSeconds) ||
            durationSeconds < 0 ||
            durationSeconds > MAX_EPHEMERAL_DURATION_SECONDS) {
            throw new errors_js_1.KernelError('service/invalid-request', `toggleEphemeral durationSeconds must be a safe integer between 0 and ${MAX_EPHEMERAL_DURATION_SECONDS}`, {});
        }
        const duration = durationSeconds;
        const child = duration > 0 ? { tag: 'ephemeral', attrs: { expiration: String(duration) } } : { tag: 'not_ephemeral', attrs: {} };
        // HB-871: the emit below carries the normalized id (see
        // updateSubject) — the wire and the cache use that form.
        const id = normalizeGroupId(jid);
        try {
            await this.groupQuery(jid, 'set', [child]);
        }
        catch (error) {
            // HB-865 add. 1: the write may already be applied on the
            // server (response lost after apply) — drop the cached
            // metadata before the error propagates.
            this.invalidateGroupMetadata(jid);
            throw error;
        }
        this.invalidateGroupMetadata(jid);
        this.bus?.emit('groups.update', { groups: [{ id, ephemeralDuration: duration }] });
    }
    async joinApprovalMode(jid, on) {
        // HB-729: a truthy non-boolean ('false') used to send state "on".
        if (typeof on !== 'boolean') {
            throw new errors_js_1.KernelError('service/invalid-request', 'joinApprovalMode on must be a boolean', {});
        }
        // HB-871: the emit below carries the normalized id (see
        // updateSubject) — the wire and the cache use that form.
        const id = normalizeGroupId(jid);
        try {
            await this.groupQuery(jid, 'set', [
                {
                    tag: 'membership_approval_mode',
                    attrs: {},
                    content: [{ tag: 'group_join', attrs: { state: on ? 'on' : 'off' } }]
                }
            ]);
        }
        catch (error) {
            // HB-865 add. 1: the write may already be applied on the
            // server (response lost after apply) — drop the cached
            // metadata before the error propagates.
            this.invalidateGroupMetadata(jid);
            throw error;
        }
        this.invalidateGroupMetadata(jid);
        this.bus?.emit('groups.update', { groups: [{ id, joinApprovalMode: on }] });
    }
    async memberAddMode(jid, mode) {
        // HB-729: any unrecorded mode used to fall through to 'admin_add'.
        if (mode !== 'admin' && mode !== 'all_member') {
            throw new errors_js_1.KernelError('service/invalid-request', "memberAddMode mode must be 'admin' or 'all_member'", {});
        }
        // HB-871: the emit below carries the normalized id (see
        // updateSubject) — the wire and the cache use that form.
        const id = normalizeGroupId(jid);
        try {
            await this.groupQuery(jid, 'set', [
                { tag: 'member_add_mode', attrs: {}, content: mode === 'all_member' ? 'all_member_add' : 'admin_add' }
            ]);
        }
        catch (error) {
            // HB-865 add. 1: the write may already be applied on the
            // server (response lost after apply) — drop the cached
            // metadata before the error propagates.
            this.invalidateGroupMetadata(jid);
            throw error;
        }
        this.invalidateGroupMetadata(jid);
        this.bus?.emit('groups.update', { groups: [{ id, memberAddMode: mode }] });
    }
    async fetchAllParticipating() {
        // HB-795 add. 1: snapshot the fetch tickets as the bulk
        // query is sent. A ticket already in this snapshot belongs
        // to a single fetch that started before the query, so the
        // bulk result is newer than it; a ticket created after the
        // snapshot belongs to a fetch that started after the query
        // was sent and reflects server state at least as new, so
        // the bulk pass must not delete it (see the loop below).
        const ticketsAtSend = new Map(this.metadataFetchTicket);
        // HB-795 add. 2: snapshot the cache write sequences alongside
        // the tickets. A single fetch that starts after the bulk query
        // was sent can resolve first with newer data; its cache write
        // moves this key's sequence, so the bulk pass arriving later
        // can tell its record is older and must not overwrite the
        // fresher entry (see the loop below).
        const seqAtSend = new Map(this.metadataCacheSeq);
        const result = await this.iq.queryIq({
            to: iq_js_1.GROUP_SERVER_JID,
            xmlns: 'w:g2',
            type: 'get',
            child: {
                tag: 'participating',
                attrs: {},
                content: [
                    { tag: 'participants', attrs: {} },
                    { tag: 'description', attrs: {} }
                ]
            }
        });
        const groupsNode = (0, iq_js_1.childOf)(result, 'groups');
        if (!groupsNode) {
            throw new errors_js_1.KernelError('groups/invalid-response', 'participating response carried no groups node', {});
        }
        const data = {};
        // HB-795 add. 6: records the seq guard below proves stale are
        // kept out of the bulk emit as well as the cache — a host
        // merging the emit into its store must not regress a newer
        // value it already applied from a notification.
        const staleIds = new Set();
        // HB-795 add. 7: a duplicated id inside one bulk response
        // used to stale itself — the first copy's cache write moved
        // the sequence, so the second copy read as stale, was
        // filtered from the emit, yet still won the return value:
        // return, cache and emit gave three answers. The first
        // copy of an id wins everywhere; later duplicates are
        // skipped before they can touch any of the three.
        const seenIds = new Set();
        // HB-982 addendum 10: one total participant budget for the
        // whole bulk pass (return + cache copy + emit copy).
        let participantBudget = MAX_TOTAL_PARTICIPANTS;
        for (const groupNode of (0, iq_js_1.childrenNamed)(groupsNode, 'group', MAX_PARTICIPATING_GROUPS)) {
            try {
                // A duplicate id is skipped before parsing, so it
                // cannot spend the shared budget either.
                const rawId = (0, iq_js_1.attrOf)(groupNode, 'id');
                if (!rawId || seenIds.has(normalizeGroupId(rawId, 'groups/invalid-response'))) {
                    continue;
                }
                const meta = (0, exports.parseGroupNode)(groupNode, participantBudget);
                participantBudget -= meta.participants.length;
                seenIds.add(meta.id);
                data[meta.id] = meta;
                // HB-795: this bulk result is newer than a single
                // fetch that was already in flight when the bulk
                // query was sent, so that fetch must not overwrite
                // it when it resolves — retire its ticket. A ticket
                // created after the query was sent (HB-795 add. 1)
                // belongs to the newer fetch and is left alone: it
                // keeps its right to write the cache when it
                // resolves.
                const sentTicket = ticketsAtSend.get(meta.id);
                if (sentTicket !== undefined && this.metadataFetchTicket.get(meta.id) === sentTicket) {
                    this.metadataFetchTicket.delete(meta.id);
                }
                // HB-795 add. 2: the bulk record is only as new as the
                // query that produced it. When a newer single fetch —
                // or a groups.update merge (HB-912), or an
                // invalidation — moved this key's write sequence after
                // the bulk query was sent, the bulk record is older
                // than the cached entry and must not overwrite it.
                // HB-795 add. 6: the emit below must skip it too —
                // carrying the stale record to hosts regressed the
                // newer value in any host store merging the emit.
                if (this.metadataCacheSeq.get(meta.id) !== seqAtSend.get(meta.id)) {
                    staleIds.add(meta.id);
                    continue;
                }
                // HB-794: the cache holds a copy, not the object handed
                // back to the caller and emitted on the bus.
                this.cacheMetadata((0, exports.copyGroupMetadata)(meta));
            }
            catch {
                // One malformed group node must not kill the whole fetch.
                continue;
            }
        }
        // HB-1004 add. 49: emit copies so a listener cannot poison
        // the records this caller receives (the cache already holds
        // its own copies).
        this.bus?.emit('groups.update', {
            groups: Object.values(data)
                .filter((meta) => !staleIds.has(meta.id))
                .map(exports.copyGroupMetadata)
        });
        return data;
    }
}
exports.GroupsService = GroupsService;
//# sourceMappingURL=groups.js.map