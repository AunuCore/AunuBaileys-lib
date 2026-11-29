"use strict";
// Inbound notification service.
//
// The server pushes state changes as <notification> stanzas: group
// membership and metadata changes, chat changes, and app-state dirty
// marks. Without a subscriber these stanzas fall through the session
// router unparsed and unacknowledged — and an unacknowledged
// notification is redelivered, so every stanza handled here is acked
// in a finally block, parse outcome regardless.
//
// Notifications are peer input: every attribute and child is guarded
// before use, malformed shapes skip only the part they corrupt, and
// nothing in the parse path may throw out of the handler.
Object.defineProperty(exports, "__esModule", { value: true });
exports.NotificationsService = void 0;
const iq_js_1 = require("./iq.js");
/** Bounded fan-out: one stanza never produces unbounded work. */
const MAX_CHILDREN = 1024;
const MAX_PARTICIPANTS = 1024;
const PARTICIPANT_ACTIONS = ['add', 'remove', 'promote', 'demote'];
const isParticipantAction = (tag) => PARTICIPANT_ACTIONS.includes(tag);
class NotificationsService {
    port;
    bus;
    options;
    name = 'notifications';
    offs = [];
    constructor(port, bus, options = {}) {
        this.port = port;
        this.bus = bus;
        this.options = options;
    }
    start() {
        if (this.offs.length > 0) {
            return;
        }
        const off = this.port.onNode('notification', (node) => {
            void this.handle(node).catch(() => {
                // handle() guards its whole body and acks in a finally;
                // this catch is the last line against an orphaned
                // rejection escaping into the receive loop.
            });
        });
        this.offs.push(off);
    }
    dispose() {
        for (const off of this.offs.splice(0)) {
            off();
        }
    }
    async handle(node) {
        const from = (0, iq_js_1.attrOf)(node, 'from');
        const id = (0, iq_js_1.attrOf)(node, 'id');
        try {
            if (from) {
                this.parse(node, from);
            }
        }
        catch {
            // The parse helpers are defensive by construction; anything
            // that still slips through must not cost the stanza its ack.
        }
        finally {
            if (from && id) {
                this.sendAck(node, from, id);
            }
        }
    }
    sendAck(node, from, id) {
        try {
            const type = (0, iq_js_1.attrOf)(node, 'type');
            const participant = (0, iq_js_1.attrOf)(node, 'participant');
            this.port.sendNode({
                tag: 'ack',
                attrs: {
                    class: 'notification',
                    id,
                    to: from,
                    ...(type ? { type } : {}),
                    ...(participant ? { participant } : {})
                }
            });
        }
        catch {
            // A failed ack is a missed redelivery guard, never a crash.
        }
    }
    parse(node, from) {
        const type = (0, iq_js_1.attrOf)(node, 'type');
        // The group notification type on the wire is 'w:gp2'. 'w:g2' is
        // the group iq namespace, not a verified notification type; it
        // stays accepted as an alias because the parse is identical, the
        // stanza is acked either way, and dropping it would silently
        // discard any peer that does send it.
        if (type === 'w:gp2' || type === 'w:g2') {
            this.parseGroupNotification(node, from);
        }
        else if (type === 'w:chat') {
            // No wire evidence for this type was found in the recorded
            // protocol facts; the branch is retained defensively because
            // it fabricates nothing (it echoes only the stanza sender)
            // and removing it would drop a previously handled shape.
            this.bus?.emit('chats.update', { chats: [{ id: from }] });
        }
        else if (type === 'account_sync') {
            this.parseAccountSync(node);
        }
        // Unknown types carry no event; the ack in handle() still applies.
    }
    parseGroupNotification(node, from) {
        for (const child of (0, iq_js_1.childrenOf)(node).slice(0, MAX_CHILDREN)) {
            if (isParticipantAction(child.tag)) {
                const participants = [];
                for (const entry of (0, iq_js_1.childrenNamed)(child, 'participant').slice(0, MAX_PARTICIPANTS)) {
                    const jid = (0, iq_js_1.attrOf)(entry, 'jid');
                    if (jid) {
                        participants.push(jid);
                    }
                }
                this.bus?.emit('group-participants.update', { id: from, participants, action: child.tag });
            }
            else if (child.tag === 'subject') {
                const subject = (0, iq_js_1.attrOf)(child, 'subject');
                if (subject) {
                    this.bus?.emit('groups.update', { groups: [{ id: from, subject }] });
                }
            }
            else if (child.tag === 'description') {
                const description = (0, iq_js_1.textOf)((0, iq_js_1.childOf)(child, 'body')) ?? (0, iq_js_1.textOf)(child) ?? (0, iq_js_1.attrOf)(child, 'desc');
                this.bus?.emit('groups.update', {
                    groups: [{ id: from, ...(description !== undefined ? { description } : {}) }]
                });
            }
            else if (child.tag === 'request' || child.tag === 'membership_approval_request') {
                const participant = (0, iq_js_1.attrOf)(child, 'jid') ?? (0, iq_js_1.attrOf)((0, iq_js_1.childOf)(child, 'participant'), 'jid');
                this.bus?.emit('group.join-request', {
                    id: from,
                    ...(participant ? { participant } : {}),
                    action: child.tag
                });
            }
            else if (child.tag === 'announcement' || child.tag === 'not_announcement') {
                this.bus?.emit('groups.update', { groups: [{ id: from, announce: child.tag === 'announcement' }] });
            }
            else if (child.tag === 'locked' || child.tag === 'unlocked') {
                this.bus?.emit('groups.update', { groups: [{ id: from, restrict: child.tag === 'locked' }] });
            }
            else if (child.tag === 'ephemeral') {
                const ephemeralDuration = (0, iq_js_1.sanitizeInt)((0, iq_js_1.attrOf)(child, 'expiration'), 0);
                this.bus?.emit('groups.update', { groups: [{ id: from, ephemeralDuration }] });
            }
            else if (child.tag === 'not_ephemeral') {
                this.bus?.emit('groups.update', { groups: [{ id: from, ephemeralDuration: 0 }] });
            }
            else if (child.tag === 'member_add_mode') {
                const mode = (0, iq_js_1.textOf)(child);
                if (mode !== undefined) {
                    this.bus?.emit('groups.update', {
                        groups: [{ id: from, memberAddMode: mode === 'all_member_add' ? 'all_member' : 'admin' }]
                    });
                }
            }
            else if (child.tag === 'membership_approval_mode') {
                const state = (0, iq_js_1.attrOf)((0, iq_js_1.childOf)(child, 'group_join'), 'state');
                this.bus?.emit('groups.update', {
                    groups: [{ id: from, joinApprovalMode: state !== undefined ? state === 'on' : true }]
                });
            }
            else if (child.tag === 'member_tag') {
                const participant = (0, iq_js_1.attrOf)((0, iq_js_1.childOf)(child, 'participant'), 'jid') ?? (0, iq_js_1.attrOf)(child, 'jid');
                this.bus?.emit('group.member-tag.update', {
                    id: from,
                    ...(participant ? { participant } : {})
                });
            }
            // Any other child (including invite/create, which carry no
            // field in the existing group update shape) is ignored; the
            // stanza is still acked.
        }
    }
    parseAccountSync(node) {
        for (const collection of (0, iq_js_1.childrenNamed)(node, 'collection').slice(0, MAX_CHILDREN)) {
            if ((0, iq_js_1.attrOf)(collection, 'type') !== 'dirty') {
                continue;
            }
            const name = (0, iq_js_1.attrOf)(collection, 'name');
            if (name) {
                this.options.onAppStateDirty?.(name);
            }
        }
    }
}
exports.NotificationsService = NotificationsService;
//# sourceMappingURL=notifications.js.map