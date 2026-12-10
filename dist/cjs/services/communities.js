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
const normalizeId = (id) => {
    if (typeof id !== 'string') {
        throw new errors_js_1.KernelError('service/invalid-request', 'a community id must be a string', {});
    }
    return id.includes('@') ? id : `${id}@g.us`;
};
const assertNonEmptyString = (value, what) => {
    if (typeof value !== 'string' || value.length === 0) {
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
    for (const participant of participants) {
        if (typeof participant !== 'string' || participant.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', `${what} participants must be non-empty string jids`, {});
        }
    }
    if (participants.length > MAX_PARTICIPANTS) {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} accepts at most ${MAX_PARTICIPANTS} participants per call, got ${participants.length}`, { count: participants.length, max: MAX_PARTICIPANTS });
    }
};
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
const parseCommunityNode = (community) => {
    if (!community) {
        throw new errors_js_1.KernelError('communities/invalid-response', 'community response carried no community node', {});
    }
    const rawId = (0, iq_js_1.attrOf)(community, 'id');
    if (!rawId) {
        throw new errors_js_1.KernelError('communities/invalid-response', 'community node carried no id', {});
    }
    const id = normalizeId(rawId);
    const participants = [];
    for (const entry of (0, iq_js_1.childrenNamed)(community, 'participant').slice(0, MAX_PARTICIPANTS)) {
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
        participants.push(participant);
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
        subject: (0, iq_js_1.attrOf)(community, 'subject') ?? '',
        size,
        participants,
        announce: (0, iq_js_1.childOf)(community, 'announcement') !== undefined,
        restrict: (0, iq_js_1.childOf)(community, 'locked') !== undefined,
        joinApprovalMode: (0, iq_js_1.childOf)(community, 'membership_approval_mode') !== undefined,
        // A community node is marked by its <parent> child; a node
        // that instead names a default sub-community or a linked
        // parent is the same kind of node seen from the other side.
        isCommunity: (0, iq_js_1.childOf)(community, 'parent') !== undefined ||
            (0, iq_js_1.childOf)(community, 'default_sub_community') !== undefined ||
            (0, iq_js_1.childOf)(community, 'linked_parent') !== undefined
    };
    // Only the two recorded member_add_mode texts state a mode; an
    // absent child keeps the restrictive 'admin' default, and a
    // present-but-unrecorded text leaves the field unstated instead
    // of inventing one (mirrors the group parser).
    const memberAddText = (0, iq_js_1.textOf)((0, iq_js_1.childOf)(community, 'member_add_mode'));
    if (memberAddText === undefined || memberAddText === 'admin_add') {
        metadata.memberAddMode = 'admin';
    }
    else if (memberAddText === 'all_member_add') {
        metadata.memberAddMode = 'all_member';
    }
    const owner = (0, iq_js_1.attrOf)(community, 'creator');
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
    const ephemeral = (0, iq_js_1.attrOf)((0, iq_js_1.childOf)(community, 'ephemeral'), 'expiration');
    if (ephemeral !== undefined) {
        const parsed = strictNonNegativeInt(ephemeral);
        if (parsed !== undefined) {
            metadata.ephemeralDuration = parsed;
        }
    }
    const descNode = (0, iq_js_1.childOf)(community, 'description');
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
    const linkedParent = (0, iq_js_1.attrOf)((0, iq_js_1.childOf)(community, 'linked_parent'), 'jid');
    if (linkedParent !== undefined) {
        metadata.linkedParent = linkedParent;
    }
    const addressingMode = (0, iq_js_1.textOf)((0, iq_js_1.childOf)(community, 'addressing_mode'));
    if (addressingMode !== undefined) {
        metadata.addressingMode = addressingMode;
    }
    return metadata;
};
exports.parseCommunityNode = parseCommunityNode;
/** Read the per-participant outcomes under one named response node. */
const parseParticipantOutcomes = (node, operation) => {
    if (!node) {
        throw new errors_js_1.KernelError('communities/invalid-response', `${operation} response carried no outcome node`, {});
    }
    // An entry without an id names no participant, so it earns no
    // outcome at all — reporting it with the default '200' would
    // fabricate a success the server never stated.
    const outcomes = [];
    // HB-982: cap the response like every sibling parser — an
    // anomalous response must not grow the outcomes without bound.
    for (const entry of (0, iq_js_1.childrenNamed)(node, 'participant').slice(0, MAX_PARTICIPANTS)) {
        const jid = (0, iq_js_1.participantIdOf)(entry);
        if (!jid) {
            continue;
        }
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
    async communityMetadata(jid) {
        assertNonEmptyString(jid, 'communityMetadata jid');
        const result = await this.communityQuery(jid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }]);
        const metadata = (0, exports.parseCommunityNode)((0, iq_js_1.childOf)(result, 'community'));
        this.bus?.emit('groups.upsert', { groups: [metadata] });
        return metadata;
    }
    async communityCreate(subject, body) {
        assertNonEmptyString(subject, 'communityCreate subject');
        if (body !== undefined && typeof body !== 'string') {
            throw new errors_js_1.KernelError('service/invalid-request', 'communityCreate body must be a string when present', {});
        }
        const result = await this.communityQuery(iq_js_1.GROUP_SERVER_JID, 'set', [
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
        this.bus?.emit('groups.upsert', { groups: [metadata] });
        return metadata;
    }
    async communityCreateGroup(subject, participants, parentCommunityJid) {
        assertNonEmptyString(subject, 'communityCreateGroup subject');
        assertParticipants(participants, 'communityCreateGroup');
        assertNonEmptyString(parentCommunityJid, 'communityCreateGroup parentCommunityJid');
        const result = await this.communityQuery(iq_js_1.GROUP_SERVER_JID, 'set', [
            {
                tag: 'create',
                attrs: { subject, key: newKey() },
                content: [
                    ...participants.map((jid) => ({ tag: 'participant', attrs: { jid } })),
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
                participants: [...participants],
                recovery: 'fetchAllParticipating',
                parseError: error instanceof Error ? error.message : String(error)
            });
        }
        this.bus?.emit('groups.upsert', { groups: [metadata] });
        return metadata;
    }
    async communityLinkGroup(groupJid, communityJid) {
        assertNonEmptyString(groupJid, 'communityLinkGroup groupJid');
        assertNonEmptyString(communityJid, 'communityLinkGroup communityJid');
        await this.communityQuery(communityJid, 'set', [
            { tag: 'links', attrs: {}, content: [{ tag: 'link', attrs: { link_type: 'sub_group', jid: normalizeId(groupJid) } }] }
        ]);
    }
    async communityUnlinkGroup(groupJid, communityJid) {
        assertNonEmptyString(groupJid, 'communityUnlinkGroup groupJid');
        assertNonEmptyString(communityJid, 'communityUnlinkGroup communityJid');
        await this.communityQuery(communityJid, 'set', [
            { tag: 'unlink', attrs: { unlink_type: 'sub_group', jid: normalizeId(groupJid) } }
        ]);
    }
    /**
     * The group-metadata read the linked-groups flow needs first:
     * the caller's jid may be a sub-group, and only its full group
     * node names the linked parent community.
     */
    async fetchGroupMetadata(jid) {
        const result = await this.communityQuery(jid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }]);
        return (0, groups_js_1.parseGroupNode)((0, iq_js_1.childOf)(result, 'group'));
    }
    async communityFetchLinkedGroups(jid) {
        assertNonEmptyString(jid, 'communityFetchLinkedGroups jid');
        const groupMetadata = await this.fetchGroupMetadata(jid);
        const linkedParent = groupMetadata.linkedParent;
        const communityJid = linkedParent ?? normalizeId(jid);
        const result = await this.communityQuery(communityJid, 'get', [{ tag: 'sub_groups', attrs: {} }]);
        const subGroupsNode = (0, iq_js_1.childOf)(result, 'sub_groups');
        if (!subGroupsNode) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'linked groups response carried no sub_groups node', {});
        }
        const linkedGroups = [];
        for (const groupNode of (0, iq_js_1.childrenNamed)(subGroupsNode, 'group').slice(0, MAX_COMMUNITIES)) {
            const rawId = (0, iq_js_1.attrOf)(groupNode, 'id');
            if (!rawId) {
                continue;
            }
            const entry = { id: normalizeId(rawId), subject: (0, iq_js_1.attrOf)(groupNode, 'subject') ?? '' };
            // HB-964: parse strictly like the metadata parsers —
            // Number() with only a NaN guard surfaced Infinity,
            // negatives, fractions, hex and rounded unsafe values
            // as stated creation/size facts. A value that does not
            // parse strictly is omitted, never fabricated.
            const creation = strictNonNegativeInt((0, iq_js_1.attrOf)(groupNode, 'creation'));
            if (creation !== undefined) {
                entry.creation = creation;
            }
            const owner = (0, iq_js_1.attrOf)(groupNode, 'creator');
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
        assertNonEmptyString(id, 'communityLeave id');
        // HB-968: the <community id> child carries the caller's id
        // too — a bare id used to ride here verbatim while the
        // query target was normalized (mirrors the group leave).
        await this.communityQuery(iq_js_1.GROUP_SERVER_JID, 'set', [
            { tag: 'leave', attrs: {}, content: [{ tag: 'community', attrs: { id: normalizeId(id) } }] }
        ]);
    }
    async communityUpdateSubject(jid, subject) {
        assertNonEmptyString(jid, 'communityUpdateSubject jid');
        assertNonEmptyString(subject, 'communityUpdateSubject subject');
        await this.communityQuery(jid, 'set', [{ tag: 'subject', attrs: {}, content: new TextEncoder().encode(subject) }]);
    }
    async communityRequestParticipantsList(jid) {
        assertNonEmptyString(jid, 'communityRequestParticipantsList jid');
        const result = await this.communityQuery(jid, 'get', [{ tag: 'membership_approval_requests', attrs: {} }]);
        const node = (0, iq_js_1.childOf)(result, 'membership_approval_requests');
        if (!node) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'approval requests response carried no membership_approval_requests node', {});
        }
        // The request entries are plain attribute records on the
        // wire; copy only string attributes into a fresh record so
        // the caller never receives the response node's own map.
        return (0, iq_js_1.childrenNamed)(node, 'membership_approval_request')
            .slice(0, MAX_APPROVAL_REQUESTS)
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
        assertNonEmptyString(jid, 'communityRequestParticipantsUpdate jid');
        assertParticipants(participants, 'communityRequestParticipantsUpdate');
        if (action !== 'approve' && action !== 'reject') {
            throw new errors_js_1.KernelError('service/invalid-request', "communityRequestParticipantsUpdate action must be 'approve' or 'reject'", {});
        }
        const result = await this.communityQuery(jid, 'set', [
            {
                tag: 'membership_requests_action',
                attrs: {},
                content: [
                    {
                        tag: action,
                        attrs: {},
                        content: participants.map((participant) => ({ tag: 'participant', attrs: { jid: participant } }))
                    }
                ]
            }
        ]);
        const actionNode = (0, iq_js_1.childOf)((0, iq_js_1.childOf)(result, 'membership_requests_action'), action);
        return parseParticipantOutcomes(actionNode, 'communityRequestParticipantsUpdate');
    }
    async communityParticipantsUpdate(jid, participants, action) {
        assertNonEmptyString(jid, 'communityParticipantsUpdate jid');
        assertParticipants(participants, 'communityParticipantsUpdate');
        if (action !== 'add' && action !== 'remove' && action !== 'promote' && action !== 'demote') {
            throw new errors_js_1.KernelError('service/invalid-request', "communityParticipantsUpdate action must be 'add', 'remove', 'promote' or 'demote'", {});
        }
        const result = await this.communityQuery(jid, 'set', [
            {
                tag: action,
                attrs: {},
                content: participants.map((participant) => ({ tag: 'participant', attrs: { jid: participant } }))
            }
        ]);
        return parseParticipantOutcomes((0, iq_js_1.childOf)(result, action), 'communityParticipantsUpdate');
    }
    async communityUpdateDescription(jid, description) {
        assertNonEmptyString(jid, 'communityUpdateDescription jid');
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
        const id = newDescriptionId();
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
        return id;
    }
    async communityInviteCode(jid) {
        assertNonEmptyString(jid, 'communityInviteCode jid');
        const result = await this.communityQuery(jid, 'get', [{ tag: 'invite', attrs: {} }]);
        const code = (0, iq_js_1.attrOf)((0, iq_js_1.childOf)(result, 'invite'), 'code');
        if (!code) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'invite response carried no code', {});
        }
        return code;
    }
    async communityRevokeInvite(jid) {
        assertNonEmptyString(jid, 'communityRevokeInvite jid');
        const result = await this.communityQuery(jid, 'set', [{ tag: 'invite', attrs: {} }]);
        const code = (0, iq_js_1.attrOf)((0, iq_js_1.childOf)(result, 'invite'), 'code');
        if (!code) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'revoke invite response carried no code', {});
        }
        return code;
    }
    async communityAcceptInvite(code) {
        assertNonEmptyString(code, 'communityAcceptInvite code');
        const result = await this.communityQuery(iq_js_1.GROUP_SERVER_JID, 'set', [{ tag: 'invite', attrs: { code } }]);
        const joined = (0, iq_js_1.attrOf)((0, iq_js_1.childOf)(result, 'community'), 'jid');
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
        assertNonEmptyString(communityJid, 'communityRevokeInviteV4 communityJid');
        assertNonEmptyString(invitedJid, 'communityRevokeInviteV4 invitedJid');
        await this.communityQuery(communityJid, 'set', [
            { tag: 'revoke', attrs: {}, content: [{ tag: 'participant', attrs: { jid: invitedJid } }] }
        ]);
        return true;
    }
    async communityAcceptInviteV4(key, inviteMessage) {
        if (typeof key !== 'object' || key === null) {
            throw new errors_js_1.KernelError('service/invalid-request', 'communityAcceptInviteV4 requires an invite message key', {});
        }
        assertNonEmptyString(key.chat, 'communityAcceptInviteV4 key.chat');
        if (typeof inviteMessage !== 'object' || inviteMessage === null) {
            throw new errors_js_1.KernelError('service/invalid-request', 'communityAcceptInviteV4 requires an invite message', {});
        }
        assertNonEmptyString(inviteMessage.groupJid, 'communityAcceptInviteV4 inviteMessage.groupJid');
        assertNonEmptyString(inviteMessage.inviteCode, 'communityAcceptInviteV4 inviteMessage.inviteCode');
        if (inviteMessage.inviteExpiration !== undefined &&
            (typeof inviteMessage.inviteExpiration !== 'number' || !Number.isFinite(inviteMessage.inviteExpiration))) {
            throw new errors_js_1.KernelError('service/invalid-request', 'communityAcceptInviteV4 inviteExpiration must be a finite number when present', {});
        }
        const result = await this.communityQuery(inviteMessage.groupJid, 'set', [
            {
                tag: 'accept',
                attrs: {
                    code: inviteMessage.inviteCode,
                    ...(inviteMessage.inviteExpiration ? { expiration: String(inviteMessage.inviteExpiration) } : {}),
                    admin: key.chat
                }
            }
        ]);
        const from = (0, iq_js_1.attrOf)(result, 'from');
        if (!from) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'accept invite response carried no sender jid', {});
        }
        return from;
    }
    async communityGetInviteInfo(code) {
        assertNonEmptyString(code, 'communityGetInviteInfo code');
        const result = await this.communityQuery(iq_js_1.GROUP_SERVER_JID, 'get', [{ tag: 'invite', attrs: { code } }]);
        return (0, exports.parseCommunityNode)((0, iq_js_1.childOf)(result, 'community'));
    }
    async communityToggleEphemeral(jid, expiration) {
        assertNonEmptyString(jid, 'communityToggleEphemeral jid');
        // An invalid duration must not collapse to 0, which would
        // silently DISABLE disappearing messages; refuse it at the
        // boundary instead (mirrors the group guard).
        if (typeof expiration !== 'number' || !Number.isSafeInteger(expiration) || expiration < 0 || expiration > MAX_EPHEMERAL_DURATION_SECONDS) {
            throw new errors_js_1.KernelError('service/invalid-request', `communityToggleEphemeral expiration must be a safe integer between 0 and ${MAX_EPHEMERAL_DURATION_SECONDS}`, {});
        }
        const child = expiration > 0 ? { tag: 'ephemeral', attrs: { expiration: String(expiration) } } : { tag: 'not_ephemeral', attrs: {} };
        await this.communityQuery(jid, 'set', [child]);
    }
    async communitySettingUpdate(jid, setting) {
        assertNonEmptyString(jid, 'communitySettingUpdate jid');
        if (setting !== 'announcement' && setting !== 'not_announcement' && setting !== 'locked' && setting !== 'unlocked') {
            throw new errors_js_1.KernelError('service/invalid-request', "communitySettingUpdate setting must be 'announcement', 'not_announcement', 'locked' or 'unlocked'", {});
        }
        await this.communityQuery(jid, 'set', [{ tag: setting, attrs: {} }]);
    }
    async communityMemberAddMode(jid, mode) {
        assertNonEmptyString(jid, 'communityMemberAddMode jid');
        if (mode !== 'admin_add' && mode !== 'all_member_add') {
            throw new errors_js_1.KernelError('service/invalid-request', "communityMemberAddMode mode must be 'admin_add' or 'all_member_add'", {});
        }
        await this.communityQuery(jid, 'set', [{ tag: 'member_add_mode', attrs: {}, content: mode }]);
    }
    async communityJoinApprovalMode(jid, mode) {
        assertNonEmptyString(jid, 'communityJoinApprovalMode jid');
        if (mode !== 'on' && mode !== 'off') {
            throw new errors_js_1.KernelError('service/invalid-request', "communityJoinApprovalMode mode must be 'on' or 'off'", {});
        }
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
    async communityFetchAllParticipating() {
        const result = await this.communityQuery(iq_js_1.GROUP_SERVER_JID, 'get', [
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
        for (const communityNode of (0, iq_js_1.childrenNamed)(communitiesNode, 'community').slice(0, MAX_COMMUNITIES)) {
            try {
                const metadata = (0, exports.parseCommunityNode)(communityNode);
                data[metadata.id] = metadata;
            }
            catch {
                // One malformed community node must not kill the whole fetch.
                continue;
            }
        }
        this.bus?.emit('groups.update', { groups: Object.values(data) });
        return data;
    }
}
exports.CommunitiesService = CommunitiesService;
//# sourceMappingURL=communities.js.map