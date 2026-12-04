"use strict";
// Presence domain service.
//
// Two different wire shapes share this surface (protocol facts):
// 'available'/'unavailable' are global presence stanzas, while
// 'composing'/'recording'/'paused' are per-chat chatstate stanzas that
// require a target chat and carry the sender as `from`. 'recording' is
// a composing chatstate with media="audio".
Object.defineProperty(exports, "__esModule", { value: true });
exports.PresenceService = void 0;
const errors_js_1 = require("../kernel/errors.js");
/** The sender of a stanza: peer data, so a missing or empty `from` is dropped, never trusted. */
const peerId = (node) => {
    const from = node.attrs?.from;
    return typeof from === 'string' && from.length > 0 ? from : undefined;
};
/**
 * Map one chatstate child to a presence type. Only the first child with
 * a recognised tag counts; anything else (unknown tags, non-node
 * entries) is ignored so a malformed stanza stays silent.
 */
const chatstatePresence = (child) => {
    if (typeof child !== 'object' || child === null) {
        return undefined;
    }
    if (child.tag === 'paused') {
        return 'paused';
    }
    if (child.tag !== 'composing') {
        return undefined;
    }
    return child.attrs?.media === 'audio' ? 'recording' : 'composing';
};
class PresenceService {
    port;
    bus;
    name = 'presence';
    presenceUnsubscribe;
    chatstateUnsubscribe;
    constructor(port, bus) {
        this.port = port;
        this.bus = bus;
        // HB-814: refuse a missing port at construction with a
        // structured error instead of letting start() throw a raw
        // TypeError (mirrors the HB-776/HB-785 service guards).
        if (typeof port !== 'object' || port === null) {
            throw new errors_js_1.KernelError('service/invalid-request', 'PresenceService requires a session port', {});
        }
    }
    start() {
        if (this.presenceUnsubscribe !== undefined) {
            return;
        }
        this.presenceUnsubscribe = this.port.onNode('presence', (node) => {
            try {
                this.handlePresence(node);
            }
            catch {
                // Peer data must never break the receive loop: a stanza
                // that cannot be read is dropped, not thrown.
            }
        });
        this.chatstateUnsubscribe = this.port.onNode('chatstate', (node) => {
            try {
                this.handleChatstate(node);
            }
            catch {
                // See above.
            }
        });
    }
    dispose() {
        this.presenceUnsubscribe?.();
        this.presenceUnsubscribe = undefined;
        this.chatstateUnsubscribe?.();
        this.chatstateUnsubscribe = undefined;
    }
    handlePresence(node) {
        const from = peerId(node);
        if (from === undefined) {
            return;
        }
        const rawType = node.attrs?.type;
        const type = typeof rawType === 'string' && rawType.length > 0 ? rawType : undefined;
        // A stanza without a type attribute is the wire's default shape
        // and means the peer is available; the type attribute is only
        // written for the other states and the handshakes.
        if (type === undefined) {
            this.emitPresence(from, 'available');
            return;
        }
        // Subscription handshakes (subscribe/subscribed/unsubscribe and
        // friends) carry no presence state of their own; only the
        // server's availability answer is surfaced.
        if (type !== 'available' && type !== 'unavailable') {
            return;
        }
        this.emitPresence(from, type);
    }
    handleChatstate(node) {
        const from = peerId(node);
        if (from === undefined || !Array.isArray(node.content)) {
            return;
        }
        // A group chatstate is addressed from the group JID, but the
        // peer actually typing is named by the participant attribute.
        // HB-752: without a participant there is no typer to name, so
        // the stanza is dropped instead of attributing the typing
        // state to the group itself. The 1:1 fallback to `from` stays.
        const participant = node.attrs?.participant;
        const hasParticipant = typeof participant === 'string' && participant.length > 0;
        if (from.endsWith('@g.us') && !hasParticipant) {
            return;
        }
        const actor = hasParticipant ? participant : from;
        for (const child of node.content) {
            const mapped = chatstatePresence(child);
            if (mapped !== undefined) {
                this.emitPresence(actor, mapped);
                return;
            }
        }
    }
    emitPresence(id, lastKnownPresence) {
        this.bus?.emit('presence.update', {
            id,
            presences: { [id]: { lastKnownPresence, lastSeen: Date.now() } }
        });
    }
    async sendPresenceUpdate(type, jid) {
        if (type === 'available' || type === 'unavailable') {
            // HB-686: without a known session identity there is no id
            // to attribute the self-echo to; sending anyway produced a
            // phantom presence.update with an empty id. The chatstate
            // branch below refuses the same state, so refuse here too.
            const me = this.port.creds()?.me;
            if (!me?.id) {
                throw new errors_js_1.KernelError('service/not-authenticated', 'cannot send a presence update before the session identity is known', {});
            }
            const name = me.name;
            this.port.sendNode({
                tag: 'presence',
                attrs: { type, ...(name ? { name: name.replace(/@/g, '') } : {}) }
            });
            this.bus?.emit('presence.update', { id: me.id, presences: {} });
            return;
        }
        // HB-761: only the recorded chatstate types may reach the
        // wire; any other value (a JS caller's 'typing', 'online' or
        // a number) used to be forwarded verbatim as the child tag.
        if (type !== 'composing' && type !== 'recording' && type !== 'paused') {
            throw new errors_js_1.KernelError('service/invalid-request', `presence type "${String(type)}" is not a recorded presence or chatstate type`, {});
        }
        if (!jid) {
            throw new errors_js_1.KernelError('service/invalid-request', `presence type "${type}" is a chatstate and requires a target jid`, { type });
        }
        const meId = this.port.creds()?.me?.id;
        if (!meId) {
            throw new errors_js_1.KernelError('service/not-authenticated', 'cannot send a chatstate before the session identity is known', {});
        }
        this.port.sendNode({
            tag: 'chatstate',
            attrs: { from: meId, to: jid },
            content: [
                {
                    tag: type === 'recording' ? 'composing' : type,
                    attrs: type === 'recording' ? { media: 'audio' } : {}
                }
            ]
        });
    }
    async presenceSubscribe(jid) {
        this.port.sendNode({
            tag: 'presence',
            attrs: { to: jid, type: 'subscribe' }
        });
    }
}
exports.PresenceService = PresenceService;
//# sourceMappingURL=presence.js.map