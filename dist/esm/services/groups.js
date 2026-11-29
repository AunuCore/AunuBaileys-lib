// Group domain service.
//
// Wire facts (namespace, stanza shapes, response layout) follow the
// recorded protocol facts for the 'w:g2' namespace; the parsing and
// error policy are this layer's own: a response without the expected
// payload node is a structured error, and per-participant outcomes are
// read from the response stanza — a participant the server marks with
// an error attribute keeps that status, never a fabricated '200'.
import { randomBytes } from 'node:crypto';
import { KernelError } from '../kernel/errors.js';
import { GROUP_SERVER_JID, IqClient, attrOf, childOf, childrenNamed, participantIdOf, sanitizeInt, textOf } from './iq.js';
const MAX_PARTICIPANTS = 1024;
const newKey = () => randomBytes(10).toString('hex');
/** Parse one <group> node into metadata; throws a structured error when malformed. */
export const parseGroupNode = (group) => {
    if (!group) {
        throw new KernelError('groups/invalid-response', 'group response carried no group node', {});
    }
    const rawId = attrOf(group, 'id');
    if (!rawId) {
        throw new KernelError('groups/invalid-response', 'group node carried no id', {});
    }
    const id = rawId.includes('@') ? rawId : `${rawId}@g.us`;
    const descNode = childOf(group, 'description');
    const participants = [];
    for (const entry of childrenNamed(group, 'participant').slice(0, MAX_PARTICIPANTS)) {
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
    const metadata = {
        id,
        subject: attrOf(group, 'subject') ?? '',
        size: attrOf(group, 'size') !== undefined ? sanitizeInt(attrOf(group, 'size'), participants.length) : participants.length,
        participants,
        announce: childOf(group, 'announcement') !== undefined,
        restrict: childOf(group, 'locked') !== undefined,
        joinApprovalMode: childOf(group, 'membership_approval_mode') !== undefined,
        memberAddMode: textOf(childOf(group, 'member_add_mode')) === 'all_member_add' ? 'all_member' : 'admin',
        isCommunity: childOf(group, 'parent') !== undefined
    };
    const owner = attrOf(group, 'creator');
    if (owner !== undefined) {
        metadata.owner = owner;
    }
    const creation = attrOf(group, 'creation');
    if (creation !== undefined) {
        metadata.creation = sanitizeInt(creation, 0);
    }
    const ephemeral = attrOf(childOf(group, 'ephemeral'), 'expiration');
    if (ephemeral !== undefined) {
        metadata.ephemeralDuration = sanitizeInt(ephemeral, 0);
    }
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
    const linkedParent = attrOf(childOf(group, 'linked_parent'), 'jid');
    if (linkedParent !== undefined) {
        metadata.linkedParent = linkedParent;
    }
    return metadata;
};
const parseMetadataResponse = (result) => {
    return parseGroupNode(childOf(result, 'group'));
};
export class GroupsService {
    port;
    bus;
    name = 'groups';
    iq;
    constructor(port, bus) {
        this.port = port;
        this.bus = bus;
        this.iq = new IqClient(port);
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
            throw new KernelError('service/invalid-request', `createGroup accepts at most ${MAX_PARTICIPANTS} participants per group, got ${participants.length}`, { count: participants.length, max: MAX_PARTICIPANTS });
        }
        const result = await this.groupQuery(GROUP_SERVER_JID, 'set', [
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
        await this.groupQuery(GROUP_SERVER_JID, 'set', [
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
            throw new KernelError('service/invalid-request', 'participantsUpdate requires at least one participant', {});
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
            const node = childOf(result, action);
            if (!node) {
                throw new KernelError('groups/invalid-response', `participants update response carried no <${action}> node`, { action });
            }
            // An entry without a jid names no participant, so it earns no
            // outcome at all — reporting it with the default '200' would
            // fabricate a success the server never stated.
            const batchOutcomes = [];
            for (const entry of childrenNamed(node, 'participant')) {
                const entryJid = attrOf(entry, 'jid');
                if (!entryJid) {
                    continue;
                }
                batchOutcomes.push({ jid: entryJid, status: attrOf(entry, 'error') ?? '200' });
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
        const code = attrOf(childOf(result, 'invite'), 'code');
        if (!code) {
            throw new KernelError('groups/invalid-response', 'invite response carried no code', {});
        }
        return code;
    }
    async revokeInviteCode(jid) {
        const result = await this.groupQuery(jid, 'set', [{ tag: 'invite', attrs: {} }]);
        const code = attrOf(childOf(result, 'invite'), 'code');
        if (!code) {
            throw new KernelError('groups/invalid-response', 'revoke invite response carried no code', {});
        }
        return code;
    }
    async acceptInvite(code) {
        const result = await this.groupQuery(GROUP_SERVER_JID, 'set', [{ tag: 'invite', attrs: { code } }]);
        const joined = attrOf(childOf(result, 'group'), 'jid');
        if (!joined) {
            throw new KernelError('groups/invalid-response', 'accept invite response carried no group jid', {});
        }
        return joined;
    }
    async acceptInviteWithStatus(code) {
        const result = await this.groupQuery(GROUP_SERVER_JID, 'set', [{ tag: 'invite', attrs: { code } }]);
        const groupNode = childOf(result, 'group');
        if (groupNode) {
            const joined = { status: 'joined' };
            const jid = attrOf(groupNode, 'jid');
            if (jid !== undefined) {
                joined.jid = jid;
            }
            return joined;
        }
        const approvalNode = childOf(result, 'membership_approval_request');
        if (approvalNode) {
            const pending = { status: 'pending' };
            const jid = attrOf(approvalNode, 'jid');
            if (jid !== undefined) {
                pending.jid = jid;
            }
            return pending;
        }
        throw new KernelError('groups/invalid-response', 'accept invite response carried neither a group nor an approval request node', {});
    }
    async getInviteInfo(code) {
        const result = await this.groupQuery(GROUP_SERVER_JID, 'get', [{ tag: 'invite', attrs: { code } }]);
        return parseMetadataResponse(result);
    }
    async settingUpdate(jid, setting) {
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
        const duration = sanitizeInt(durationSeconds, 0);
        const child = duration > 0 ? { tag: 'ephemeral', attrs: { expiration: String(duration) } } : { tag: 'not_ephemeral', attrs: {} };
        await this.groupQuery(jid, 'set', [child]);
        this.bus?.emit('groups.update', { groups: [{ id: jid, ephemeralDuration: duration }] });
    }
    async joinApprovalMode(jid, on) {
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
        await this.groupQuery(jid, 'set', [
            { tag: 'member_add_mode', attrs: {}, content: mode === 'all_member' ? 'all_member_add' : 'admin_add' }
        ]);
        this.bus?.emit('groups.update', { groups: [{ id: jid, memberAddMode: mode }] });
    }
    async fetchAllParticipating() {
        const result = await this.iq.queryIq({
            to: GROUP_SERVER_JID,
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
        const groupsNode = childOf(result, 'groups');
        if (!groupsNode) {
            throw new KernelError('groups/invalid-response', 'participating response carried no groups node', {});
        }
        const data = {};
        for (const groupNode of childrenNamed(groupsNode, 'group')) {
            try {
                const meta = parseGroupNode(groupNode);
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
//# sourceMappingURL=groups.js.map