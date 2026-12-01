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
exports.GroupsService = exports.parseGroupNode = void 0;
const node_crypto_1 = require("node:crypto");
const errors_js_1 = require("../kernel/errors.js");
const iq_js_1 = require("./iq.js");
const MAX_PARTICIPANTS = 1024;
/** Cap on groups taken from one participating-groups result (invariant A: every collection is bounded). */
const MAX_PARTICIPATING_GROUPS = 2048;
/** Longest disappearing-message duration the server offers (90 days). */
const MAX_EPHEMERAL_DURATION_SECONDS = 7_776_000;
const newKey = () => (0, node_crypto_1.randomBytes)(10).toString('hex');
/** Parse one <group> node into metadata; throws a structured error when malformed. */
const parseGroupNode = (group) => {
    if (!group) {
        throw new errors_js_1.KernelError('groups/invalid-response', 'group response carried no group node', {});
    }
    const rawId = (0, iq_js_1.attrOf)(group, 'id');
    if (!rawId) {
        throw new errors_js_1.KernelError('groups/invalid-response', 'group node carried no id', {});
    }
    const id = rawId.includes('@') ? rawId : `${rawId}@g.us`;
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
        metadata.creation = (0, iq_js_1.sanitizeInt)(creation, 0);
    }
    const ephemeral = (0, iq_js_1.attrOf)((0, iq_js_1.childOf)(group, 'ephemeral'), 'expiration');
    if (ephemeral !== undefined) {
        metadata.ephemeralDuration = (0, iq_js_1.sanitizeInt)(ephemeral, 0);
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
    return metadata;
};
exports.parseGroupNode = parseGroupNode;
const parseMetadataResponse = (result) => {
    return (0, exports.parseGroupNode)((0, iq_js_1.childOf)(result, 'group'));
};
class GroupsService {
    port;
    bus;
    name = 'groups';
    iq;
    constructor(port, bus) {
        this.port = port;
        this.bus = bus;
        this.iq = new iq_js_1.IqClient(port);
    }
    start() { }
    dispose() { }
    groupQuery(jid, type, children) {
        return this.iq.queryIq({ to: jid, xmlns: 'w:g2', type, children });
    }
    async getGroupMetadata(jid) {
        const result = await this.groupQuery(jid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }]);
        return parseMetadataResponse(result);
    }
    async createGroup(subject, participants) {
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
        const metadata = parseMetadataResponse(result);
        this.bus?.emit('groups.upsert', { groups: [metadata] });
        return metadata;
    }
    async leaveGroup(jid) {
        await this.groupQuery(iq_js_1.GROUP_SERVER_JID, 'set', [
            { tag: 'leave', attrs: {}, content: [{ tag: 'group', attrs: { id: jid } }] }
        ]);
    }
    async updateSubject(jid, subject) {
        await this.groupQuery(jid, 'set', [{ tag: 'subject', attrs: {}, content: new TextEncoder().encode(subject) }]);
        this.bus?.emit('groups.update', { groups: [{ id: jid, subject }] });
    }
    async updateDescription(jid, description) {
        const metadata = await this.getGroupMetadata(jid);
        const prev = metadata.descriptionId;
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
        this.bus?.emit('groups.update', { groups: [{ id: jid, ...(description !== undefined ? { description } : {}) }] });
    }
    async participantsUpdate(jid, participants, action) {
        if (!Array.isArray(participants) || participants.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'participantsUpdate requires at least one participant', {});
        }
        // One stanza carries at most MAX_PARTICIPANTS participants: send
        // a larger list as successive stanzas, merge the outcomes, and
        // emit one update per batch that actually reached the server, so
        // no requested participant is silently dropped.
        const outcomes = [];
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
            this.bus?.emit('group-participants.update', {
                id: jid,
                participants: batchOutcomes.map((entry) => entry.jid),
                action
            });
        }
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
            throw new errors_js_1.KernelError('groups/invalid-response', 'accept invite response carried no group jid', {});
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
        if (setting.announce !== undefined && typeof setting.announce !== 'boolean') {
            throw new errors_js_1.KernelError('service/invalid-request', 'group settingUpdate announce must be a boolean when present', {});
        }
        if (setting.restrict !== undefined && typeof setting.restrict !== 'boolean') {
            throw new errors_js_1.KernelError('service/invalid-request', 'group settingUpdate restrict must be a boolean when present', {});
        }
        if (setting.announce !== undefined) {
            await this.groupQuery(jid, 'set', [{ tag: setting.announce ? 'announcement' : 'not_announcement', attrs: {} }]);
        }
        if (setting.restrict !== undefined) {
            await this.groupQuery(jid, 'set', [{ tag: setting.restrict ? 'locked' : 'unlocked', attrs: {} }]);
        }
        if (setting.announce !== undefined || setting.restrict !== undefined) {
            this.bus?.emit('groups.update', {
                groups: [
                    {
                        id: jid,
                        ...(setting.announce !== undefined ? { announce: setting.announce } : {}),
                        ...(setting.restrict !== undefined ? { restrict: setting.restrict } : {})
                    }
                ]
            });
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
        await this.groupQuery(jid, 'set', [child]);
        this.bus?.emit('groups.update', { groups: [{ id: jid, ephemeralDuration: duration }] });
    }
    async joinApprovalMode(jid, on) {
        // HB-729: a truthy non-boolean ('false') used to send state "on".
        if (typeof on !== 'boolean') {
            throw new errors_js_1.KernelError('service/invalid-request', 'joinApprovalMode on must be a boolean', {});
        }
        await this.groupQuery(jid, 'set', [
            {
                tag: 'membership_approval_mode',
                attrs: {},
                content: [{ tag: 'group_join', attrs: { state: on ? 'on' : 'off' } }]
            }
        ]);
        this.bus?.emit('groups.update', { groups: [{ id: jid, joinApprovalMode: on }] });
    }
    async memberAddMode(jid, mode) {
        // HB-729: any unrecorded mode used to fall through to 'admin_add'.
        if (mode !== 'admin' && mode !== 'all_member') {
            throw new errors_js_1.KernelError('service/invalid-request', "memberAddMode mode must be 'admin' or 'all_member'", {});
        }
        await this.groupQuery(jid, 'set', [
            { tag: 'member_add_mode', attrs: {}, content: mode === 'all_member' ? 'all_member_add' : 'admin_add' }
        ]);
        this.bus?.emit('groups.update', { groups: [{ id: jid, memberAddMode: mode }] });
    }
    async fetchAllParticipating() {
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