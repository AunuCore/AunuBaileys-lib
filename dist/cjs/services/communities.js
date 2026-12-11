"use strict";
// Community domain service.
//
// Wire facts (namespace, stanza shapes, response layout) follow the
// recorded protocol facts for the 'w:g2' namespace. Communities ride
// the same namespace as groups but answer with a <community> payload
// node and a few community-only child tags (linked_parent,
// sub_groups, community_join), so the parsing and error policy mirror
// the group service: a response without the expected payload node is
// a structured error, and per-participant outcomes are read from the
// response stanza — a participant the server marks with an error
// attribute keeps that status, never a fabricated '200'.
Object.defineProperty(exports, "__esModule", { value: true });
exports.CommunitiesService = exports.parseCommunityNode = void 0;
const node_crypto_1 = require("node:crypto");
const errors_js_1 = require("../kernel/errors.js");
const groups_js_1 = require("./groups.js");
const iq_js_1 = require("./iq.js");
const MAX_PARTICIPANTS = 1024;
/** HB-982 addendum 10: one total participant budget per bulk pass (mirrors groups). */
const MAX_TOTAL_PARTICIPANTS = 65_536;
/** Cap on communities taken from one participating result (invariant A: every collection is bounded). */
const MAX_COMMUNITIES = 2048;
/** Cap on membership-approval requests read from one response. */
const MAX_APPROVAL_REQUESTS = 1024;
/** Longest disappearing-message duration the server offers (90 days), mirroring the group guard. */
const MAX_EPHEMERAL_DURATION_SECONDS = 7_776_000;
const newDescriptionId = () => (0, node_crypto_1.randomBytes)(6).toString('hex');
const newKey = () => (0, node_crypto_1.randomBytes)(10).toString('hex');
/**
 * One normalization for community/group ids: a bare id keys as the
 * full @g.us jid everywhere (mirrors the group choke point). A
 * non-string id is refused here with a structured error instead of
 * surfacing later as a raw TypeError.
 */
const normalizeId = (id, errorCode = 'service/invalid-request') => {
    if (typeof id !== 'string') {
        throw new errors_js_1.KernelError(errorCode, 'a community id must be a string', {});
    }
    // HB-849 add. 4: a whitespace-only id or the bare server
    // address ('@g.us') used to pass through as ' @g.us' / the
    // server address itself, so the query departed there and
    // resolved, and the wire parser fabricated the same id into
    // metadata. An id with no userpart, no domain, or any
    // whitespace names no community.
    // HB-1018 addendum 24 / HB-982 addendum 17: control bytes and overlong ids neither (shared predicate).
    if (!(0, iq_js_1.isCleanIdentifier)(id) || id.startsWith('@') || id.endsWith('@')) {
        throw new errors_js_1.KernelError(errorCode, 'a community id must carry a non-empty userpart', {});
    }
    // HB-849 addendum 5: mirror of the group choke point — a
    // qualified id is exactly one '@' on the g.us domain; a
    // wrong-domain or multi-@ id departed verbatim and resolved.
    if (id.includes('@')) {
        const parts = id.split('@');
        if (parts.length !== 2 || parts[1] !== 'g.us') {
            throw new errors_js_1.KernelError(errorCode, 'a community id must be a bare id or a @g.us jid', {});
        }
        return id;
    }
    return `${id}@g.us`;
};
const assertNonEmptyString = (value, what) => {
    // HB-851 addendum 2: whitespace-only names nothing (subject,
    // jid, code alike) — it departed verbatim and resolved.
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} must be a non-empty string`, {});
    }
    return value;
};
/**
 * HB-1018 add. 14: an identifier (jid, invite code) carrying
 * whitespace anywhere names nobody — the trim-only guard above
 * let '6281 @s.whatsapp.net' depart verbatim. Display text
 * (subjects) keeps the trim-empty guard; identifiers use this.
 */
const assertNonBlankId = (value, what) => {
    if (!(0, iq_js_1.isCleanIdentifier)(value)) {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} must be a non-empty string`, {});
    }
    return value;
};
/**
 * Validate a participant list before any stanza is sent: an element
 * that is not a non-empty string would otherwise go out as a
 * <participant> whose jid the encoder drops, so the call would
 * resolve as if that member had been processed. An oversize list is
 * refused loudly — one stanza makes one change, so splitting it
 * would silently change the operation's meaning.
 */
const assertParticipants = (participants, what) => {
    if (!Array.isArray(participants) || participants.length === 0) {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} requires at least one participant`, {});
    }
    // HB-982 addendum 9: cap on length BEFORE the snapshot spread
    // and per-element validation — a 100k-entry array used to be
    // copied and validated in full before the cap refused it.
    if (participants.length > MAX_PARTICIPANTS) {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} accepts at most ${MAX_PARTICIPANTS} participants per call, got ${participants.length}`, { count: participants.length, max: MAX_PARTICIPANTS });
    }
    // HB-1004 add. 30: snapshot the elements once, before
    // validation — callers used to map the live array onto the
    // wire after this check, so an element getter valid here
    // could depart as an empty or retargeted jid.
    const participantList = [...participants];
    for (const participant of participantList) {
        // HB-851 addendum 2: whitespace-only is not a jid.
        // HB-1018 add. 14: whitespace anywhere in an identifier neither.
        if (!(0, iq_js_1.isCleanIdentifier)(participant)) {
            throw new errors_js_1.KernelError('service/invalid-request', `${what} participants must be non-empty string jids`, {});
        }
    }
    return participantList;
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
 * Strict non-negative integer parse for server-supplied values that
 * are surfaced to the host as facts (mirrors the group parser): a
 * value that is not a finite non-negative number is rejected as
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
/** Parse one <community> node into metadata; throws a structured error when malformed. */
const parseCommunityNode = (community, participantBudget = MAX_PARTICIPANTS) => {
    if (!community) {
        throw new errors_js_1.KernelError('communities/invalid-response', 'community response carried no community node', {});
    }
    const rawId = (0, iq_js_1.attrOf)(community, 'id');
    if (!rawId) {
        throw new errors_js_1.KernelError('communities/invalid-response', 'community node carried no id', {});
    }
    const id = normalizeId(rawId, 'communities/invalid-response');
    // HB-982 addendum 8: single pass (mirrors parseGroupNode) —
    // bounded participants plus every first-of-tag node, instead of
    // a full rescan per childOf and a full filter before the slice.
    // HB-982 addendum 10: participantBudget shares a bulk total.
    const participantCap = Math.max(0, Math.min(MAX_PARTICIPANTS, Math.trunc(participantBudget) || 0));
    const firstByTag = new Map();
    const wantedTags = [
        'announcement',
        'locked',
        'membership_approval_mode',
        'parent',
        'default_sub_community',
        'linked_parent',
        'member_add_mode',
        'ephemeral',
        'description',
        'addressing_mode'
    ];
    const participants = [];
    let participantsSeen = 0;
    for (const { tag, node: entry } of (0, iq_js_1.iterateChildren)(community)) {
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
    // A size attribute that does not parse strictly is not a size
    // the server stated; fall back to the participant count, the
    // same fallback the group parser uses.
    // HB-897 add. 3: the strict helper rejects the
    // non-decimal-integer forms Number() used to accept (' ',
    // '0x10', '1.5'), so those fall back to the participant
    // count like any other unstated size.
    const size = strictNonNegativeInt((0, iq_js_1.attrOf)(community, 'size')) ?? participants.length;
    const metadata = {
        id,
        subject: nonBlankText((0, iq_js_1.attrOf)(community, 'subject')) ?? '',
        size,
        participants,
        announce: firstByTag.has('announcement'),
        restrict: firstByTag.has('locked'),
        joinApprovalMode: firstByTag.has('membership_approval_mode'),
        // A community node is marked by its <parent> child; a node
        // that instead names a default sub-community or a linked
        // parent is the same kind of node seen from the other side.
        isCommunity: firstByTag.has('parent') || firstByTag.has('default_sub_community') || firstByTag.has('linked_parent')
    };
    // Only the two recorded member_add_mode texts state a mode; an
    // absent child keeps the restrictive 'admin' default, and a
    // present-but-unrecorded text leaves the field unstated instead
    // of inventing one (mirrors the group parser).
    const memberAddText = (0, iq_js_1.textOf)(firstByTag.get('member_add_mode'));
    if (memberAddText === undefined || memberAddText === 'admin_add') {
        metadata.memberAddMode = 'admin';
    }
    else if (memberAddText === 'all_member_add') {
        metadata.memberAddMode = 'all_member';
    }
    const owner = nonBlankId((0, iq_js_1.attrOf)(community, 'creator'));
    if (owner !== undefined) {
        metadata.owner = owner;
    }
    const creation = (0, iq_js_1.attrOf)(community, 'creation');
    if (creation !== undefined) {
        const parsed = strictNonNegativeInt(creation);
        if (parsed !== undefined) {
            metadata.creation = parsed;
        }
    }
    const ephemeral = (0, iq_js_1.attrOf)(firstByTag.get('ephemeral'), 'expiration');
    if (ephemeral !== undefined) {
        const parsed = strictNonNegativeInt(ephemeral);
        // HB-912 add. 3: above the 90-day server maximum is not a
        // stated setting (mirrors the group parser cap).
        if (parsed !== undefined && parsed <= MAX_EPHEMERAL_DURATION_SECONDS) {
            metadata.ephemeralDuration = parsed;
        }
    }
    const descNode = firstByTag.get('description');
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
    const addressingMode = nonBlankId((0, iq_js_1.textOf)(firstByTag.get('addressing_mode')));
    if (addressingMode !== undefined) {
        metadata.addressingMode = addressingMode;
    }
    return metadata;
};
exports.parseCommunityNode = parseCommunityNode;
/**
 * HB-1004 add. 49: the emitted object and the returned object used
 * to be the same instance, so a bus listener mutating the emit
 * poisoned the caller's result. CommunityMetadata is a flat record
 * plus a flat participant list, so a two-level copy is complete
 * (mirrors copyGroupMetadata).
 */
const copyCommunityMetadata = (metadata) => ({
    ...metadata,
    participants: metadata.participants.map((participant) => ({ ...participant }))
});
/** Read the per-participant outcomes under one named response node. */
const parseParticipantOutcomes = (node, operation, participantList) => {
    if (!node) {
        throw new errors_js_1.KernelError('communities/invalid-response', `${operation} response carried no outcome node`, {});
    }
    // An entry without an id names no participant, so it earns no
    // outcome at all — reporting it with the default '200' would
    // fabricate a success the server never stated.
    const outcomes = [];
    // HB-1007 add. 1: an outcome naming a jid this call never
    // requested was accepted and, at status '200', emitted as
    // applied (mirrors the HB-1007 group filter). Only requested
    // jids earn outcomes; a bare requested id matches its
    // full-jid answer form.
    const requested = new Set(participantList);
    const requestedBare = new Set(participantList.filter((entry) => !entry.includes('@')));
    // HB-982: cap the response like every sibling parser — an
    // anomalous response must not grow the outcomes without bound.
    // HB-1007 addendum 2: bare answers count only on participant
    // domains (a '@newsletter' answer was accepted as applied),
    // and the first outcome per jid wins over conflicting
    // duplicates (mirrors the group filter).
    const seenOutcomeJids = new Set();
    for (const entry of (0, iq_js_1.childrenNamed)(node, 'participant', MAX_PARTICIPANTS)) {
        const jid = (0, iq_js_1.participantIdOf)(entry);
        if (!jid || seenOutcomeJids.has(jid)) {
            continue;
        }
        const bareMatch = (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')) && requestedBare.has(jid.split('@')[0] ?? '');
        if (!requested.has(jid) && !bareMatch) {
            continue;
        }
        seenOutcomeJids.add(jid);
        outcomes.push({ jid, status: (0, iq_js_1.attrOf)(entry, 'error') ?? '200' });
    }
    return outcomes;
};
class CommunitiesService {
    port;
    bus;
    name = 'communities';
    iq;
    constructor(port, bus) {
        this.port = port;
        this.bus = bus;
        // A null port used to be stored verbatim and surface as a
        // raw TypeError on the first method call; refuse it at
        // construction with a structured error instead (mirrors the
        // group service guard).
        if (typeof port !== 'object' || port === null) {
            throw new errors_js_1.KernelError('service/invalid-request', 'CommunitiesService requires a session port', {});
        }
        this.iq = new iq_js_1.IqClient(port);
    }
    start() { }
    dispose() { }
    communityQuery(jid, type, children) {
        // Normalize at this choke point so every community method
        // addresses the wire the same way, and a non-string target
        // is refused before anything is sent.
        return this.iq.queryIq({ to: normalizeId(jid), xmlns: 'w:g2', type, children });
    }
    /**
     * HB-849 add. 4: queries addressed to the group server itself
     * (create / leave / invite / participating) bypass
     * normalizeId, which now refuses the bare server address as a
     * caller-supplied community id.
     */
    communityServerQuery(type, children) {
        return this.iq.queryIq({ to: iq_js_1.GROUP_SERVER_JID, xmlns: 'w:g2', type, children });
    }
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
    emitCommunityUpdate(update) {
        this.bus?.emit('groups.update', { groups: [update] });
    }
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
    emitCacheInvalidation(id) {
        this.bus?.emit('group-participants.update', { id });
    }
    async mutate(id, run) {
        try {
            return await run();
        }
        catch (error) {
            this.emitCacheInvalidation(id);
            throw error;
        }
    }
    async communityMetadata(jid) {
        assertNonBlankId(jid, 'communityMetadata jid');
        const result = await this.communityQuery(jid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }]);
        const metadata = (0, exports.parseCommunityNode)((0, iq_js_1.childOf)(result, 'community'));
        // HB-1007 add. 1: the response identity was never checked
        // against the request — metadata for a different community
        // was returned to this caller and emitted as an upsert
        // (mirrors the HB-1007 group check).
        const requested = normalizeId(jid);
        if (metadata.id !== requested) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'community metadata response named a different community than requested', {
                requested,
                received: metadata.id
            });
        }
        // HB-1004 add. 49: emit a copy so a listener cannot poison
        // the object this caller receives.
        this.bus?.emit('groups.upsert', { groups: [copyCommunityMetadata(metadata)] });
        return metadata;
    }
    async communityCreate(subject, body) {
        assertNonEmptyString(subject, 'communityCreate subject');
        if (body !== undefined && typeof body !== 'string') {
            throw new errors_js_1.KernelError('service/invalid-request', 'communityCreate body must be a string when present', {});
        }
        const result = await this.communityServerQuery('set', [
            {
                tag: 'create',
                attrs: { subject },
                content: [
                    {
                        tag: 'description',
                        attrs: { id: newDescriptionId() },
                        content: [{ tag: 'body', attrs: {}, content: new TextEncoder().encode(body ?? '') }]
                    },
                    { tag: 'parent', attrs: { default_membership_approval_mode: 'request_required' } },
                    { tag: 'allow_non_admin_sub_group_creation', attrs: {} },
                    { tag: 'create_general_chat', attrs: {} }
                ]
            }
        ]);
        // HB-969: the create stanza was already sent and the
        // community may already exist on the server — returning
        // null would read as "not created" and invite a retry
        // that creates a second community. Throw with the
        // create's own facts and the recovery route instead
        // (mirrors the group create policy).
        let metadata;
        try {
            metadata = (0, groups_js_1.parseGroupNode)((0, iq_js_1.childOf)(result, 'group'));
        }
        catch (error) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'create community response carried no usable group node; the community may already exist on the server', {
                subject,
                recovery: 'fetchAllParticipating',
                parseError: error instanceof Error ? error.message : String(error)
            });
        }
        // HB-1004 add. 49: emit a copy so a listener cannot poison
        // the object this caller receives.
        this.bus?.emit('groups.upsert', { groups: [(0, groups_js_1.copyGroupMetadata)(metadata)] });
        return metadata;
    }
    async communityCreateGroup(subject, participants, parentCommunityJid) {
        assertNonEmptyString(subject, 'communityCreateGroup subject');
        const participantList = assertParticipants(participants, 'communityCreateGroup');
        assertNonBlankId(parentCommunityJid, 'communityCreateGroup parentCommunityJid');
        const result = await this.communityServerQuery('set', [
            {
                tag: 'create',
                attrs: { subject, key: newKey() },
                content: [
                    ...participantList.map((jid) => ({ tag: 'participant', attrs: { jid } })),
                    // HB-968: the linked_parent child carries a group
                    // id too — normalize it like the query target.
                    { tag: 'linked_parent', attrs: { jid: normalizeId(parentCommunityJid) } }
                ]
            }
        ]);
        // HB-969: same policy as communityCreate — a malformed
        // success response must not read as "not created".
        let metadata;
        try {
            metadata = (0, groups_js_1.parseGroupNode)((0, iq_js_1.childOf)(result, 'group'));
        }
        catch (error) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'create community group response carried no usable group node; the group may already exist on the server', {
                subject,
                participants: [...participantList],
                recovery: 'fetchAllParticipating',
                parseError: error instanceof Error ? error.message : String(error)
            });
        }
        // HB-1004 add. 49: emit a copy so a listener cannot poison
        // the object this caller receives.
        this.bus?.emit('groups.upsert', { groups: [(0, groups_js_1.copyGroupMetadata)(metadata)] });
        return metadata;
    }
    async communityLinkGroup(groupJid, communityJid) {
        assertNonBlankId(groupJid, 'communityLinkGroup groupJid');
        assertNonBlankId(communityJid, 'communityLinkGroup communityJid');
        const groupId = normalizeId(groupJid);
        const communityId = normalizeId(communityJid);
        try {
            await this.communityQuery(communityId, 'set', [
                { tag: 'links', attrs: {}, content: [{ tag: 'link', attrs: { link_type: 'sub_group', jid: groupId } }] }
            ]);
        }
        catch (error) {
            // HB-865 add. 4: the link may already be applied.
            this.emitCacheInvalidation(groupId);
            this.emitCacheInvalidation(communityId);
            throw error;
        }
        // HB-865 add. 4: linking rewrites the cached linkedParent /
        // isCommunity of both ids — success used to stay silent.
        this.emitCacheInvalidation(groupId);
        this.emitCacheInvalidation(communityId);
    }
    async communityUnlinkGroup(groupJid, communityJid) {
        assertNonBlankId(groupJid, 'communityUnlinkGroup groupJid');
        assertNonBlankId(communityJid, 'communityUnlinkGroup communityJid');
        const groupId = normalizeId(groupJid);
        const communityId = normalizeId(communityJid);
        try {
            await this.communityQuery(communityId, 'set', [
                { tag: 'unlink', attrs: { unlink_type: 'sub_group', jid: groupId } }
            ]);
        }
        catch (error) {
            // HB-865 add. 4: the unlink may already be applied.
            this.emitCacheInvalidation(groupId);
            this.emitCacheInvalidation(communityId);
            throw error;
        }
        // HB-865 add. 4: same silent-success facet as link.
        this.emitCacheInvalidation(groupId);
        this.emitCacheInvalidation(communityId);
    }
    /**
     * The group-metadata read the linked-groups flow needs first:
     * the caller's jid may be a sub-group, and only its full group
     * node names the linked parent community.
     */
    async fetchGroupMetadata(jid) {
        const result = await this.communityQuery(jid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }]);
        const metadata = (0, groups_js_1.parseGroupNode)((0, iq_js_1.childOf)(result, 'group'));
        // HB-1007 add. 1: an unchecked response identity let a
        // different group's linked_parent retarget the second
        // query at a community nobody asked about (mirrors the
        // HB-1007 group check).
        const requested = normalizeId(jid);
        if (metadata.id !== requested) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'group metadata response named a different group than requested', {
                requested,
                received: metadata.id
            });
        }
        return metadata;
    }
    async communityFetchLinkedGroups(jid) {
        assertNonBlankId(jid, 'communityFetchLinkedGroups jid');
        const groupMetadata = await this.fetchGroupMetadata(jid);
        const linkedParent = groupMetadata.linkedParent;
        const communityJid = linkedParent ?? normalizeId(jid);
        const result = await this.communityQuery(communityJid, 'get', [{ tag: 'sub_groups', attrs: {} }]);
        const subGroupsNode = (0, iq_js_1.childOf)(result, 'sub_groups');
        if (!subGroupsNode) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'linked groups response carried no sub_groups node', {});
        }
        const linkedGroups = [];
        for (const groupNode of (0, iq_js_1.childrenNamed)(subGroupsNode, 'group', MAX_COMMUNITIES)) {
            const rawId = (0, iq_js_1.attrOf)(groupNode, 'id');
            if (!rawId) {
                continue;
            }
            // HB-849 add. 4: a linked-group entry whose id has no
            // userpart (' ', '@g.us') names no group — skip it like
            // an id-less entry instead of fabricating the server
            // address into the listing.
            let linkedId;
            try {
                linkedId = normalizeId(rawId);
            }
            catch {
                continue;
            }
            const entry = { id: linkedId, subject: nonBlankText((0, iq_js_1.attrOf)(groupNode, 'subject')) ?? '' };
            // HB-964: parse strictly like the metadata parsers —
            // Number() with only a NaN guard surfaced Infinity,
            // negatives, fractions, hex and rounded unsafe values
            // as stated creation/size facts. A value that does not
            // parse strictly is omitted, never fabricated.
            const creation = strictNonNegativeInt((0, iq_js_1.attrOf)(groupNode, 'creation'));
            if (creation !== undefined) {
                entry.creation = creation;
            }
            const owner = nonBlankId((0, iq_js_1.attrOf)(groupNode, 'creator'));
            if (owner !== undefined) {
                entry.owner = owner;
            }
            const size = strictNonNegativeInt((0, iq_js_1.attrOf)(groupNode, 'size'));
            if (size !== undefined) {
                entry.size = size;
            }
            linkedGroups.push(entry);
        }
        // HB-983: the group parser already answered whether the
        // caller's node is a community — use its answer instead
        // of deriving the opposite from the linked parent's
        // absence (a plain group has no linked parent either).
        return { communityJid, isCommunity: groupMetadata.isCommunity, linkedGroups };
    }
    async communityLeave(id) {
        assertNonBlankId(id, 'communityLeave id');
        // HB-968: the <community id> child carries the caller's id
        // too — a bare id used to ride here verbatim while the
        // query target was normalized (mirrors the group leave).
        const communityId = normalizeId(id);
        await this.mutate(communityId, () => this.communityServerQuery('set', [
            { tag: 'leave', attrs: {}, content: [{ tag: 'community', attrs: { id: communityId } }] }
        ]));
        // HB-865 add. 3: the left community's cached metadata must
        // not keep being served as if still a member.
        this.bus?.emit('group-participants.update', { id: communityId, action: 'remove' });
    }
    async communityUpdateSubject(jid, subject) {
        assertNonBlankId(jid, 'communityUpdateSubject jid');
        assertNonEmptyString(subject, 'communityUpdateSubject subject');
        const id = normalizeId(jid);
        await this.mutate(id, () => this.communityQuery(id, 'set', [{ tag: 'subject', attrs: {}, content: new TextEncoder().encode(subject) }]));
        this.emitCommunityUpdate({ id, subject });
    }
    async communityRequestParticipantsList(jid) {
        assertNonBlankId(jid, 'communityRequestParticipantsList jid');
        const result = await this.communityQuery(jid, 'get', [{ tag: 'membership_approval_requests', attrs: {} }]);
        const node = (0, iq_js_1.childOf)(result, 'membership_approval_requests');
        if (!node) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'approval requests response carried no membership_approval_requests node', {});
        }
        // The request entries are plain attribute records on the
        // wire; copy only string attributes into a fresh record so
        // the caller never receives the response node's own map.
        return (0, iq_js_1.childrenNamed)(node, 'membership_approval_request', MAX_APPROVAL_REQUESTS)
            .map((entry) => {
            const record = {};
            for (const [name, value] of Object.entries(entry.attrs ?? {})) {
                if (typeof value === 'string') {
                    record[name] = value;
                }
            }
            return record;
        });
    }
    async communityRequestParticipantsUpdate(jid, participants, action) {
        assertNonBlankId(jid, 'communityRequestParticipantsUpdate jid');
        const participantList = assertParticipants(participants, 'communityRequestParticipantsUpdate');
        if (action !== 'approve' && action !== 'reject') {
            throw new errors_js_1.KernelError('service/invalid-request', "communityRequestParticipantsUpdate action must be 'approve' or 'reject'", {});
        }
        const id = normalizeId(jid);
        let outcomes;
        try {
            const result = await this.communityQuery(jid, 'set', [
                {
                    tag: 'membership_requests_action',
                    attrs: {},
                    content: [
                        {
                            tag: action,
                            attrs: {},
                            content: participantList.map((participant) => ({ tag: 'participant', attrs: { jid: participant } }))
                        }
                    ]
                }
            ]);
            const actionNode = (0, iq_js_1.childOf)((0, iq_js_1.childOf)(result, 'membership_requests_action'), action);
            outcomes = parseParticipantOutcomes(actionNode, 'communityRequestParticipantsUpdate', participantList);
        }
        catch (error) {
            // HB-865 add. 4: the write may already be applied on
            // the server (response lost after apply) — invalidate
            // the cached metadata before the error propagates.
            this.emitCacheInvalidation(id);
            throw error;
        }
        // HB-865 add. 3: an approved request changes the roster the
        // group cache serves; announce the applied subset.
        const applied = outcomes.filter((entry) => entry.status === '200');
        if (applied.length > 0) {
            this.bus?.emit('group-participants.update', {
                id,
                participants: applied.map((entry) => entry.jid),
                action
            });
        }
        return outcomes;
    }
    async communityParticipantsUpdate(jid, participants, action) {
        assertNonBlankId(jid, 'communityParticipantsUpdate jid');
        const participantList = assertParticipants(participants, 'communityParticipantsUpdate');
        if (action !== 'add' && action !== 'remove' && action !== 'promote' && action !== 'demote') {
            throw new errors_js_1.KernelError('service/invalid-request', "communityParticipantsUpdate action must be 'add', 'remove', 'promote' or 'demote'", {});
        }
        const id = normalizeId(jid);
        let outcomes;
        try {
            const result = await this.communityQuery(jid, 'set', [
                {
                    tag: action,
                    attrs: {},
                    content: participantList.map((participant) => ({ tag: 'participant', attrs: { jid: participant } }))
                }
            ]);
            outcomes = parseParticipantOutcomes((0, iq_js_1.childOf)(result, action), 'communityParticipantsUpdate', participantList);
        }
        catch (error) {
            // HB-865 add. 4: the write may already be applied on
            // the server (response lost after apply) — invalidate
            // the cached metadata before the error propagates.
            this.emitCacheInvalidation(id);
            throw error;
        }
        // HB-865 add. 3: announce the applied subset on the same
        // event the group mutator uses, so the cached roster is
        // dropped instead of serving the pre-write participants.
        const applied = outcomes.filter((entry) => entry.status === '200');
        if (applied.length > 0) {
            this.bus?.emit('group-participants.update', {
                id,
                participants: applied.map((entry) => entry.jid),
                action
            });
        }
        return outcomes;
    }
    async communityUpdateDescription(jid, description) {
        assertNonBlankId(jid, 'communityUpdateDescription jid');
        if (description !== undefined && typeof description !== 'string') {
            throw new errors_js_1.KernelError('service/invalid-request', 'communityUpdateDescription description must be a string when present', {});
        }
        // The write carries the current description id as `prev`
        // when the server issued one, so it is read first.
        // HB-972: `prev` is optional on the wire — a failed read
        // degrades to a prev-less write instead of failing the
        // whole call before the write is ever tried (mirrors the
        // group updateDescription degrade).
        let prev;
        try {
            const current = await this.communityMetadata(jid);
            prev = current.descriptionId;
        }
        catch {
            prev = undefined;
        }
        const communityId = normalizeId(jid);
        const id = newDescriptionId();
        try {
            if (description) {
                await this.communityQuery(jid, 'set', [
                    {
                        tag: 'description',
                        attrs: { id, ...(prev ? { prev } : {}) },
                        content: [{ tag: 'body', attrs: {}, content: new TextEncoder().encode(description) }]
                    }
                ]);
            }
            else {
                // The delete form carries no body child at all — an
                // empty body would read as setting an empty description.
                await this.communityQuery(jid, 'set', [
                    { tag: 'description', attrs: { id, delete: 'true', ...(prev ? { prev } : {}) } }
                ]);
            }
        }
        catch (error) {
            // HB-865 add. 4: the write may already be applied on
            // the server (response lost after apply) — invalidate
            // the cached metadata before the error propagates.
            this.emitCacheInvalidation(communityId);
            throw error;
        }
        this.emitCommunityUpdate({ id: communityId, description: description ?? '', descriptionId: id });
        return id;
    }
    async communityInviteCode(jid) {
        assertNonBlankId(jid, 'communityInviteCode jid');
        const result = await this.communityQuery(jid, 'get', [{ tag: 'invite', attrs: {} }]);
        const code = nonBlankId((0, iq_js_1.attrOf)((0, iq_js_1.childOf)(result, 'invite'), 'code'));
        if (!code) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'invite response carried no code', {});
        }
        return code;
    }
    async communityRevokeInvite(jid) {
        assertNonBlankId(jid, 'communityRevokeInvite jid');
        const result = await this.communityQuery(jid, 'set', [{ tag: 'invite', attrs: {} }]);
        const code = nonBlankId((0, iq_js_1.attrOf)((0, iq_js_1.childOf)(result, 'invite'), 'code'));
        if (!code) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'revoke invite response carried no code', {});
        }
        return code;
    }
    async communityAcceptInvite(code) {
        assertNonBlankId(code, 'communityAcceptInvite code');
        const result = await this.communityServerQuery('set', [{ tag: 'invite', attrs: { code } }]);
        const joined = nonBlankId((0, iq_js_1.attrOf)((0, iq_js_1.childOf)(result, 'community'), 'jid'));
        if (!joined) {
            // HB-979: the invite was already consumed by the query
            // above, so on the server this account has joined — a
            // bare parse error would leave the host unable to name
            // the community it now belongs to. The error carries
            // the spent invite code and the recovery route instead
            // of empty context (mirrors the group acceptInvite).
            throw new errors_js_1.KernelError('communities/invalid-response', 'accept invite response carried no community jid; the join may already have taken effect on the server', { inviteCode: code, recovery: 'communityFetchAllParticipating' });
        }
        return joined;
    }
    async communityRevokeInviteV4(communityJid, invitedJid) {
        assertNonBlankId(communityJid, 'communityRevokeInviteV4 communityJid');
        assertNonBlankId(invitedJid, 'communityRevokeInviteV4 invitedJid');
        await this.communityQuery(communityJid, 'set', [
            { tag: 'revoke', attrs: {}, content: [{ tag: 'participant', attrs: { jid: invitedJid } }] }
        ]);
        return true;
    }
    async communityAcceptInviteV4(key, inviteMessage) {
        if (typeof key !== 'object' || key === null) {
            throw new errors_js_1.KernelError('service/invalid-request', 'communityAcceptInviteV4 requires an invite message key', {});
        }
        if (typeof inviteMessage !== 'object' || inviteMessage === null) {
            throw new errors_js_1.KernelError('service/invalid-request', 'communityAcceptInviteV4 requires an invite message', {});
        }
        // HB-1004 add. 16: snapshot every field exactly once.
        // Validation and the wire attributes used to re-read the
        // caller's objects, so a getter flipping after validation
        // retargeted the accept to another group with an empty
        // code and a bogus expiration.
        const admin = key.chat;
        const groupJid = inviteMessage.groupJid;
        const inviteCode = inviteMessage.inviteCode;
        const inviteExpiration = inviteMessage.inviteExpiration;
        assertNonBlankId(admin, 'communityAcceptInviteV4 key.chat');
        assertNonBlankId(groupJid, 'communityAcceptInviteV4 inviteMessage.groupJid');
        assertNonBlankId(inviteCode, 'communityAcceptInviteV4 inviteMessage.inviteCode');
        // HB-1005: the expiration was guarded only by Number.isFinite
        // and stringified verbatim, so a negative, fractional or
        // exponent-form value (-5, 1.5, 1e21) departed as the wire
        // attribute. Only a non-negative safe integer is a stamp.
        if (inviteExpiration !== undefined &&
            (typeof inviteExpiration !== 'number' || !Number.isSafeInteger(inviteExpiration) || inviteExpiration < 0)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'communityAcceptInviteV4 inviteExpiration must be a non-negative safe integer when present', {});
        }
        const result = await this.communityQuery(groupJid, 'set', [
            {
                tag: 'accept',
                attrs: {
                    code: inviteCode,
                    ...(inviteExpiration ? { expiration: String(inviteExpiration) } : {}),
                    admin
                }
            }
        ]);
        const from = nonBlankId((0, iq_js_1.attrOf)(result, 'from'));
        if (!from) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'accept invite response carried no sender jid', {});
        }
        return from;
    }
    async communityGetInviteInfo(code) {
        assertNonBlankId(code, 'communityGetInviteInfo code');
        const result = await this.communityServerQuery('get', [{ tag: 'invite', attrs: { code } }]);
        return (0, exports.parseCommunityNode)((0, iq_js_1.childOf)(result, 'community'));
    }
    async communityToggleEphemeral(jid, expiration) {
        assertNonBlankId(jid, 'communityToggleEphemeral jid');
        // An invalid duration must not collapse to 0, which would
        // silently DISABLE disappearing messages; refuse it at the
        // boundary instead (mirrors the group guard).
        if (typeof expiration !== 'number' || !Number.isSafeInteger(expiration) || expiration < 0 || expiration > MAX_EPHEMERAL_DURATION_SECONDS) {
            throw new errors_js_1.KernelError('service/invalid-request', `communityToggleEphemeral expiration must be a safe integer between 0 and ${MAX_EPHEMERAL_DURATION_SECONDS}`, {});
        }
        const child = expiration > 0 ? { tag: 'ephemeral', attrs: { expiration: String(expiration) } } : { tag: 'not_ephemeral', attrs: {} };
        const id = normalizeId(jid);
        try {
            await this.communityQuery(jid, 'set', [child]);
        }
        catch (error) {
            // HB-865 add. 4: the write may already be applied on
            // the server (response lost after apply) — invalidate
            // the cached metadata before the error propagates.
            this.emitCacheInvalidation(id);
            throw error;
        }
        this.emitCommunityUpdate({ id, ephemeralDuration: expiration });
    }
    async communitySettingUpdate(jid, setting) {
        assertNonBlankId(jid, 'communitySettingUpdate jid');
        if (setting !== 'announcement' && setting !== 'not_announcement' && setting !== 'locked' && setting !== 'unlocked') {
            throw new errors_js_1.KernelError('service/invalid-request', "communitySettingUpdate setting must be 'announcement', 'not_announcement', 'locked' or 'unlocked'", {});
        }
        const id = normalizeId(jid);
        try {
            await this.communityQuery(jid, 'set', [{ tag: setting, attrs: {} }]);
        }
        catch (error) {
            // HB-865 add. 4: the write may already be applied on
            // the server (response lost after apply) — invalidate
            // the cached metadata before the error propagates.
            this.emitCacheInvalidation(id);
            throw error;
        }
        this.emitCommunityUpdate({
            id,
            ...(setting === 'announcement' || setting === 'not_announcement'
                ? { announce: setting === 'announcement' }
                : { restrict: setting === 'locked' })
        });
    }
    async communityMemberAddMode(jid, mode) {
        assertNonBlankId(jid, 'communityMemberAddMode jid');
        if (mode !== 'admin_add' && mode !== 'all_member_add') {
            throw new errors_js_1.KernelError('service/invalid-request', "communityMemberAddMode mode must be 'admin_add' or 'all_member_add'", {});
        }
        const id = normalizeId(jid);
        try {
            await this.communityQuery(jid, 'set', [{ tag: 'member_add_mode', attrs: {}, content: mode }]);
        }
        catch (error) {
            // HB-865 add. 4: the write may already be applied on
            // the server (response lost after apply) — invalidate
            // the cached metadata before the error propagates.
            this.emitCacheInvalidation(id);
            throw error;
        }
        this.emitCommunityUpdate({ id, memberAddMode: mode === 'all_member_add' ? 'all_member' : 'admin' });
    }
    async communityJoinApprovalMode(jid, mode) {
        assertNonBlankId(jid, 'communityJoinApprovalMode jid');
        if (mode !== 'on' && mode !== 'off') {
            throw new errors_js_1.KernelError('service/invalid-request', "communityJoinApprovalMode mode must be 'on' or 'off'", {});
        }
        const id = normalizeId(jid);
        try {
            await this.communityQuery(jid, 'set', [
                {
                    tag: 'membership_approval_mode',
                    attrs: {},
                    // The community form names its child community_join;
                    // the group form's group_join tag is not accepted here.
                    content: [{ tag: 'community_join', attrs: { state: mode } }]
                }
            ]);
        }
        catch (error) {
            // HB-865 add. 4: the write may already be applied on
            // the server (response lost after apply) — invalidate
            // the cached metadata before the error propagates.
            this.emitCacheInvalidation(id);
            throw error;
        }
        this.emitCommunityUpdate({ id, joinApprovalMode: mode === 'on' });
    }
    async communityFetchAllParticipating() {
        const result = await this.communityServerQuery('get', [
            {
                tag: 'participating',
                attrs: {},
                content: [
                    { tag: 'participants', attrs: {} },
                    { tag: 'description', attrs: {} }
                ]
            }
        ]);
        const communitiesNode = (0, iq_js_1.childOf)(result, 'communities');
        if (!communitiesNode) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'participating response carried no communities node', {});
        }
        const data = {};
        // HB-982 addendum 10: one total participant budget for the bulk pass.
        let participantBudget = MAX_TOTAL_PARTICIPANTS;
        for (const communityNode of (0, iq_js_1.childrenNamed)(communitiesNode, 'community', MAX_COMMUNITIES)) {
            try {
                const metadata = (0, exports.parseCommunityNode)(communityNode, participantBudget);
                participantBudget -= metadata.participants.length;
                data[metadata.id] = metadata;
            }
            catch {
                // One malformed community node must not kill the whole fetch.
                continue;
            }
        }
        // HB-1004 add. 49: emit copies so a listener cannot poison
        // the records this caller receives.
        this.bus?.emit('groups.update', { groups: Object.values(data).map(copyCommunityMetadata) });
        return data;
    }
}
exports.CommunitiesService = CommunitiesService;
//# sourceMappingURL=communities.js.map