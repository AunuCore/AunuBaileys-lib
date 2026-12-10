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
import { randomBytes } from 'node:crypto';
import { KernelError } from '../kernel/errors.js';
import { parseGroupNode } from './groups.js';
import { GROUP_SERVER_JID, IqClient, attrOf, childOf, childrenNamed, participantIdOf, textOf } from './iq.js';
const MAX_PARTICIPANTS = 1024;
/** Cap on communities taken from one participating result (invariant A: every collection is bounded). */
const MAX_COMMUNITIES = 2048;
/** Cap on membership-approval requests read from one response. */
const MAX_APPROVAL_REQUESTS = 1024;
/** Longest disappearing-message duration the server offers (90 days), mirroring the group guard. */
const MAX_EPHEMERAL_DURATION_SECONDS = 7_776_000;
const newDescriptionId = () => randomBytes(6).toString('hex');
const newKey = () => randomBytes(10).toString('hex');
/**
 * One normalization for community/group ids: a bare id keys as the
 * full @g.us jid everywhere (mirrors the group choke point). A
 * non-string id is refused here with a structured error instead of
 * surfacing later as a raw TypeError.
 */
const normalizeId = (id) => {
    if (typeof id !== 'string') {
        throw new KernelError('service/invalid-request', 'a community id must be a string', {});
    }
    return id.includes('@') ? id : `${id}@g.us`;
};
const assertNonEmptyString = (value, what) => {
    if (typeof value !== 'string' || value.length === 0) {
        throw new KernelError('service/invalid-request', `${what} must be a non-empty string`, {});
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
        throw new KernelError('service/invalid-request', `${what} requires at least one participant`, {});
    }
    for (const participant of participants) {
        if (typeof participant !== 'string' || participant.length === 0) {
            throw new KernelError('service/invalid-request', `${what} participants must be non-empty string jids`, {});
        }
    }
    if (participants.length > MAX_PARTICIPANTS) {
        throw new KernelError('service/invalid-request', `${what} accepts at most ${MAX_PARTICIPANTS} participants per call, got ${participants.length}`, { count: participants.length, max: MAX_PARTICIPANTS });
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
/** Parse one <community> node into metadata; throws a structured error when malformed. */
export const parseCommunityNode = (community) => {
    if (!community) {
        throw new KernelError('communities/invalid-response', 'community response carried no community node', {});
    }
    const rawId = attrOf(community, 'id');
    if (!rawId) {
        throw new KernelError('communities/invalid-response', 'community node carried no id', {});
    }
    const id = normalizeId(rawId);
    const participants = [];
    for (const entry of childrenNamed(community, 'participant').slice(0, MAX_PARTICIPANTS)) {
        const participantId = participantIdOf(entry);
        if (!participantId) {
            continue;
        }
        const participant = { id: participantId };
        const admin = attrOf(entry, 'type');
        if (admin !== undefined) {
            participant.admin = admin;
        }
        const phoneNumber = attrOf(entry, 'phone_number');
        if (phoneNumber !== undefined) {
            participant.phoneNumber = phoneNumber;
        }
        const lid = attrOf(entry, 'lid');
        if (lid !== undefined) {
            participant.lid = lid;
        }
        participants.push(participant);
    }
    // A size attribute that does not parse strictly is not a size
    // the server stated; fall back to the participant count, the
    // same fallback the group parser uses.
    const sizeRaw = attrOf(community, 'size');
    const sizeParsed = sizeRaw === undefined ? Number.NaN : Number(sizeRaw);
    const size = Number.isFinite(sizeParsed) && sizeParsed >= 0 && sizeParsed <= Number.MAX_SAFE_INTEGER
        ? Math.trunc(sizeParsed)
        : participants.length;
    const metadata = {
        id,
        subject: attrOf(community, 'subject') ?? '',
        size,
        participants,
        announce: childOf(community, 'announcement') !== undefined,
        restrict: childOf(community, 'locked') !== undefined,
        joinApprovalMode: childOf(community, 'membership_approval_mode') !== undefined,
        // A community node is marked by its <parent> child; a node
        // that instead names a default sub-community or a linked
        // parent is the same kind of node seen from the other side.
        isCommunity: childOf(community, 'parent') !== undefined ||
            childOf(community, 'default_sub_community') !== undefined ||
            childOf(community, 'linked_parent') !== undefined
    };
    // Only the two recorded member_add_mode texts state a mode; an
    // absent child keeps the restrictive 'admin' default, and a
    // present-but-unrecorded text leaves the field unstated instead
    // of inventing one (mirrors the group parser).
    const memberAddText = textOf(childOf(community, 'member_add_mode'));
    if (memberAddText === undefined || memberAddText === 'admin_add') {
        metadata.memberAddMode = 'admin';
    }
    else if (memberAddText === 'all_member_add') {
        metadata.memberAddMode = 'all_member';
    }
    const owner = attrOf(community, 'creator');
    if (owner !== undefined) {
        metadata.owner = owner;
    }
    const creation = attrOf(community, 'creation');
    if (creation !== undefined) {
        const parsed = strictNonNegativeInt(creation);
        if (parsed !== undefined) {
            metadata.creation = parsed;
        }
    }
    const ephemeral = attrOf(childOf(community, 'ephemeral'), 'expiration');
    if (ephemeral !== undefined) {
        const parsed = strictNonNegativeInt(ephemeral);
        if (parsed !== undefined) {
            metadata.ephemeralDuration = parsed;
        }
    }
    const descNode = childOf(community, 'description');
    if (descNode) {
        const description = textOf(childOf(descNode, 'body'));
        if (description !== undefined) {
            metadata.description = description;
        }
        const descriptionId = attrOf(descNode, 'id');
        if (descriptionId !== undefined) {
            metadata.descriptionId = descriptionId;
        }
    }
    const linkedParent = attrOf(childOf(community, 'linked_parent'), 'jid');
    if (linkedParent !== undefined) {
        metadata.linkedParent = linkedParent;
    }
    const addressingMode = textOf(childOf(community, 'addressing_mode'));
    if (addressingMode !== undefined) {
        metadata.addressingMode = addressingMode;
    }
    return metadata;
};
/** Read the per-participant outcomes under one named response node. */
const parseParticipantOutcomes = (node, operation) => {
    if (!node) {
        throw new KernelError('communities/invalid-response', `${operation} response carried no outcome node`, {});
    }
    // An entry without an id names no participant, so it earns no
    // outcome at all — reporting it with the default '200' would
    // fabricate a success the server never stated.
    const outcomes = [];
    for (const entry of childrenNamed(node, 'participant')) {
        const jid = participantIdOf(entry);
        if (!jid) {
            continue;
        }
        outcomes.push({ jid, status: attrOf(entry, 'error') ?? '200' });
    }
    return outcomes;
};
export class CommunitiesService {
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
            throw new KernelError('service/invalid-request', 'CommunitiesService requires a session port', {});
        }
        this.iq = new IqClient(port);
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
        const metadata = parseCommunityNode(childOf(result, 'community'));
        this.bus?.emit('groups.upsert', { groups: [metadata] });
        return metadata;
    }
    async communityCreate(subject, body) {
        assertNonEmptyString(subject, 'communityCreate subject');
        if (body !== undefined && typeof body !== 'string') {
            throw new KernelError('service/invalid-request', 'communityCreate body must be a string when present', {});
        }
        const result = await this.communityQuery(GROUP_SERVER_JID, 'set', [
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
        const groupNode = childOf(result, 'group');
        if (!groupNode) {
            return null;
        }
        const metadata = parseGroupNode(groupNode);
        this.bus?.emit('groups.upsert', { groups: [metadata] });
        return metadata;
    }
    async communityCreateGroup(subject, participants, parentCommunityJid) {
        assertNonEmptyString(subject, 'communityCreateGroup subject');
        assertParticipants(participants, 'communityCreateGroup');
        assertNonEmptyString(parentCommunityJid, 'communityCreateGroup parentCommunityJid');
        const result = await this.communityQuery(GROUP_SERVER_JID, 'set', [
            {
                tag: 'create',
                attrs: { subject, key: newKey() },
                content: [
                    ...participants.map((jid) => ({ tag: 'participant', attrs: { jid } })),
                    { tag: 'linked_parent', attrs: { jid: parentCommunityJid } }
                ]
            }
        ]);
        const groupNode = childOf(result, 'group');
        if (!groupNode) {
            return null;
        }
        const metadata = parseGroupNode(groupNode);
        this.bus?.emit('groups.upsert', { groups: [metadata] });
        return metadata;
    }
    async communityLinkGroup(groupJid, communityJid) {
        assertNonEmptyString(groupJid, 'communityLinkGroup groupJid');
        assertNonEmptyString(communityJid, 'communityLinkGroup communityJid');
        await this.communityQuery(communityJid, 'set', [
            { tag: 'links', attrs: {}, content: [{ tag: 'link', attrs: { link_type: 'sub_group', jid: groupJid } }] }
        ]);
    }
    async communityUnlinkGroup(groupJid, communityJid) {
        assertNonEmptyString(groupJid, 'communityUnlinkGroup groupJid');
        assertNonEmptyString(communityJid, 'communityUnlinkGroup communityJid');
        await this.communityQuery(communityJid, 'set', [
            { tag: 'unlink', attrs: { unlink_type: 'sub_group', jid: groupJid } }
        ]);
    }
    /**
     * The group-metadata read the linked-groups flow needs first:
     * the caller's jid may be a sub-group, and only its full group
     * node names the linked parent community.
     */
    async fetchGroupMetadata(jid) {
        const result = await this.communityQuery(jid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }]);
        return parseGroupNode(childOf(result, 'group'));
    }
    async communityFetchLinkedGroups(jid) {
        assertNonEmptyString(jid, 'communityFetchLinkedGroups jid');
        const groupMetadata = await this.fetchGroupMetadata(jid);
        const linkedParent = groupMetadata.linkedParent;
        const communityJid = linkedParent ?? normalizeId(jid);
        const result = await this.communityQuery(communityJid, 'get', [{ tag: 'sub_groups', attrs: {} }]);
        const subGroupsNode = childOf(result, 'sub_groups');
        if (!subGroupsNode) {
            throw new KernelError('communities/invalid-response', 'linked groups response carried no sub_groups node', {});
        }
        const linkedGroups = [];
        for (const groupNode of childrenNamed(subGroupsNode, 'group').slice(0, MAX_COMMUNITIES)) {
            const rawId = attrOf(groupNode, 'id');
            if (!rawId) {
                continue;
            }
            const entry = { id: normalizeId(rawId), subject: attrOf(groupNode, 'subject') ?? '' };
            const creationRaw = attrOf(groupNode, 'creation');
            if (creationRaw !== undefined) {
                const creation = Number(creationRaw);
                if (!Number.isNaN(creation)) {
                    entry.creation = creation;
                }
            }
            const owner = attrOf(groupNode, 'creator');
            if (owner !== undefined) {
                entry.owner = owner;
            }
            const sizeRaw = attrOf(groupNode, 'size');
            if (sizeRaw !== undefined) {
                const size = Number(sizeRaw);
                if (!Number.isNaN(size)) {
                    entry.size = size;
                }
            }
            linkedGroups.push(entry);
        }
        return { communityJid, isCommunity: linkedParent === undefined, linkedGroups };
    }
    async communityLeave(id) {
        assertNonEmptyString(id, 'communityLeave id');
        await this.communityQuery(GROUP_SERVER_JID, 'set', [
            { tag: 'leave', attrs: {}, content: [{ tag: 'community', attrs: { id } }] }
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
        const node = childOf(result, 'membership_approval_requests');
        if (!node) {
            throw new KernelError('communities/invalid-response', 'approval requests response carried no membership_approval_requests node', {});
        }
        // The request entries are plain attribute records on the
        // wire; copy only string attributes into a fresh record so
        // the caller never receives the response node's own map.
        return childrenNamed(node, 'membership_approval_request')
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
            throw new KernelError('service/invalid-request', "communityRequestParticipantsUpdate action must be 'approve' or 'reject'", {});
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
        const actionNode = childOf(childOf(result, 'membership_requests_action'), action);
        return parseParticipantOutcomes(actionNode, 'communityRequestParticipantsUpdate');
    }
    async communityParticipantsUpdate(jid, participants, action) {
        assertNonEmptyString(jid, 'communityParticipantsUpdate jid');
        assertParticipants(participants, 'communityParticipantsUpdate');
        if (action !== 'add' && action !== 'remove' && action !== 'promote' && action !== 'demote') {
            throw new KernelError('service/invalid-request', "communityParticipantsUpdate action must be 'add', 'remove', 'promote' or 'demote'", {});
        }
        const result = await this.communityQuery(jid, 'set', [
            {
                tag: action,
                attrs: {},
                content: participants.map((participant) => ({ tag: 'participant', attrs: { jid: participant } }))
            }
        ]);
        return parseParticipantOutcomes(childOf(result, action), 'communityParticipantsUpdate');
    }
    async communityUpdateDescription(jid, description) {
        assertNonEmptyString(jid, 'communityUpdateDescription jid');
        if (description !== undefined && typeof description !== 'string') {
            throw new KernelError('service/invalid-request', 'communityUpdateDescription description must be a string when present', {});
        }
        // The write carries the current description id as `prev`
        // when the server issued one, so it must be read first.
        const current = await this.communityMetadata(jid);
        const prev = current.descriptionId;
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
        const code = attrOf(childOf(result, 'invite'), 'code');
        if (!code) {
            throw new KernelError('communities/invalid-response', 'invite response carried no code', {});
        }
        return code;
    }
    async communityRevokeInvite(jid) {
        assertNonEmptyString(jid, 'communityRevokeInvite jid');
        const result = await this.communityQuery(jid, 'set', [{ tag: 'invite', attrs: {} }]);
        const code = attrOf(childOf(result, 'invite'), 'code');
        if (!code) {
            throw new KernelError('communities/invalid-response', 'revoke invite response carried no code', {});
        }
        return code;
    }
    async communityAcceptInvite(code) {
        assertNonEmptyString(code, 'communityAcceptInvite code');
        const result = await this.communityQuery(GROUP_SERVER_JID, 'set', [{ tag: 'invite', attrs: { code } }]);
        const joined = attrOf(childOf(result, 'community'), 'jid');
        if (!joined) {
            throw new KernelError('communities/invalid-response', 'accept invite response carried no community jid', {});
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
            throw new KernelError('service/invalid-request', 'communityAcceptInviteV4 requires an invite message key', {});
        }
        assertNonEmptyString(key.chat, 'communityAcceptInviteV4 key.chat');
        if (typeof inviteMessage !== 'object' || inviteMessage === null) {
            throw new KernelError('service/invalid-request', 'communityAcceptInviteV4 requires an invite message', {});
        }
        assertNonEmptyString(inviteMessage.groupJid, 'communityAcceptInviteV4 inviteMessage.groupJid');
        assertNonEmptyString(inviteMessage.inviteCode, 'communityAcceptInviteV4 inviteMessage.inviteCode');
        if (inviteMessage.inviteExpiration !== undefined &&
            (typeof inviteMessage.inviteExpiration !== 'number' || !Number.isFinite(inviteMessage.inviteExpiration))) {
            throw new KernelError('service/invalid-request', 'communityAcceptInviteV4 inviteExpiration must be a finite number when present', {});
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
        const from = attrOf(result, 'from');
        if (!from) {
            throw new KernelError('communities/invalid-response', 'accept invite response carried no sender jid', {});
        }
        return from;
    }
    async communityGetInviteInfo(code) {
        assertNonEmptyString(code, 'communityGetInviteInfo code');
        const result = await this.communityQuery(GROUP_SERVER_JID, 'get', [{ tag: 'invite', attrs: { code } }]);
        return parseCommunityNode(childOf(result, 'community'));
    }
    async communityToggleEphemeral(jid, expiration) {
        assertNonEmptyString(jid, 'communityToggleEphemeral jid');
        // An invalid duration must not collapse to 0, which would
        // silently DISABLE disappearing messages; refuse it at the
        // boundary instead (mirrors the group guard).
        if (typeof expiration !== 'number' || !Number.isSafeInteger(expiration) || expiration < 0 || expiration > MAX_EPHEMERAL_DURATION_SECONDS) {
            throw new KernelError('service/invalid-request', `communityToggleEphemeral expiration must be a safe integer between 0 and ${MAX_EPHEMERAL_DURATION_SECONDS}`, {});
        }
        const child = expiration > 0 ? { tag: 'ephemeral', attrs: { expiration: String(expiration) } } : { tag: 'not_ephemeral', attrs: {} };
        await this.communityQuery(jid, 'set', [child]);
    }
    async communitySettingUpdate(jid, setting) {
        assertNonEmptyString(jid, 'communitySettingUpdate jid');
        if (setting !== 'announcement' && setting !== 'not_announcement' && setting !== 'locked' && setting !== 'unlocked') {
            throw new KernelError('service/invalid-request', "communitySettingUpdate setting must be 'announcement', 'not_announcement', 'locked' or 'unlocked'", {});
        }
        await this.communityQuery(jid, 'set', [{ tag: setting, attrs: {} }]);
    }
    async communityMemberAddMode(jid, mode) {
        assertNonEmptyString(jid, 'communityMemberAddMode jid');
        if (mode !== 'admin_add' && mode !== 'all_member_add') {
            throw new KernelError('service/invalid-request', "communityMemberAddMode mode must be 'admin_add' or 'all_member_add'", {});
        }
        await this.communityQuery(jid, 'set', [{ tag: 'member_add_mode', attrs: {}, content: mode }]);
    }
    async communityJoinApprovalMode(jid, mode) {
        assertNonEmptyString(jid, 'communityJoinApprovalMode jid');
        if (mode !== 'on' && mode !== 'off') {
            throw new KernelError('service/invalid-request', "communityJoinApprovalMode mode must be 'on' or 'off'", {});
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
        const result = await this.communityQuery(GROUP_SERVER_JID, 'get', [
            {
                tag: 'participating',
                attrs: {},
                content: [
                    { tag: 'participants', attrs: {} },
                    { tag: 'description', attrs: {} }
                ]
            }
        ]);
        const communitiesNode = childOf(result, 'communities');
        if (!communitiesNode) {
            throw new KernelError('communities/invalid-response', 'participating response carried no communities node', {});
        }
        const data = {};
        for (const communityNode of childrenNamed(communitiesNode, 'community').slice(0, MAX_COMMUNITIES)) {
            try {
                const metadata = parseCommunityNode(communityNode);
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
//# sourceMappingURL=communities.js.map