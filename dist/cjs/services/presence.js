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
const iq_js_1 = require("./iq.js");
/**
 * HB-1018 addendum 13: a whitespace-only identifier names nobody,
 * yet the length-only/truthy guards below let ' ' depart as a
 * chatstate/subscribe target and surface as a phantom presence id.
 * Identifiers refuse whitespace anywhere (the chats/newsletter
 * shape), inbound and outbound alike.
 */
// HB-1018 addendum 24 / HB-982 addendum 17: control bytes and
// overlong ids name nobody either (shared predicate).
const isNonBlankId = iq_js_1.isCleanIdentifier;
/** The sender of a stanza: peer data, so a missing, empty or blank `from` is dropped, never trusted. */
const peerId = (node) => {
    const from = node.attrs?.from;
    return isNonBlankId(from) ? from : undefined;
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
        // HB-889: subscribe into locals and commit only when BOTH
        // subscriptions exist — when the chatstate subscription
        // threw, the presence handle used to stay assigned, so the
        // idempotency guard above read the half-started service as
        // started and a retry returned normally without ever
        // subscribing chatstate. On failure the first subscription
        // is rolled back and a retry starts from zero.
        const presenceUnsubscribe = this.port.onNode('presence', (node) => {
            try {
                this.handlePresence(node);
            }
            catch {
                // Peer data must never break the receive loop: a stanza
                // that cannot be read is dropped, not thrown.
            }
        });
        let chatstateUnsubscribe;
        try {
            chatstateUnsubscribe = this.port.onNode('chatstate', (node) => {
                try {
                    this.handleChatstate(node);
                }
                catch {
                    // See above.
                }
            });
        }
        catch (error) {
            presenceUnsubscribe();
            throw error;
        }
        this.presenceUnsubscribe = presenceUnsubscribe;
        this.chatstateUnsubscribe = chatstateUnsubscribe;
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
        const hasParticipant = isNonBlankId(participant);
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
            // HB-1004 add. 37: snapshot the identity fields exactly
            // once — the guard read me.id and the emit read it again,
            // so a getter flipping to '' between the reads emitted
            // the phantom empty-id presence.update HB-686 prevents
            // (and a non-string name would throw raw on replace).
            const meId = me?.id;
            const name = me?.name;
            if (!isNonBlankId(meId)) {
                throw new errors_js_1.KernelError('service/not-authenticated', 'cannot send a presence update before the session identity is known', {});
            }
            this.port.sendNode({
                tag: 'presence',
                attrs: { type, ...(typeof name === 'string' && name ? { name: name.replace(/@/g, '') } : {}) }
            });
            this.bus?.emit('presence.update', { id: meId, presences: {} });
            return;
        }
        // HB-761: only the recorded chatstate types may reach the
        // wire; any other value (a JS caller's 'typing', 'online' or
        // a number) used to be forwarded verbatim as the child tag.
        if (type !== 'composing' && type !== 'recording' && type !== 'paused') {
            throw new errors_js_1.KernelError('service/invalid-request', `presence type "${String(type)}" is not a recorded presence or chatstate type`, {});
        }
        // HB-867: the guard must refuse every jid that is not a
        // non-empty string, not just the falsy ones — a truthy
        // non-string (42, {}) passed `!jid`, and the encoder then
        // dropped the `to` attribute, so an untargeted chatstate
        // departed while the call resolved as a success.
        if (!isNonBlankId(jid)) {
            throw new errors_js_1.KernelError('service/invalid-request', `presence type "${type}" is a chatstate and requires a target jid`, { type });
        }
        const meId = this.port.creds()?.me?.id;
        if (!isNonBlankId(meId)) {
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
        // HB-867: this fire-and-forget send has no response that
        // could fail loudly, so an unguarded jid went out with its
        // `to` dropped by the encoder (non-string) or empty
        // verbatim — and the call still resolved as a success.
        // Refuse anything but a non-empty string at the boundary.
        if (!isNonBlankId(jid)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'presenceSubscribe requires a non-empty string jid', {});
        }
        this.port.sendNode({
            tag: 'presence',
            attrs: { to: jid, type: 'subscribe' }
        });
    }
}
exports.PresenceService = PresenceService;
//# sourceMappingURL=presence.js.map