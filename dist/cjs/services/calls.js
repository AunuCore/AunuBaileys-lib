"use strict";
// Call domain service plus the AntiTeleGuard.
//
// rejectCall follows the recorded call stanza fact: a <call> stanza
// addressed to the caller carrying a <reject> child with call-id,
// call-creator and count="0", sent from the session's own identity.
//
// The enriched transition parse (parseCallEvents), the call ACK and
// the call-link creation below follow the call facts recorded from
// the reference implementation this tree keeps parity with: status
// normalisation (offer_notice is an offer, a terminate carrying
// reason="timeout" is a timeout, any other child tag is a ringing
// update), the caller/callerPn/date/offline fields of the stanza and
// its first-class child, relay latency carried on the relaylatency
// child, group offers marked by type="group" or a group-jid, an ACK
// (class "call") answering every processed stanza, and link creation
// as a <call to="@call"> stanza carrying one <link_create> child
// whose answer carries the token the call URL prefixes complete.
//
// AntiTeleGuard is an original design for this layer: it subscribes to
// incoming <call> stanzas, and for every well-formed <offer> it sends
// the reject stanza. An optional auto-reply text is sent at most once
// per caller per cooldown window (a BoundedMap of last-reply
// timestamps, cap 1000); inside the window the call is still rejected
// but no second reply goes out. Malformed offers (no call-id, no
// caller) are ignored — there is nothing addressable to reject.
Object.defineProperty(exports, "__esModule", { value: true });
exports.AntiTeleGuard = exports.CallsService = exports.buildCallLinkNode = exports.parseCallLink = exports.buildCallLinkUrl = exports.CALL_LINK_VIDEO_PREFIX = exports.CALL_LINK_AUDIO_PREFIX = exports.buildCallAckNode = exports.parseCallEvents = exports.callStatusFromNode = void 0;
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const thenable_js_1 = require("../kernel/thenable.js");
const bounded_map_js_1 = require("../store/bounded-map.js");
const iq_js_1 = require("./iq.js");
// ---- shared guards -------------------------------------------------------------------
/** Wire epoch ceiling (2100-01-01), the tree's shared bound for stanza timestamps. */
const MAX_EPOCH_SECONDS = 4_102_444_800;
/** HB-897 addendum 9: transitions surfaced from one <call> stanza (invariant A). */
const MAX_CALL_EVENTS = 256;
/** HB-897 addendum 9: a relay latency past one hour states no relay measurement. */
const MAX_CALL_LATENCY_MS = 3_600_000;
/** Canonical decimal userpart: no leading zeros, at most 32 digits (the tree sender-binding shape). */
const CANONICAL_USERPART = /^(?:0|[1-9][0-9]{0,31})$/;
/**
 * The canonical user address a value names, or undefined: a user
 * domain (phone-number or LID) whose userpart is canonical decimal,
 * device-stripped. A group, newsletter, broadcast or ghost spelling
 * names no user.
 */
const canonicalUserAddressOf = (value) => {
    if (!(0, iq_js_1.isCleanIdentifier)(value)) {
        return undefined;
    }
    const kind = (0, identity_js_1.classifyAddress)(value);
    if (kind !== 'user-pn' && kind !== 'user-lid') {
        return undefined;
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    return parsed !== undefined && CANONICAL_USERPART.test(parsed.user) ? `${parsed.user}@${parsed.server}` : undefined;
};
/** The canonical group address a value names, or undefined (canonical digit userpart, device-stripped). */
const canonicalGroupAddressOf = (value) => {
    if (!(0, iq_js_1.isCleanIdentifier)(value) || (0, identity_js_1.classifyAddress)(value) !== 'group') {
        return undefined;
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    return parsed !== undefined && CANONICAL_USERPART.test(parsed.user) ? `${parsed.user}@${parsed.server}` : undefined;
};
/** The canonical chat address a call stanza sender names: a user or a group, nothing else. */
const canonicalChatAddressOf = (value) => canonicalUserAddressOf(value) ?? canonicalGroupAddressOf(value);
/**
 * HB-897 addendum 9: a stanza 't' is strict decimal epoch seconds
 * within the wire ceiling, or it states no date — Number() accepted
 * ' ' (epoch 0), hex and exponents, fabricating timestamps.
 */
const strictCallTimestamp = (value) => {
    if (value === undefined || !/^[0-9]+$/.test(value)) {
        return undefined;
    }
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) && seconds > 0 && seconds <= MAX_EPOCH_SECONDS ? new Date(seconds * 1000) : undefined;
};
/** HB-897 addendum 9: a relay latency is a strict non-negative decimal integer within the bound, or absent. */
const strictLatencyMs = (value) => {
    if (value === undefined || !/^[0-9]+$/.test(value)) {
        return undefined;
    }
    const latency = Number(value);
    return Number.isSafeInteger(latency) && latency <= MAX_CALL_LATENCY_MS ? latency : undefined;
};
/** HB-1004 addendum 293: a shape probe that cannot throw on a revoked host value. */
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
/** HB-1004 addendum 293: a revoked callable is not a live port or bus slot. */
const isLiveFunction = (value) => {
    try {
        return typeof value === 'function' && Object.getPrototypeOf(value) !== undefined;
    }
    catch {
        return false;
    }
};
/** HB-1004 addendum 293: catch-block classification that cannot throw on a revoked caught value. */
const isKernelErrorValue = (value) => {
    try {
        return value instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
/** Read one slot of a host object exactly once under guard; an unreadable slot answers undefined. */
const readSlot = (host, name) => {
    try {
        return host !== null && typeof host === 'object' && !isArrayValue(host) ? host[name] : undefined;
    }
    catch {
        return undefined;
    }
};
const snapshotCallsPort = (port, owner) => {
    if (typeof port !== 'object' || port === null || isArrayValue(port)) {
        throw new errors_js_1.KernelError('service/invalid-request', `${owner} requires a session port`, {});
    }
    const bindSlot = (name, required) => {
        const slot = readSlot(port, name);
        if (!isLiveFunction(slot)) {
            if (required) {
                throw new errors_js_1.KernelError('service/invalid-request', `${owner} port.${name} must be a function`, {});
            }
            return undefined;
        }
        try {
            return slot.bind(port);
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', `${owner} port.${name} could not be bound`, {});
        }
    };
    return {
        onNode: bindSlot('onNode', true),
        sendNode: bindSlot('sendNode', true),
        query: bindSlot('query', true),
        creds: bindSlot('creds', false),
        state: bindSlot('state', false)
    };
};
/**
 * HB-676 addendum 129: the bus emit slot, snapshotted and bound at
 * construction — every emit site read `this.bus.emit` live, so a
 * flipping or revoked emit slot orphaned rejections and threw raw
 * after the stanza work had already landed.
 */
const snapshotBusEmit = (bus, owner) => {
    if (bus === undefined) {
        return undefined;
    }
    if (typeof bus !== 'object' || bus === null || isArrayValue(bus)) {
        throw new errors_js_1.KernelError('service/invalid-request', `${owner} bus must be an event bus with an emit() method`, {});
    }
    const emitSlot = readSlot(bus, 'emit');
    if (!isLiveFunction(emitSlot)) {
        throw new errors_js_1.KernelError('service/invalid-request', `${owner} bus must be an event bus with an emit() method`, {});
    }
    try {
        return emitSlot.bind(bus);
    }
    catch {
        throw new errors_js_1.KernelError('service/invalid-request', `${owner} bus.emit could not be bound`, {});
    }
};
/** Emit through a snapshotted slot: a sync throw loses the event, an async result settles (HB-676 addendum 129). */
const settleEmit = (emit, event, payload) => {
    if (emit === undefined) {
        return;
    }
    try {
        (0, thenable_js_1.settleThenable)(emit(event, payload));
    }
    catch {
        // A throwing host bus loses this event only.
    }
};
/**
 * The recorded status normalisation for one transition tag:
 * 'offer' and 'offer_notice' are offers; a 'terminate' carrying
 * reason="timeout" is a timeout; the named signalling children pass
 * through; every other tag is a ringing update. The tag arrives
 * pinned by the caller's walk (HB-1004 addendum 293) — it is never
 * re-read from the child, so a flipping tag getter cannot change
 * the status after the walk judged it.
 */
const callStatusFromTag = (tag, child) => {
    switch (tag) {
        case 'offer':
        case 'offer_notice':
            return 'offer';
        case 'terminate':
            return (0, iq_js_1.attrOf)(child, 'reason') === 'timeout' ? 'timeout' : 'terminate';
        case 'preaccept':
            return 'preaccept';
        case 'transport':
            return 'transport';
        case 'relaylatency':
            return 'relaylatency';
        case 'reject':
            return 'reject';
        case 'accept':
            return 'accept';
        default:
            return 'ringing';
    }
};
/**
 * The recorded status normalisation for one transition child.
 * Peer data never throws here: a child whose tag cannot be read
 * is a ringing update, the same verdict an unrecorded tag takes.
 */
const callStatusFromNode = (child) => {
    let tag;
    try {
        tag = child?.tag;
    }
    catch {
        return 'ringing';
    }
    return callStatusFromTag(typeof tag === 'string' ? tag : '', child);
};
exports.callStatusFromNode = callStatusFromNode;
/**
 * Parse one inbound <call> stanza into its recorded call events:
 * one event per child carrying a 'call-id'. Peer data never throws
 * here — a malformed stanza simply yields no events. Identities
 * bind to their canonical domains, the timestamp and latency parse
 * strictly, and the event count is capped (HB-897 addendum 9).
 */
const parseCallEvents = (node) => {
    // HB-1004 addendum 293: the stanza tag read sat outside any
    // guard — a revoked node threw raw out of a parser whose
    // contract is no-throw.
    let stanzaTag;
    try {
        stanzaTag = node !== null && typeof node === 'object' ? node.tag : undefined;
    }
    catch {
        return [];
    }
    if (stanzaTag !== 'call') {
        return [];
    }
    const stanza = node;
    // HB-897 addendum 9: a blank or ghost sender surfaced as a
    // chat identity — the sender binds to a canonical user or
    // group address, or the stanza states no call at all.
    const chatId = canonicalChatAddressOf((0, iq_js_1.attrOf)(stanza, 'from'));
    if (chatId === undefined) {
        return [];
    }
    // HB-897 addendum 9: offline is a recorded value, not
    // presence — offline="false" used to read as offline.
    const offlineRaw = (0, iq_js_1.attrOf)(stanza, 'offline');
    const offline = offlineRaw === 'true' || offlineRaw === '1';
    const date = strictCallTimestamp((0, iq_js_1.attrOf)(stanza, 't'));
    const events = [];
    for (const { tag: childTag, node: child } of (0, iq_js_1.iterateChildren)(stanza)) {
        if (events.length >= MAX_CALL_EVENTS) {
            break;
        }
        const callId = (0, iq_js_1.attrOf)(child, 'call-id');
        if (!(0, iq_js_1.isCleanIdentifier)(callId)) {
            continue;
        }
        const status = callStatusFromTag(childTag, child);
        const event = {
            chatId,
            from: canonicalUserAddressOf((0, iq_js_1.attrOf)(child, 'from')) ?? canonicalUserAddressOf((0, iq_js_1.attrOf)(child, 'call-creator')) ?? chatId,
            id: callId,
            ...(date ? { date } : {}),
            status,
            offline
        };
        const callerPn = canonicalUserAddressOf((0, iq_js_1.attrOf)(child, 'caller_pn'));
        if (callerPn !== undefined && (0, identity_js_1.classifyAddress)(callerPn) === 'user-pn') {
            event.callerPn = callerPn;
        }
        if (status === 'relaylatency') {
            // The recorded latency attribute spellings, in order.
            const latencyMs = strictLatencyMs((0, iq_js_1.attrOf)(child, 'latency') ?? (0, iq_js_1.attrOf)(child, 'latency_ms') ?? (0, iq_js_1.attrOf)(child, 'latency-ms'));
            if (latencyMs !== undefined) {
                event.latencyMs = latencyMs;
            }
        }
        if (status === 'offer') {
            for (const { tag: nestedTag } of (0, iq_js_1.iterateChildren)(child)) {
                if (nestedTag === 'video') {
                    event.isVideo = true;
                    break;
                }
            }
            const groupJid = canonicalGroupAddressOf((0, iq_js_1.attrOf)(child, 'group-jid'));
            if ((0, iq_js_1.attrOf)(child, 'type') === 'group' || groupJid !== undefined) {
                event.isGroup = true;
            }
            if (groupJid !== undefined) {
                event.groupJid = groupJid;
            }
        }
        events.push(event);
    }
    return events;
};
exports.parseCallEvents = parseCallEvents;
// ---- call ACK -----------------------------------------------------------------------
/**
 * Build the ACK answering one processed <call> stanza, following the
 * tree's recorded ack shape (the notification ack pattern with the
 * stanza's own class): <ack class="call" id to>, echoing the
 * stanza's type/participant/recipient when present. A stanza
 * without a sender or an id cannot be acked and yields undefined.
 */
const buildCallAckNode = (node) => {
    // HB-1004 addendum 293: the tag probe is guarded like the
    // parser's — a revoked node is unackable, never a raw throw.
    let tag;
    try {
        tag = node !== null && typeof node === 'object' ? node.tag : undefined;
    }
    catch {
        return undefined;
    }
    if (tag !== 'call') {
        return undefined;
    }
    const stanza = node;
    const from = (0, iq_js_1.attrOf)(stanza, 'from');
    const id = (0, iq_js_1.attrOf)(stanza, 'id');
    // HB-1018 addendum 30: a whitespace/C0/DEL-bearing identifier
    // names no stanza — the length-only guard acked id ' ' to ' '
    // and echoed control-bearing fields verbatim.
    if (!(0, iq_js_1.isCleanIdentifier)(from) || !(0, iq_js_1.isCleanIdentifier)(id)) {
        return undefined;
    }
    const attrs = { class: 'call', id, to: from };
    const type = (0, iq_js_1.attrOf)(stanza, 'type');
    if ((0, iq_js_1.isCleanIdentifier)(type)) {
        attrs['type'] = type;
    }
    const participant = (0, iq_js_1.attrOf)(stanza, 'participant');
    if ((0, iq_js_1.isCleanIdentifier)(participant)) {
        attrs['participant'] = participant;
    }
    const recipient = (0, iq_js_1.attrOf)(stanza, 'recipient');
    if ((0, iq_js_1.isCleanIdentifier)(recipient)) {
        attrs['recipient'] = recipient;
    }
    return { tag: 'ack', attrs };
};
exports.buildCallAckNode = buildCallAckNode;
// ---- call links -----------------------------------------------------------------------
/** Recorded URL prefix completing an audio call-link token. */
exports.CALL_LINK_AUDIO_PREFIX = 'https://call.whatsapp.com/voice/';
/** Recorded URL prefix completing a video call-link token. */
exports.CALL_LINK_VIDEO_PREFIX = 'https://call.whatsapp.com/video/';
const reqCallLinkKind = (kind) => {
    if (kind !== 'audio' && kind !== 'video') {
        // HB-897 addendum 10: String(kind) threw raw on a
        // null-prototype value inside the refusal itself.
        throw new errors_js_1.KernelError('service/invalid-request', 'call link kind must be "audio" or "video"', { kind: (0, errors_js_1.safeStringify)(kind) });
    }
    return kind;
};
const reqCallLinkToken = (token) => {
    if (typeof token !== 'string' || token.length === 0 || /[\s/]/.test(token)) {
        throw new errors_js_1.KernelError('service/invalid-request', 'call link token must be a non-empty string without whitespace or slashes', {});
    }
    return token;
};
/** Assemble the full call URL for a link token of the given kind. */
const buildCallLinkUrl = (kind, token) => {
    const checkedKind = reqCallLinkKind(kind);
    const checkedToken = reqCallLinkToken(token);
    return `${checkedKind === 'video' ? exports.CALL_LINK_VIDEO_PREFIX : exports.CALL_LINK_AUDIO_PREFIX}${checkedToken}`;
};
exports.buildCallLinkUrl = buildCallLinkUrl;
/** Parse a call URL back into its kind and token; undefined when the URL is not a call link. */
const parseCallLink = (url) => {
    if (typeof url !== 'string') {
        return undefined;
    }
    for (const [prefix, kind] of [
        [exports.CALL_LINK_VIDEO_PREFIX, 'video'],
        [exports.CALL_LINK_AUDIO_PREFIX, 'audio']
    ]) {
        if (url.startsWith(prefix)) {
            const token = url.slice(prefix.length);
            if (token.length === 0 || /[\s/]/.test(token)) {
                return undefined;
            }
            return { kind, token };
        }
    }
    return undefined;
};
exports.parseCallLink = parseCallLink;
/**
 * Build the recorded link-creation stanza: a <call> addressed to
 * the call service carrying one <link_create media> child; an event
 * start time rides a nested <event start_time> child. The facade
 * fills the stanza id, as with every query in this layer.
 */
const buildCallLinkNode = (kind, eventStartTime) => {
    const checkedKind = reqCallLinkKind(kind);
    let startTime;
    if (eventStartTime !== undefined) {
        // HB-897 addendum 10: the > 0 check ran before trunc
        // with no ceiling — 0.5 departed as start_time "0" and
        // 1e21 as "1e+21". An event start is a positive safe
        // integer within the wire epoch ceiling.
        if (typeof eventStartTime !== 'number' ||
            !Number.isSafeInteger(eventStartTime) ||
            eventStartTime <= 0 ||
            eventStartTime > MAX_EPOCH_SECONDS) {
            throw new errors_js_1.KernelError('service/invalid-request', 'call link event startTime must be a positive safe integer within the epoch ceiling', {
                startTime: (0, errors_js_1.safeStringify)(eventStartTime)
            });
        }
        startTime = eventStartTime;
    }
    return {
        tag: 'call',
        attrs: { to: '@call' },
        content: [
            {
                tag: 'link_create',
                attrs: { media: checkedKind },
                ...(startTime !== undefined
                    ? { content: [{ tag: 'event', attrs: { start_time: String(startTime) } }] }
                    : {})
            }
        ]
    };
};
exports.buildCallLinkNode = buildCallLinkNode;
class CallsService {
    name = 'calls';
    slots;
    busEmit;
    unsubscribe;
    // HB-899 addendum 18: registration is its own flag plus a
    // generation — the port's return value doubled as the
    // idempotence guard, so a dead or non-function handle wedged
    // every restart and a failed dispose left the handle in
    // place to throw again.
    subscribed = false;
    subscriptionGeneration = 0;
    stanzaHandler;
    constructor(port, bus) {
        this.slots = snapshotCallsPort(port, 'CallsService');
        this.busEmit = snapshotBusEmit(bus, 'CallsService');
    }
    start() {
        if (this.subscribed) {
            return;
        }
        const generation = this.subscriptionGeneration + 1;
        this.subscriptionGeneration = generation;
        let unsubscribe;
        try {
            unsubscribe = this.slots.onNode('call', (node) => {
                if (!this.subscribed || generation !== this.subscriptionGeneration) {
                    return;
                }
                void this.handleCallNode(node).catch(() => {
                    // Peer data must never break the receive loop.
                });
            });
        }
        catch (error) {
            this.subscriptionGeneration += 1;
            if (isKernelErrorValue(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'the call subscription could not be started', {});
        }
        // HB-899 addendum 18: the handle takes a verdict — a
        // live function is held, a thenable is adopted, an
        // absent handle leaves the subscription flag-held, and
        // anything else (a truthy non-function, a revoked
        // callable) is a structured refusal with the stranded
        // registration silenced by the moved generation.
        if (typeof unsubscribe === 'function') {
            if (!isLiveFunction(unsubscribe)) {
                this.subscriptionGeneration += 1;
                throw new errors_js_1.KernelError('service/invalid-request', 'the call subscription returned a dead unsubscribe handle', {});
            }
            this.subscribed = true;
            this.unsubscribe = unsubscribe;
            return;
        }
        let thenable = false;
        try {
            thenable =
                unsubscribe !== null &&
                    (typeof unsubscribe === 'object' || typeof unsubscribe === 'function') &&
                    typeof unsubscribe.then === 'function';
        }
        catch {
            thenable = false;
        }
        if (unsubscribe !== undefined && !thenable) {
            this.subscriptionGeneration += 1;
            throw new errors_js_1.KernelError('service/invalid-request', 'the call subscription returned a non-function unsubscribe handle', {});
        }
        this.subscribed = true;
        if (thenable) {
            void (0, thenable_js_1.adoptThenable)(unsubscribe).then((resolved) => {
                if (typeof resolved === 'function' && isLiveFunction(resolved)) {
                    if (this.subscribed && generation === this.subscriptionGeneration) {
                        this.unsubscribe = resolved;
                    }
                    else {
                        try {
                            (0, thenable_js_1.settleThenable)(resolved());
                        }
                        catch {
                            // The generation guard already silences it.
                        }
                    }
                }
            }, () => {
                // A failed adoption leaves the flag-held
                // subscription; dispose still silences it.
            });
        }
    }
    dispose() {
        // HB-899 addendum 18: the generation moves and the
        // handle clears BEFORE the release runs — a throwing
        // unsubscribe used to escape raw and leave the handle
        // in place, wedging every restart. The release
        // failure is structured; the orphaned handler stays
        // inert under the moved generation.
        this.subscriptionGeneration += 1;
        const unsubscribe = this.unsubscribe;
        this.unsubscribe = undefined;
        this.subscribed = false;
        if (unsubscribe !== undefined) {
            try {
                (0, thenable_js_1.settleThenable)(unsubscribe());
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'the call subscription could not be released', {});
            }
        }
    }
    /**
     * HB-1070: install (or clear, with undefined) the synchronous
     * pre-parse <call> stanza hook. A non-function handler is a
     * structured refusal at this boundary, never a dead slot the
     * receive path discovers per stanza.
     */
    setCallStanzaHandler(handler) {
        if (handler !== undefined && !isLiveFunction(handler)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'the call stanza handler must be a function when supplied', {});
        }
        this.stanzaHandler = handler;
    }
    /**
     * HB-1070: the connection status a host plugin gates on —
     * 'open' only once the session is registered (login
     * completed), 'connecting' through the handshake and
     * recovery states, 'closed' otherwise. A port without a
     * state slot answers from its identity snapshot.
     */
    getStatus() {
        if (this.slots.state !== undefined) {
            let state;
            try {
                state = this.slots.state();
            }
            catch {
                return 'closed';
            }
            if (state === 'registered') {
                return 'open';
            }
            return state === 'closed' || state === 'failed' || state === 'idle' ? 'closed' : 'connecting';
        }
        return this.ownIdentity() !== undefined ? 'open' : 'closed';
    }
    /** The session's own canonical user address from one guarded creds snapshot, or undefined. */
    ownIdentity() {
        if (this.slots.creds === undefined) {
            return undefined;
        }
        let meId;
        try {
            meId = this.slots.creds()?.me?.id;
        }
        catch {
            return undefined;
        }
        return canonicalUserAddressOf(meId);
    }
    /**
     * Surface one inbound <call> stanza as the generic 'call' event:
     * each child element (offer, accept, reject, terminate, ...) is one
     * call-state transition carrying its recorded call-id and its
     * normalised status. Children without a call-id, and stanzas
     * without a caller, are not events. The stanza is acked either
     * way (finally): an unacknowledged stanza is redelivered. A
     * stanza handler (HB-1070) runs synchronously first and may
     * take the stanza over entirely.
     */
    async handleCallNode(node) {
        const handler = this.stanzaHandler;
        if (handler !== undefined) {
            let handled = false;
            try {
                const verdict = await (0, thenable_js_1.adoptThenable)(handler(node));
                handled =
                    verdict !== null &&
                        typeof verdict === 'object' &&
                        !isArrayValue(verdict) &&
                        verdict.ack === 'handled';
            }
            catch {
                // A failing handler falls back to the recorded
                // parse + ack path below.
                handled = false;
            }
            if (handled) {
                return;
            }
        }
        try {
            const from = canonicalChatAddressOf((0, iq_js_1.attrOf)(node, 'from'));
            if (from === undefined) {
                return;
            }
            for (const { tag: childTag, node: child } of (0, iq_js_1.iterateChildren)(node)) {
                const callId = (0, iq_js_1.attrOf)(child, 'call-id');
                if (!(0, iq_js_1.isCleanIdentifier)(callId)) {
                    continue;
                }
                let video = false;
                for (const { tag: nestedTag } of (0, iq_js_1.iterateChildren)(child)) {
                    if (nestedTag === 'video') {
                        video = true;
                        break;
                    }
                }
                settleEmit(this.busEmit, 'call', { from, callId, ...(video ? { video: true } : {}), status: callStatusFromTag(childTag, child) });
            }
        }
        finally {
            this.sendAck(node);
        }
    }
    /** Answer one processed <call> stanza with its ACK; a failed ack is a missed redelivery guard, never a crash. */
    sendAck(node) {
        const ack = (0, exports.buildCallAckNode)(node);
        if (!ack) {
            return;
        }
        try {
            // HB-676 addendum 132: sendNode is typed void, so an
            // async host implementation is type-legal — its
            // discarded result orphaned the rejection. Settle
            // it; the ack failure still never crashes the loop.
            (0, thenable_js_1.settleThenable)(this.slots.sendNode(ack));
        }
        catch {
            // The receive loop must survive a broken send path.
        }
    }
    /** Build the reject stanza for a call offer. */
    buildRejectNode(fromJid, callId) {
        // HB-1018 addendum 102: the target, the call id and the
        // own identity rode verbatim — a blank or group target
        // and a blank call id departed as a reject naming
        // nobody, and a device-form own id addressed the
        // stanza from a ghost spelling. All three bind at
        // this boundary.
        const target = canonicalUserAddressOf(fromJid);
        if (target === undefined) {
            throw new errors_js_1.KernelError('service/invalid-request', 'rejectCall requires a user address as the call target', {});
        }
        if (!(0, iq_js_1.isCleanIdentifier)(callId)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'rejectCall requires a clean call id', {});
        }
        const meId = this.ownIdentity();
        if (meId === undefined) {
            throw new errors_js_1.KernelError('service/not-authenticated', 'cannot reject a call before the session identity is known', {});
        }
        return {
            tag: 'call',
            attrs: { from: meId, to: target },
            content: [
                {
                    tag: 'reject',
                    attrs: { 'call-id': callId, 'call-creator': target, count: '0' }
                }
            ]
        };
    }
    async rejectCall(fromJid, callId) {
        const node = this.buildRejectNode(fromJid, callId);
        const target = node.attrs?.['to'];
        const result = await (0, thenable_js_1.adoptThenable)(this.slots.query(node));
        // The outgoing reject is a <call> stanza, but its response is
        // held to the same shape standard as the sibling services: a
        // missing response or a non-iq node is a structured failure,
        // never a delivered rejection (HB-520 facet). assertIqOk then
        // applies the shared error-stanza validation to the iq reply.
        if (!result || typeof result !== 'object' || result.tag !== 'iq') {
            throw new errors_js_1.KernelError('service/invalid-response', 'call rejection received no usable iq response', { callId });
        }
        (0, iq_js_1.assertIqOk)(result, 'calls:reject');
        settleEmit(this.busEmit, 'call', { from: target, callId, status: 'reject' });
    }
    /**
     * Create a call link of the given kind: send the recorded
     * link_create stanza through the port query and read the token
     * off the answering <link_create> child. An event link carries
     * its start time (epoch seconds, the protocol's event-time
     * convention) on the nested <event> child. The result pairs the
     * token with the URL the recorded prefix completes for it.
     */
    async createCallLink(kind, options = {}) {
        // HB-729 addendum 25: the typeof verdict accepted an
        // array and silently dropped unknown keys — a typo'd
        // eventStarttime produced a non-event link reported
        // as success. The options record and its keys take
        // the same verdict every other options surface does.
        if (typeof options !== 'object' || options === null || isArrayValue(options)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'createCallLink options must be an object when supplied', {});
        }
        let optionKeys;
        let eventStartTime;
        let timeoutMs;
        try {
            optionKeys = Object.keys(options);
            eventStartTime = options.eventStartTime;
            timeoutMs = options.timeoutMs;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'createCallLink options could not be read', {});
        }
        for (const key of optionKeys) {
            if (key !== 'eventStartTime' && key !== 'timeoutMs') {
                throw new errors_js_1.KernelError('service/invalid-request', `createCallLink received an unknown option: "${(0, errors_js_1.safeStringify)(key)}"`, { key: (0, errors_js_1.safeStringify)(key) });
            }
        }
        if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'createCallLink timeoutMs must be a finite non-negative number when supplied', {});
        }
        const node = (0, exports.buildCallLinkNode)(kind, eventStartTime);
        const result = await (0, thenable_js_1.adoptThenable)(this.slots.query(node, timeoutMs));
        if (!result || typeof result !== 'object') {
            throw new errors_js_1.KernelError('service/invalid-response', 'call link creation received no usable response', {});
        }
        if (result.tag === 'iq') {
            (0, iq_js_1.assertIqOk)(result, 'calls:create-call-link');
        }
        const child = (0, iq_js_1.childOf)(result, 'link_create');
        const token = child ? (0, iq_js_1.attrOf)(child, 'token') : undefined;
        if (!token) {
            throw new errors_js_1.KernelError('service/invalid-response', 'call link creation response carried no link_create token', {});
        }
        return { token, url: (0, exports.buildCallLinkUrl)(kind, token) };
    }
}
exports.CallsService = CallsService;
const DEFAULT_COOLDOWN_MS = 60_000;
const MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const ANTI_TELE_GUARD_OPTION_KEYS = new Set(['enabled', 'rejectVideo', 'autoReplyText', 'cooldownMs', 'now', 'sendText']);
/** Cap on the guard's auto-reply text (a short notice, never a paragraph). */
const MAX_AUTO_REPLY_LENGTH = 4096;
class AntiTeleGuard {
    name = 'anti-tele-guard';
    slots;
    busEmit;
    calls;
    enabled;
    rejectVideo;
    autoReplyText;
    cooldownMs;
    now;
    sendText;
    lastReply = new bounded_map_js_1.BoundedMap({ maxEntries: 1000 });
    unsubscribe;
    // HB-899 addendum 18: flag + generation lifecycle, the
    // CallsService shape above.
    subscribed = false;
    subscriptionGeneration = 0;
    constructor(port, bus, options = {}) {
        this.slots = snapshotCallsPort(port, 'AntiTeleGuard');
        this.busEmit = snapshotBusEmit(bus, 'AntiTeleGuard');
        this.calls = new CallsService(port);
        // HB-729 addendum 25: the options surface had no
        // verdict — `enabled: 'false'` is truthy, so a host
        // asking for a disabled guard got one that rejected
        // and auto-replied. The record, its keys and every
        // field type are judged at construction.
        if (typeof options !== 'object' || options === null || isArrayValue(options)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'AntiTeleGuard options must be an object when supplied', {});
        }
        let snapshot;
        try {
            for (const key of Object.keys(options)) {
                if (!ANTI_TELE_GUARD_OPTION_KEYS.has(key)) {
                    throw new errors_js_1.KernelError('service/invalid-request', `AntiTeleGuard received an unknown option: "${(0, errors_js_1.safeStringify)(key)}"`, {
                        key: (0, errors_js_1.safeStringify)(key)
                    });
                }
            }
            snapshot = {
                enabled: options.enabled,
                rejectVideo: options.rejectVideo,
                autoReplyText: options.autoReplyText,
                cooldownMs: options.cooldownMs,
                now: options.now,
                sendText: options.sendText
            };
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'AntiTeleGuard options could not be read', {});
        }
        if (snapshot.enabled !== undefined && typeof snapshot.enabled !== 'boolean') {
            throw new errors_js_1.KernelError('service/invalid-request', 'AntiTeleGuard enabled must be a boolean when supplied', {});
        }
        if (snapshot.rejectVideo !== undefined && typeof snapshot.rejectVideo !== 'boolean') {
            throw new errors_js_1.KernelError('service/invalid-request', 'AntiTeleGuard rejectVideo must be a boolean when supplied', {});
        }
        if (snapshot.autoReplyText !== undefined &&
            (typeof snapshot.autoReplyText !== 'string' || snapshot.autoReplyText.trim().length === 0 || snapshot.autoReplyText.length > MAX_AUTO_REPLY_LENGTH)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'AntiTeleGuard autoReplyText must be a non-blank string within the length cap when supplied', {});
        }
        if (snapshot.cooldownMs !== undefined && (typeof snapshot.cooldownMs !== 'number' || !Number.isFinite(snapshot.cooldownMs) || snapshot.cooldownMs <= 0)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'AntiTeleGuard cooldownMs must be a positive finite number when supplied', {});
        }
        if (snapshot.now !== undefined && !isLiveFunction(snapshot.now)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'AntiTeleGuard now must be a function when supplied', {});
        }
        if (snapshot.sendText !== undefined && !isLiveFunction(snapshot.sendText)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'AntiTeleGuard sendText must be a function when supplied', {});
        }
        this.enabled = snapshot.enabled ?? true;
        this.rejectVideo = snapshot.rejectVideo ?? true;
        this.autoReplyText = snapshot.autoReplyText;
        this.cooldownMs = snapshot.cooldownMs !== undefined ? Math.min(MAX_COOLDOWN_MS, Math.trunc(snapshot.cooldownMs)) : DEFAULT_COOLDOWN_MS;
        // HB-775 addendum 27 (fix1888): now/sendText bind to the
        // host options at snapshot — a method keeping its state
        // on `this` (the options) used to write onto this guard
        // instance instead, so the host state never moved.
        this.now = snapshot.now !== undefined ? snapshot.now.bind(options) : Date.now;
        this.sendText = snapshot.sendText !== undefined ? snapshot.sendText.bind(options) : undefined;
    }
    start() {
        if (this.subscribed) {
            return;
        }
        const generation = this.subscriptionGeneration + 1;
        this.subscriptionGeneration = generation;
        let unsubscribe;
        try {
            unsubscribe = this.slots.onNode('call', (node) => {
                if (!this.subscribed || generation !== this.subscriptionGeneration) {
                    return;
                }
                void this.handleCallNode(node).catch(() => {
                    // A failed reject must not escape into the receive loop;
                    // the guard simply misses this one offer.
                });
            });
        }
        catch (error) {
            this.subscriptionGeneration += 1;
            if (isKernelErrorValue(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'the anti-tele-guard subscription could not be started', {});
        }
        if (typeof unsubscribe === 'function') {
            if (!isLiveFunction(unsubscribe)) {
                this.subscriptionGeneration += 1;
                throw new errors_js_1.KernelError('service/invalid-request', 'the anti-tele-guard subscription returned a dead unsubscribe handle', {});
            }
            this.subscribed = true;
            this.unsubscribe = unsubscribe;
            return;
        }
        let thenable = false;
        try {
            thenable =
                unsubscribe !== null &&
                    (typeof unsubscribe === 'object' || typeof unsubscribe === 'function') &&
                    typeof unsubscribe.then === 'function';
        }
        catch {
            thenable = false;
        }
        if (unsubscribe !== undefined && !thenable) {
            this.subscriptionGeneration += 1;
            throw new errors_js_1.KernelError('service/invalid-request', 'the anti-tele-guard subscription returned a non-function unsubscribe handle', {});
        }
        this.subscribed = true;
        if (thenable) {
            void (0, thenable_js_1.adoptThenable)(unsubscribe).then((resolved) => {
                if (typeof resolved === 'function' && isLiveFunction(resolved)) {
                    if (this.subscribed && generation === this.subscriptionGeneration) {
                        this.unsubscribe = resolved;
                    }
                    else {
                        try {
                            (0, thenable_js_1.settleThenable)(resolved());
                        }
                        catch {
                            // The generation guard already silences it.
                        }
                    }
                }
            }, () => {
                // A failed adoption leaves the flag-held
                // subscription; dispose still silences it.
            });
        }
    }
    dispose() {
        // HB-899 addendum 18: generation first, handle cleared
        // before the release runs — a throwing unsubscribe
        // wedged the restart permanently.
        this.subscriptionGeneration += 1;
        const unsubscribe = this.unsubscribe;
        this.unsubscribe = undefined;
        this.subscribed = false;
        this.lastReply.clear();
        if (unsubscribe !== undefined) {
            try {
                (0, thenable_js_1.settleThenable)(unsubscribe());
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'the anti-tele-guard subscription could not be released', {});
            }
        }
    }
    /** Test-visible: how many callers are currently inside a cooldown window. */
    get trackedCallers() {
        return this.lastReply.size;
    }
    /** Answer one processed <call> stanza with its ACK (HB-1035 addendum 28). */
    sendAck(node) {
        const ack = (0, exports.buildCallAckNode)(node);
        if (!ack) {
            return;
        }
        try {
            (0, thenable_js_1.settleThenable)(this.slots.sendNode(ack));
        }
        catch {
            // The receive loop must survive a broken send path.
        }
    }
    async handleCallNode(node) {
        if (!this.enabled) {
            return;
        }
        // HB-1035 addendum 28: the guard rejected through query
        // but never acked the stanza, so the server redelivered
        // it and the reject repeated. The stanza is acked in
        // the finally once the guard has processed it — the
        // video-skip path included. A reject that itself
        // failed withholds the ack, so the redelivery retries
        // the reject instead of the call ringing through.
        let rejectFailed = false;
        try {
            let offer;
            for (const { tag, node: child } of (0, iq_js_1.iterateChildren)(node)) {
                if (tag === 'offer') {
                    offer = child;
                    break;
                }
            }
            if (!offer) {
                return;
            }
            // HB-1018 addendum 102: the truthiness gate let a
            // blank call id and a blank/group caller through
            // to a ghost reject, an auto-reply to ' ' and a
            // fabricated event. The gate binds like the
            // reject builder does.
            const callId = (0, iq_js_1.attrOf)(offer, 'call-id');
            const from = canonicalUserAddressOf((0, iq_js_1.attrOf)(node, 'from')) ??
                canonicalUserAddressOf((0, iq_js_1.attrOf)(offer, 'from')) ??
                canonicalUserAddressOf((0, iq_js_1.attrOf)(offer, 'call-creator'));
            if (!(0, iq_js_1.isCleanIdentifier)(callId) || from === undefined) {
                return;
            }
            const video = (0, iq_js_1.childOf)(offer, 'video') !== undefined;
            if (video && !this.rejectVideo) {
                return;
            }
            try {
                await this.calls.rejectCall(from, callId);
            }
            catch (error) {
                rejectFailed = true;
                throw error;
            }
            let replied = false;
            if (this.autoReplyText && this.sendText) {
                const last = this.lastReply.get(from);
                const now = this.now();
                if (last === undefined || now - last >= this.cooldownMs) {
                    this.lastReply.set(from, now);
                    try {
                        const ack = await this.sendText(from, this.autoReplyText);
                        // HB-676 addendum 180 (fix1887): a false/null
                        // ack is the sender's definitive "not sent"
                        // verdict — the event used to report
                        // replied=true over a reply that never left.
                        // It takes the throw path below (the cooldown
                        // stamp stands, exactly as on a throw); a
                        // void ack stays lawful.
                        // fix2046 (HB-676 addendum 235): the contract
                        // is Promise<void>, so only an undefined ack
                        // is lawful — every other non-void ack
                        // (0/''/'ERR'/true/NaN/[]/{}) is the same
                        // not-sent verdict and takes the throw path.
                        if (ack !== undefined) {
                            throw new errors_js_1.KernelError('service/send-failed', 'the auto-reply sender refused the reply', {});
                        }
                        replied = true;
                    }
                    catch {
                        replied = false;
                    }
                }
            }
            settleEmit(this.busEmit, 'call.rejected', { from, callId, video, replied });
        }
        finally {
            if (!rejectFailed) {
                this.sendAck(node);
            }
        }
    }
}
exports.AntiTeleGuard = AntiTeleGuard;
//# sourceMappingURL=calls.js.map