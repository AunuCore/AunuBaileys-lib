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
exports.GroupsService = exports.parseGroupNode = exports.GROUP_BOT_PRODUCTS = void 0;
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
/** Cap on groups taken from one participating-groups result (invariant A: every collection is bounded). */
const MAX_PARTICIPATING_GROUPS = 2048;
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
const normalizeGroupId = (id) => {
    if (typeof id !== 'string') {
        throw new errors_js_1.KernelError('service/invalid-request', 'a group id must be a string', {});
    }
    return id.includes('@') ? id : `${id}@g.us`;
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
    if (typeof value !== 'number' && typeof value !== 'string') {
        return undefined;
    }
    if (typeof value === 'string' && value.trim().length === 0) {
        return undefined;
    }
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
        return undefined;
    }
    return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(parsed));
};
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
        key: node.content
    };
};
/** Parse one <group> node into metadata; throws a structured error when malformed. */
const parseGroupNode = (group) => {
    if (!group) {
        throw new errors_js_1.KernelError('groups/invalid-response', 'group response carried no group node', {});
    }
    const rawId = (0, iq_js_1.attrOf)(group, 'id');
    if (!rawId) {
        throw new errors_js_1.KernelError('groups/invalid-response', 'group node carried no id', {});
    }
    const id = normalizeGroupId(rawId);
    const descNode = (0, iq_js_1.childOf)(group, 'description');
    const participants = [];
    for (const entry of (0, iq_js_1.childrenNamed)(group, 'participant').slice(0, MAX_PARTICIPANTS)) {
        const participantId = (0, iq_js_1.participantIdOf)(entry);
        if (!participantId) {
            continue;
        }
        const participant = { id: participantId };
        const admin = (0, iq_js_1.attrOf)(entry, 'type');
        if (admin !== undefined) {
            participant.admin = admin;
        }
        const phoneNumber = (0, iq_js_1.attrOf)(entry, 'phone_number');
        if (phoneNumber !== undefined) {
            participant.phoneNumber = phoneNumber;
        }
        const lid = (0, iq_js_1.attrOf)(entry, 'lid');
        if (lid !== undefined) {
            participant.lid = lid;
        }
        const botProduct = (0, iq_js_1.attrOf)(entry, 'bot_product');
        if (botProduct !== undefined && GROUP_BOT_PRODUCT_SET.has(botProduct)) {
            participant.botProduct = botProduct;
        }
        participants.push(participant);
    }
    const metadata = {
        id,
        subject: (0, iq_js_1.attrOf)(group, 'subject') ?? '',
        size: (0, iq_js_1.attrOf)(group, 'size') !== undefined ? (0, iq_js_1.sanitizeInt)((0, iq_js_1.attrOf)(group, 'size'), participants.length) : participants.length,
        participants,
        announce: (0, iq_js_1.childOf)(group, 'announcement') !== undefined,
        restrict: (0, iq_js_1.childOf)(group, 'locked') !== undefined,
        joinApprovalMode: (0, iq_js_1.childOf)(group, 'membership_approval_mode') !== undefined,
        memberAddMode: (0, iq_js_1.textOf)((0, iq_js_1.childOf)(group, 'member_add_mode')) === 'all_member_add' ? 'all_member' : 'admin',
        isCommunity: (0, iq_js_1.childOf)(group, 'parent') !== undefined
    };
    const owner = (0, iq_js_1.attrOf)(group, 'creator');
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
    const ephemeral = (0, iq_js_1.attrOf)((0, iq_js_1.childOf)(group, 'ephemeral'), 'expiration');
    if (ephemeral !== undefined) {
        // HB-897: same collapse as creation — a garbage expiration
        // used to surface as a fabricated "ephemeral off" (0).
        const parsed = strictNonNegativeInt(ephemeral);
        if (parsed !== undefined) {
            metadata.ephemeralDuration = parsed;
        }
    }
    if (descNode) {
        const description = (0, iq_js_1.textOf)((0, iq_js_1.childOf)(descNode, 'body'));
        if (description !== undefined) {
            metadata.description = description;
        }
        const descriptionId = (0, iq_js_1.attrOf)(descNode, 'id');
        if (descriptionId !== undefined) {
            metadata.descriptionId = descriptionId;
        }
    }
    const linkedParent = (0, iq_js_1.attrOf)((0, iq_js_1.childOf)(group, 'linked_parent'), 'jid');
    if (linkedParent !== undefined) {
        metadata.linkedParent = linkedParent;
    }
    // D-1722-A: the recorded `<encryption_keys>` child replaces the
    // removed `light_e2ee` node. The group encryption key is the
    // required child — an `<encryption_keys>` node without a usable
    // one carries no recorded key material and surfaces nothing.
    const encryptionKeysNode = (0, iq_js_1.childOf)(group, 'encryption_keys');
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
        // HB-912: inbound group notifications change the group's
        // state on the server while the cached metadata keeps serving
        // the pre-notification values. Merge each partial update into
        // the cached entry (see mergeGroupUpdate). The subscription is
        // owned by this service and removed by dispose().
        this.unsubscribeGroupsUpdate = this.bus?.on('groups.update', (payload) => {
            for (const update of payload.groups) {
                this.mergeGroupUpdate(update);
            }
        });
        // HB-912 add. 1: a w:gp2 add/remove notification changes the
        // group's roster on the server while the cached metadata keeps
        // serving the pre-notification roster and size. The roster is
        // only ever read from a full fetch, so the cached entry is
        // dropped — the next read refetches fresh — instead of merging
        // the partial participant list (a partial list must never
        // overwrite the full roster, and the merge path's early return
        // protects exactly that, HB-795 add. 2). Dropping the entry
        // also drops its write sequence, so a bulk result sent before
        // the notification cannot repopulate it. The subscription is
        // owned by this service and removed by dispose().
        this.unsubscribeGroupParticipantsUpdate = this.bus?.on('group-participants.update', (payload) => {
            if (typeof payload.id === 'string') {
                this.invalidateGroupMetadata(payload.id);
            }
        });
    }
    start() { }
    dispose() {
        this.unsubscribeGroupsUpdate?.();
        this.unsubscribeGroupParticipantsUpdate?.();
        this.metadataCache.clear();
        this.metadataInFlight.clear();
        this.metadataFetchTicket.clear();
        this.metadataCacheSeq.clear();
    }
    /** D-1703-C: drop one cached metadata entry, or the whole cache when no jid is given. */
    invalidateGroupMetadata(jid) {
        if (jid === undefined) {
            this.metadataCache.clear();
            this.metadataCacheSeq.clear();
            // HB-795 add. 3: retiring the tickets is what stops a
            // fetch that was already in flight from writing its
            // stale snapshot back over the invalidation when it
            // resolves — the fetch keeps its own result for its
            // caller, it only loses the right to write the cache.
            // A later fetch mints a fresh ticket and writes as
            // usual, so the retirement is not permanent.
            this.metadataFetchTicket.clear();
            return;
        }
        const key = normalizeGroupId(jid);
        this.metadataCache.delete(key);
        // HB-795 add. 2: dropping the sequence marks the key changed —
        // a bulk result snapshotted before this invalidation sees the
        // sequence gone and must not repopulate the entry.
        this.metadataCacheSeq.delete(key);
        // HB-795 add. 3: same generation move for the single-fetch
        // write path, which consults only the ticket (see
        // getGroupMetadata) — without it the in-flight fetch
        // resurrects the dropped entry when it resolves.
        this.metadataFetchTicket.delete(key);
    }
    cacheMetadata(metadata) {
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
        if (Array.isArray(record.participants)) {
            return;
        }
        const id = typeof record.id === 'string' ? record.id : undefined;
        if (id === undefined) {
            return;
        }
        const cached = this.metadataCache.get(normalizeGroupId(id));
        if (cached === undefined) {
            return;
        }
        if (typeof record.subject === 'string') {
            cached.subject = record.subject;
        }
        if (typeof record.description === 'string') {
            cached.description = record.description;
        }
        if (typeof record.descriptionId === 'string') {
            cached.descriptionId = record.descriptionId;
        }
        if (typeof record.announce === 'boolean') {
            cached.announce = record.announce;
        }
        if (typeof record.restrict === 'boolean') {
            cached.restrict = record.restrict;
        }
        if (typeof record.joinApprovalMode === 'boolean') {
            cached.joinApprovalMode = record.joinApprovalMode;
        }
        if (typeof record.ephemeralDuration === 'number') {
            cached.ephemeralDuration = record.ephemeralDuration;
        }
        if (record.memberAddMode === 'admin' || record.memberAddMode === 'all_member') {
            cached.memberAddMode = record.memberAddMode;
        }
        // HB-795 add. 3: the merge is a post-send server event, so it
        // is newer than any in-flight single fetch's snapshot — the
        // fetch must not overwrite the merged entry when it resolves.
        // Retire its ticket the same way an invalidation does (the
        // fetch keeps its own result for its caller); a later fetch
        // mints a fresh ticket and writes as usual.
        this.metadataFetchTicket.delete(cached.id);
        this.metadataCacheSeq.set(cached.id, (this.metadataCacheSeq.get(cached.id) ?? 0) + 1);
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
    async getGroupMetadata(jid, options) {
        // HB-793: the cache is keyed by the normalized id parseGroupNode
        // produces, so lookups, coalescing and the query itself must use
        // that form — a bare caller id otherwise never hits the cache.
        const key = normalizeGroupId(jid);
        if (options?.fresh !== true) {
            const cached = this.metadataCache.get(key);
            if (cached !== undefined) {
                // LRU touch: a hit makes the entry the most recent.
                this.metadataCache.delete(key);
                this.metadataCache.set(key, cached);
                return copyGroupMetadata(cached);
            }
            const inFlight = this.metadataInFlight.get(key);
            if (inFlight !== undefined) {
                return inFlight.then((metadata) => copyGroupMetadata(metadata));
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
            if (this.metadataFetchTicket.get(key) === ticket) {
                this.cacheMetadata(metadata);
            }
            return metadata;
        })();
        if (options?.fresh !== true) {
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
        return fetch.then((metadata) => copyGroupMetadata(metadata));
    }
    async createGroup(subject, participants) {
        // HB-805: a non-string subject used to be dropped by the
        // encoder, so the group was created without the requested
        // subject while the call resolved as a success.
        if (typeof subject !== 'string' || subject.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'createGroup requires a non-empty string subject', {});
        }
        // HB-803: a non-array participants value (a string or number
        // carries a length too) used to pass the cap check below and
        // then throw a raw TypeError from .map; a null value threw
        // on the length read itself.
        if (!Array.isArray(participants)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'createGroup requires an array of participant jids', {});
        }
        // HB-851 (+ add. 1): an element that is not a non-empty
        // string used to go out as a <participant> whose jid the
        // encoder dropped (or an empty jid verbatim), so the group
        // was created without that member while the call resolved.
        for (const participant of participants) {
            if (typeof participant !== 'string' || participant.length === 0) {
                throw new errors_js_1.KernelError('service/invalid-request', 'createGroup participants must be non-empty string jids', {});
            }
        }
        // A create is a single stanza that makes a single group, so an
        // oversize participant list cannot be batched the way list-shaped
        // calls are: splitting it would create several groups, or one
        // group silently missing members. Refuse it loudly instead.
        if (participants.length > MAX_PARTICIPANTS) {
            throw new errors_js_1.KernelError('service/invalid-request', `createGroup accepts at most ${MAX_PARTICIPANTS} participants per group, got ${participants.length}`, { count: participants.length, max: MAX_PARTICIPANTS });
        }
        const result = await this.groupQuery(iq_js_1.GROUP_SERVER_JID, 'set', [
            {
                tag: 'create',
                attrs: { subject, key: newKey() },
                content: participants.map((jid) => ({ tag: 'participant', attrs: { jid } }))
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
                participants: [...participants],
                recovery: 'fetchAllParticipating',
                parseError: error instanceof Error ? error.message : String(error)
            });
        }
        // HB-794: the cache holds a copy — the returned/emitted object
        // stays reachable by the host and its listeners.
        this.cacheMetadata(copyGroupMetadata(metadata));
        this.bus?.emit('groups.upsert', { groups: [metadata] });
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
            await this.groupQuery(iq_js_1.GROUP_SERVER_JID, 'set', [{ tag: 'leave', attrs: {}, content: [{ tag: 'group', attrs: { id } }] }]);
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
        if (typeof subject !== 'string' || subject.length === 0) {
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
        const metadata = await this.getGroupMetadata(jid);
        const prev = metadata.descriptionId;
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
        if (!Array.isArray(participants) || participants.length === 0) {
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
        for (const participant of participants) {
            if (typeof participant !== 'string' || participant.length === 0) {
                throw new errors_js_1.KernelError('service/invalid-request', 'participantsUpdate participants must be non-empty string jids', {});
            }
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
            for (let offset = 0; offset < participants.length; offset += MAX_PARTICIPANTS) {
                const batch = participants.slice(offset, offset + MAX_PARTICIPANTS);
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
                for (const entry of (0, iq_js_1.childrenNamed)(node, 'participant')) {
                    const entryJid = (0, iq_js_1.attrOf)(entry, 'jid');
                    if (!entryJid) {
                        continue;
                    }
                    batchOutcomes.push({ jid: entryJid, status: (0, iq_js_1.attrOf)(entry, 'error') ?? '200' });
                }
                outcomes.push(...batchOutcomes);
                // HB-852 add. 1, layered with the element guard above
                // (mirroring HB-682 add. 1 on the inbound side): a batch
                // the server answered without naming any participant
                // changed nobody, so it earns no update event.
                if (batchOutcomes.length > 0) {
                    this.bus?.emit('group-participants.update', {
                        id,
                        participants: batchOutcomes.map((entry) => entry.jid),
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
            throw error;
        }
        this.invalidateGroupMetadata(jid);
        return outcomes;
    }
    async inviteCode(jid) {
        const result = await this.groupQuery(jid, 'get', [{ tag: 'invite', attrs: {} }]);
        const code = (0, iq_js_1.attrOf)((0, iq_js_1.childOf)(result, 'invite'), 'code');
        if (!code) {
            throw new errors_js_1.KernelError('groups/invalid-response', 'invite response carried no code', {});
        }
        return code;
    }
    async revokeInviteCode(jid) {
        const result = await this.groupQuery(jid, 'set', [{ tag: 'invite', attrs: {} }]);
        const code = (0, iq_js_1.attrOf)((0, iq_js_1.childOf)(result, 'invite'), 'code');
        if (!code) {
            throw new errors_js_1.KernelError('groups/invalid-response', 'revoke invite response carried no code', {});
        }
        return code;
    }
    async acceptInvite(code) {
        const result = await this.groupQuery(iq_js_1.GROUP_SERVER_JID, 'set', [{ tag: 'invite', attrs: { code } }]);
        const joined = (0, iq_js_1.attrOf)((0, iq_js_1.childOf)(result, 'group'), 'jid');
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
        const result = await this.groupQuery(iq_js_1.GROUP_SERVER_JID, 'set', [{ tag: 'invite', attrs: { code } }]);
        const groupNode = (0, iq_js_1.childOf)(result, 'group');
        if (groupNode) {
            const joined = { status: 'joined' };
            const jid = (0, iq_js_1.attrOf)(groupNode, 'jid');
            if (jid !== undefined) {
                joined.jid = jid;
            }
            return joined;
        }
        const approvalNode = (0, iq_js_1.childOf)(result, 'membership_approval_request');
        if (approvalNode) {
            const pending = { status: 'pending' };
            const jid = (0, iq_js_1.attrOf)(approvalNode, 'jid');
            if (jid !== undefined) {
                pending.jid = jid;
            }
            return pending;
        }
        throw new errors_js_1.KernelError('groups/invalid-response', 'accept invite response carried neither a group nor an approval request node', {});
    }
    async getInviteInfo(code) {
        const result = await this.groupQuery(iq_js_1.GROUP_SERVER_JID, 'get', [{ tag: 'invite', attrs: { code } }]);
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
        if (setting.announce !== undefined && typeof setting.announce !== 'boolean') {
            throw new errors_js_1.KernelError('service/invalid-request', 'group settingUpdate announce must be a boolean when present', {});
        }
        if (setting.restrict !== undefined && typeof setting.restrict !== 'boolean') {
            throw new errors_js_1.KernelError('service/invalid-request', 'group settingUpdate restrict must be a boolean when present', {});
        }
        // HB-751 add. 2: the setting used to have no memberAddMode key
        // at all, so a caller passing one alongside a valid setting got
        // a partial application with no signal — the announcement went
        // out, the member-add mode was silently dropped. Accept the
        // key with the same validation and wire shape as the dedicated
        // memberAddMode method below.
        if (setting.memberAddMode !== undefined && setting.memberAddMode !== 'admin' && setting.memberAddMode !== 'all_member') {
            throw new errors_js_1.KernelError('service/invalid-request', "group settingUpdate memberAddMode must be 'admin' or 'all_member' when present", {});
        }
        // HB-729 add. 4: an empty setting (or one whose keys are all
        // undefined) used to resolve as a success while sending
        // nothing; refuse it like chatModify refuses an empty mod.
        if (setting.announce === undefined && setting.restrict === undefined && setting.memberAddMode === undefined) {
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
            if (setting.announce !== undefined) {
                attempted = true;
                await this.groupQuery(jid, 'set', [{ tag: setting.announce ? 'announcement' : 'not_announcement', attrs: {} }]);
                applied.announce = setting.announce;
            }
            if (setting.restrict !== undefined) {
                attempted = true;
                await this.groupQuery(jid, 'set', [{ tag: setting.restrict ? 'locked' : 'unlocked', attrs: {} }]);
                applied.restrict = setting.restrict;
            }
            if (setting.memberAddMode !== undefined) {
                attempted = true;
                await this.groupQuery(jid, 'set', [
                    {
                        tag: 'member_add_mode',
                        attrs: {},
                        content: setting.memberAddMode === 'all_member' ? 'all_member_add' : 'admin_add'
                    }
                ]);
                applied.memberAddMode = setting.memberAddMode;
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
        for (const groupNode of (0, iq_js_1.childrenNamed)(groupsNode, 'group').slice(0, MAX_PARTICIPATING_GROUPS)) {
            try {
                const meta = (0, exports.parseGroupNode)(groupNode);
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
                // The emit below still carries the bulk record to
                // hosts; only the cache write is skipped.
                if (this.metadataCacheSeq.get(meta.id) !== seqAtSend.get(meta.id)) {
                    continue;
                }
                // HB-794: the cache holds a copy, not the object handed
                // back to the caller and emitted on the bus.
                this.cacheMetadata(copyGroupMetadata(meta));
            }
            catch {
                // One malformed group node must not kill the whole fetch.
                continue;
            }
        }
        this.bus?.emit('groups.update', { groups: Object.values(data) });
        return data;
    }
}
exports.GroupsService = GroupsService;
//# sourceMappingURL=groups.js.map