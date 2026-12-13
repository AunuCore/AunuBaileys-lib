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
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const thenable_js_1 = require("../kernel/thenable.js");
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
/**
 * HB-795 addendum 29: one peer, several spellings (device
 * suffix, leading zeros) — the verbatim id was emitted as a
 * ghost presence identity no canonical lookup could match. The
 * canonical spelling drops the device and the leading zeros.
 */
const canonicalSpelling = (value) => {
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        return value;
    }
    const user = /^\d+$/.test(parsed.user) ? parsed.user.replace(/^0+(?=\d)/, '') : parsed.user;
    return `${user}@${parsed.server}`;
};
/** The sender of a stanza: peer data, so a missing, empty or blank `from` is dropped, never trusted. */
const peerId = (node) => {
    const from = node.attrs?.from;
    return isNonBlankId(from) ? canonicalSpelling(from) : undefined;
};
/**
 * HB-752 addendum 1: presence authority is a user address. A
 * group/newsletter/bare-domain sender states no peer presence,
 * and a chatstate participant only names the typer on a group
 * stanza — on a 1:1 stanza the sender is the typer, so a
 * participant there could only impersonate someone else.
 */
// HB-849 addendum 9: the suffix check alone let a
// non-digit userpart ('abc@s.whatsapp.net') surface as a
// presence identity. A user address carries a digit
// userpart; the canonical spelling strips its device and
// leading zeros at emit.
// HB-849 addendum 12: the digit check carried no length
// cap — a 200-digit userpart surfaced as a presence
// identity no canonical lookup could ever name (every
// sibling binding caps the segment at 32 digits). The
// cap counts significant digits: leading zeros strip
// first, exactly as the canonical spelling at emit and
// the outbound target binding below already judge it.
const isUserAddress = (jid) => {
    const parsed = (0, jid_js_1.parseJid)(jid);
    if (parsed === undefined || (parsed.server !== 's.whatsapp.net' && parsed.server !== 'lid')) {
        return false;
    }
    return /^\d+$/.test(parsed.user) && /^(?:0|[1-9][0-9]{0,31})$/.test(parsed.user.replace(/^0+(?=\d)/, ''));
};
const isGroupAddress = (jid) => jid.indexOf('@') > 0 && jid.endsWith('@g.us');
/**
 * HB-795 addendum 32: an outbound presence target departs
 * in canonical spelling — a bare digit string keys as its
 * phone-number address, a device suffix and leading zeros
 * drop (per hyphen segment for group ids), and a target
 * outside the allowed domains, or with a non-digit
 * userpart, names no chat.
 */
const canonicalPresenceTarget = (jid, allowGroup) => {
    const parsed = (0, jid_js_1.parseJid)(jid);
    if (parsed === undefined) {
        // HB-849 addendum 13: the bare branch stripped leading
        // zeros and departed without the 32-digit canonical
        // cap the parsed branch applies — a 100-digit bare
        // target left for a ghost address its parsed spelling
        // refuses. Judge the stripped form by the same cap.
        if (/^\d+$/.test(jid)) {
            const canonical = jid.replace(/^0+(?=\d)/, '');
            if (/^(?:0|[1-9][0-9]{0,31})$/.test(canonical)) {
                return `${canonical}@s.whatsapp.net`;
            }
        }
        throw new errors_js_1.KernelError('service/invalid-request', 'presence target must be a user or group jid', {});
    }
    const segments = parsed.user.split('-');
    const canonicalSegments = segments.map((segment) => (/^\d+$/.test(segment) ? segment.replace(/^0+(?=\d)/, '') : segment));
    const isUser = parsed.server === 's.whatsapp.net' || parsed.server === 'lid';
    const isGroup = parsed.server === 'g.us';
    if ((!isUser && !(allowGroup && isGroup)) ||
        canonicalSegments.some((segment) => !/^(?:0|[1-9][0-9]{0,31})$/.test(segment)) ||
        (isUser && canonicalSegments.length !== 1) ||
        // HB-849 addendum 13: a group id carries at most two
        // hyphen segments (the normalizeGroupId domain) — a
        // three-segment id departed as a ghost group target.
        (isGroup && canonicalSegments.length > 2)) {
        throw new errors_js_1.KernelError('service/invalid-request', allowGroup ? 'presence target must be a user or group jid' : 'presenceSubscribe requires a user jid', {});
    }
    return `${canonicalSegments.join('-')}@${parsed.server}`;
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
    /**
     * HB-1004 addendum 187: the bus emit slot, snapshotted and
     * bound at construction. emitPresence read `this.bus?.emit`
     * live on every call — a bus whose emit getter turned
     * hostile after construction threw raw AFTER the stanza
     * had already departed.
     */
    busEmit;
    constructor(port, bus) {
        this.port = port;
        this.bus = bus;
        // HB-814: refuse a missing port at construction with a
        // structured error instead of letting start() throw a raw
        // TypeError (mirrors the HB-776/HB-785 service guards).
        if (typeof port !== 'object' || port === null || Array.isArray(port)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'PresenceService requires a session port', {});
        }
        // HB-975 addendum 54: the required port slots
        // (onNode/sendNode/creds) and the bus were never
        // validated — a port {} constructed cleanly and
        // sendPresenceUpdate died raw after the stanza
        // had departed. HB-1004 addendum 158: the slot
        // reads are pinned under a guard.
        for (const slot of ['onNode', 'sendNode', 'creds']) {
            let slotValue;
            try {
                slotValue = port[slot];
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', `PresenceService port.${slot} could not be read`, {});
            }
            if (typeof slotValue !== 'function') {
                throw new errors_js_1.KernelError('service/invalid-request', `PresenceService port.${slot} must be a function`, {});
            }
        }
        if (bus !== undefined) {
            if (typeof bus !== 'object' || bus === null || Array.isArray(bus)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'PresenceService bus must be an event bus with an emit() method', {});
            }
            let emitSlot;
            try {
                emitSlot = bus.emit;
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'PresenceService bus.emit could not be read', {});
            }
            if (typeof emitSlot !== 'function') {
                throw new errors_js_1.KernelError('service/invalid-request', 'PresenceService bus must be an event bus with an emit() method', {});
            }
            this.busEmit = emitSlot.bind(bus);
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
        // HB-899 addendum 8: a non-function unsubscribe handle
        // stored verbatim left dispose() unable to release the
        // subscription — and a second start() subscribed again
        // on top. Refuse it at start, before anything is
        // committed, so a retry starts from zero.
        if (typeof presenceUnsubscribe !== 'function') {
            throw new errors_js_1.KernelError('service/invalid-request', 'PresenceService port onNode must return an unsubscribe function', {});
        }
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
            if (typeof chatstateUnsubscribe !== 'function') {
                throw new errors_js_1.KernelError('service/invalid-request', 'PresenceService port onNode must return an unsubscribe function', {});
            }
        }
        catch (error) {
            try {
                presenceUnsubscribe();
            }
            catch {
                // Rollback failure must not mask the start verdict.
            }
            throw error;
        }
        this.presenceUnsubscribe = presenceUnsubscribe;
        this.chatstateUnsubscribe = chatstateUnsubscribe;
    }
    dispose() {
        // HB-899 addendum 4: clear each handle BEFORE calling it and
        // isolate a synchronous throw / non-function handle per
        // subscription — one bad unsubscribe used to abort the
        // teardown, leak the second subscription, and re-throw at
        // the same point on every retry.
        const presenceUnsubscribe = this.presenceUnsubscribe;
        this.presenceUnsubscribe = undefined;
        const chatstateUnsubscribe = this.chatstateUnsubscribe;
        this.chatstateUnsubscribe = undefined;
        for (const unsubscribe of [presenceUnsubscribe, chatstateUnsubscribe]) {
            if (typeof unsubscribe !== 'function') {
                continue;
            }
            try {
                // HB-676 addendum 77: the inline one-level settle
                // discarded whatever then() returned, orphaning a
                // multi-level thenable's deepest rejection. The
                // kernel settle recurses to the end.
                (0, thenable_js_1.settleThenable)(unsubscribe());
            }
            catch {
                // Teardown never surfaces an unsubscribe failure.
            }
        }
    }
    handlePresence(node) {
        const from = peerId(node);
        if (from === undefined || !isUserAddress(from)) {
            return;
        }
        const rawType = node.attrs?.type;
        // A stanza without a type attribute is the wire's default shape
        // and means the peer is available; the type attribute is only
        // written for the other states and the handshakes.
        // HB-752 addendum 2: only a truly absent type takes that
        // default — a present-but-empty or non-string type used to
        // collapse into the absent path and fabricate an
        // availability the stanza never stated. A malformed type
        // states nothing and is dropped.
        if (rawType === undefined) {
            this.emitPresence(from, 'available');
            return;
        }
        if (typeof rawType !== 'string' || rawType.length === 0) {
            return;
        }
        // Subscription handshakes (subscribe/subscribed/unsubscribe and
        // friends) carry no presence state of their own; only the
        // server's availability answer is surfaced.
        if (rawType !== 'available' && rawType !== 'unavailable') {
            return;
        }
        this.emitPresence(from, rawType);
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
        if (isGroupAddress(from)) {
            // HB-752 addendum 1: on a group stanza only a user
            // participant names the typer — a newsletter/group/
            // bare-domain participant is no typer at all.
            if (!hasParticipant || !isUserAddress(participant)) {
                return;
            }
        }
        else if (!isUserAddress(from)) {
            return;
        }
        // HB-752 addendum 1: a 1:1 stanza's sender is the typer;
        // its participant attribute is ignored, never trusted to
        // name a third party.
        // HB-795 addendum 29: the emitted actor is the
        // canonical spelling, like the presence sender.
        const actor = isGroupAddress(from) && hasParticipant ? canonicalSpelling(participant) : from;
        for (const child of node.content) {
            const mapped = chatstatePresence(child);
            if (mapped !== undefined) {
                this.emitPresence(actor, mapped);
                return;
            }
        }
    }
    /**
     * HB-1004 addendum 200: snapshot the session identity
     * under a guard — a creds/me/id/name getter throwing
     * escaped raw before the not-authenticated verdict
     * could form. An identity that cannot be read is an
     * identity not known.
     */
    snapshotIdentity(what) {
        let meId;
        let name;
        try {
            const me = this.port.creds()?.me;
            meId = me?.id;
            name = me?.name;
        }
        catch {
            throw new errors_js_1.KernelError('service/not-authenticated', `cannot send a ${what} before the session identity is known`, {});
        }
        if (!isNonBlankId(meId)) {
            throw new errors_js_1.KernelError('service/not-authenticated', `cannot send a ${what} before the session identity is known`, {});
        }
        return { id: meId, name };
    }
    emitPresence(id, lastKnownPresence) {
        this.busEmit?.('presence.update', {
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
            // HB-1004 add. 37: snapshot the identity fields exactly
            // once — the guard read me.id and the emit read it again,
            // so a getter flipping to '' between the reads emitted
            // the phantom empty-id presence.update HB-686 prevents
            // (and a non-string name would throw raw on replace).
            const { id: meId, name } = this.snapshotIdentity('presence update');
            this.port.sendNode({
                tag: 'presence',
                attrs: { type, ...(typeof name === 'string' && name ? { name: name.replace(/@/g, '') } : {}) }
            });
            // HB-795 addendum 38: the self-echo rode the creds
            // id verbatim — a device-form own id keyed the
            // host's presence store under a ghost identity —
            // and its presences map was empty, so the own
            // state never recorded under the canonical key
            // the inbound shape uses. Echo through the same
            // emit the inbound path uses: canonical id, and
            // the sent type as the last known presence.
            this.emitPresence(canonicalSpelling(meId), type);
            return;
        }
        // HB-761: only the recorded chatstate types may reach the
        // wire; any other value (a JS caller's 'typing', 'online' or
        // a number) used to be forwarded verbatim as the child tag.
        if (type !== 'composing' && type !== 'recording' && type !== 'paused') {
            throw new errors_js_1.KernelError('service/invalid-request', `presence type "${(0, errors_js_1.safeStringify)(type)}" is not a recorded presence or chatstate type`, {});
        }
        // HB-867: the guard must refuse every jid that is not a
        // non-empty string, not just the falsy ones — a truthy
        // non-string (42, {}) passed `!jid`, and the encoder then
        // dropped the `to` attribute, so an untargeted chatstate
        // departed while the call resolved as a success.
        if (!isNonBlankId(jid)) {
            throw new errors_js_1.KernelError('service/invalid-request', `presence type "${type}" is a chatstate and requires a target jid`, { type });
        }
        // HB-795 addendum 32: the target departed
        // verbatim — a leading-zero or device spelling
        // addressed a ghost chat, and a newsletter
        // address departed as a chatstate target.
        const target = canonicalPresenceTarget(jid, true);
        const { id: meId } = this.snapshotIdentity('chatstate');
        this.port.sendNode({
            tag: 'chatstate',
            // HB-795 addendum 42: the target and the self-echo
            // depart canonical, but `from` rode verbatim — a
            // device-form own id addressed the chatstate from
            // a ghost spelling of the sender.
            attrs: { from: canonicalSpelling(meId), to: target },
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
        // HB-795 addendum 32: a subscription names a
        // peer — the target binds to the user domain in
        // canonical spelling instead of departing
        // verbatim to a group or ghost address.
        const target = canonicalPresenceTarget(jid, false);
        this.port.sendNode({
            tag: 'presence',
            attrs: { to: target, type: 'subscribe' }
        });
    }
}
exports.PresenceService = PresenceService;
//# sourceMappingURL=presence.js.map