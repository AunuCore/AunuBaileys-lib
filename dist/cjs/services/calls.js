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
const errors_js_1 = require("../kernel/errors.js");
const thenable_js_1 = require("../kernel/thenable.js");
const bounded_map_js_1 = require("../store/bounded-map.js");
const iq_js_1 = require("./iq.js");
/**
 * The recorded status normalisation for one transition child:
 * 'offer' and 'offer_notice' are offers; a 'terminate' carrying
 * reason="timeout" is a timeout; the named signalling children pass
 * through; every other tag is a ringing update.
 */
const callStatusFromNode = (child) => {
    switch (child.tag) {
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
exports.callStatusFromNode = callStatusFromNode;
/**
 * Parse one inbound <call> stanza into its recorded call events:
 * one event per child carrying a 'call-id'. Peer data never throws
 * here — a malformed stanza simply yields no events.
 */
const parseCallEvents = (node) => {
    if (!node || typeof node !== 'object' || node.tag !== 'call') {
        return [];
    }
    const stanza = node;
    const chatId = (0, iq_js_1.attrOf)(stanza, 'from');
    if (!chatId) {
        return [];
    }
    const offline = !!(0, iq_js_1.attrOf)(stanza, 'offline');
    const tRaw = (0, iq_js_1.attrOf)(stanza, 't');
    const tSeconds = tRaw !== undefined ? Number(tRaw) : Number.NaN;
    const date = Number.isFinite(tSeconds) ? new Date(tSeconds * 1000) : undefined;
    const events = [];
    for (const child of (0, iq_js_1.childrenOf)(stanza)) {
        const callId = (0, iq_js_1.attrOf)(child, 'call-id');
        if (!callId) {
            continue;
        }
        const status = (0, exports.callStatusFromNode)(child);
        const event = {
            chatId,
            from: (0, iq_js_1.attrOf)(child, 'from') ?? (0, iq_js_1.attrOf)(child, 'call-creator') ?? chatId,
            id: callId,
            ...(date ? { date } : {}),
            status,
            offline
        };
        const callerPn = (0, iq_js_1.attrOf)(child, 'caller_pn');
        if (callerPn) {
            event.callerPn = callerPn;
        }
        if (status === 'relaylatency') {
            // The recorded latency attribute spellings, in order.
            const raw = (0, iq_js_1.attrOf)(child, 'latency') ?? (0, iq_js_1.attrOf)(child, 'latency_ms') ?? (0, iq_js_1.attrOf)(child, 'latency-ms');
            if (raw !== undefined) {
                const latencyMs = Number(raw);
                if (Number.isFinite(latencyMs)) {
                    event.latencyMs = latencyMs;
                }
            }
        }
        if (status === 'offer') {
            if ((0, iq_js_1.childrenOf)(child).some((entry) => entry.tag === 'video')) {
                event.isVideo = true;
            }
            const groupJid = (0, iq_js_1.attrOf)(child, 'group-jid');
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
    if (!node || typeof node !== 'object' || node.tag !== 'call') {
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
        throw new errors_js_1.KernelError('service/invalid-request', 'call link kind must be "audio" or "video"', { kind: String(kind) });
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
        if (typeof eventStartTime !== 'number' || !Number.isFinite(eventStartTime) || eventStartTime <= 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'call link event startTime must be a positive finite number', {
                startTime: String(eventStartTime)
            });
        }
        startTime = Math.trunc(eventStartTime);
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
    port;
    bus;
    name = 'calls';
    unsubscribe;
    constructor(port, bus) {
        this.port = port;
        this.bus = bus;
    }
    start() {
        if (this.unsubscribe) {
            return;
        }
        this.unsubscribe = this.port.onNode('call', (node) => {
            try {
                this.handleCallNode(node);
            }
            catch {
                // Peer data must never break the receive loop.
            }
        });
    }
    dispose() {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
    }
    /**
     * Surface one inbound <call> stanza as the generic 'call' event:
     * each child element (offer, accept, reject, terminate, ...) is one
     * call-state transition carrying its recorded call-id and its
     * normalised status. Children without a call-id, and stanzas
     * without a caller, are not events. The stanza is acked either
     * way (finally): an unacknowledged stanza is redelivered.
     */
    handleCallNode(node) {
        try {
            if (!this.bus) {
                return;
            }
            const from = (0, iq_js_1.attrOf)(node, 'from');
            if (!from) {
                return;
            }
            for (const child of (0, iq_js_1.childrenOf)(node)) {
                const callId = (0, iq_js_1.attrOf)(child, 'call-id');
                if (!callId) {
                    continue;
                }
                const video = (0, iq_js_1.childrenOf)(child).some((entry) => entry.tag === 'video');
                this.bus.emit('call', { from, callId, ...(video ? { video: true } : {}), status: (0, exports.callStatusFromNode)(child) });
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
            this.port.sendNode(ack);
        }
        catch {
            // The receive loop must survive a broken send path.
        }
    }
    /** Build the reject stanza for a call offer. */
    buildRejectNode(fromJid, callId) {
        const meId = this.port.creds()?.me?.id;
        if (!meId) {
            throw new errors_js_1.KernelError('service/not-authenticated', 'cannot reject a call before the session identity is known', {});
        }
        return {
            tag: 'call',
            attrs: { from: meId, to: fromJid },
            content: [
                {
                    tag: 'reject',
                    attrs: { 'call-id': callId, 'call-creator': fromJid, count: '0' }
                }
            ]
        };
    }
    async rejectCall(fromJid, callId) {
        const result = await (0, thenable_js_1.adoptThenable)(this.port.query(this.buildRejectNode(fromJid, callId)));
        // The outgoing reject is a <call> stanza, but its response is
        // held to the same shape standard as the sibling services: a
        // missing response or a non-iq node is a structured failure,
        // never a delivered rejection (HB-520 facet). assertIqOk then
        // applies the shared error-stanza validation to the iq reply.
        if (!result || typeof result !== 'object' || result.tag !== 'iq') {
            throw new errors_js_1.KernelError('service/invalid-response', 'call rejection received no usable iq response', { callId });
        }
        (0, iq_js_1.assertIqOk)(result, 'calls:reject');
        this.bus?.emit('call', { from: fromJid, callId, status: 'reject' });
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
        if (!options || typeof options !== 'object') {
            throw new errors_js_1.KernelError('service/invalid-request', 'createCallLink options must be an object when supplied', {});
        }
        const node = (0, exports.buildCallLinkNode)(kind, options.eventStartTime);
        const result = await (0, thenable_js_1.adoptThenable)(this.port.query(node, options.timeoutMs));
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
class AntiTeleGuard {
    port;
    bus;
    name = 'anti-tele-guard';
    calls;
    enabled;
    rejectVideo;
    autoReplyText;
    cooldownMs;
    now;
    sendText;
    lastReply = new bounded_map_js_1.BoundedMap({ maxEntries: 1000 });
    unsubscribe;
    constructor(port, bus, options = {}) {
        this.port = port;
        this.bus = bus;
        this.calls = new CallsService(port);
        this.enabled = options.enabled ?? true;
        this.rejectVideo = options.rejectVideo ?? true;
        this.autoReplyText = options.autoReplyText;
        this.cooldownMs =
            options.cooldownMs !== undefined && Number.isFinite(options.cooldownMs) && options.cooldownMs > 0
                ? Math.min(MAX_COOLDOWN_MS, Math.trunc(options.cooldownMs))
                : DEFAULT_COOLDOWN_MS;
        this.now = options.now ?? Date.now;
        this.sendText = options.sendText;
    }
    start() {
        if (this.unsubscribe) {
            return;
        }
        this.unsubscribe = this.port.onNode('call', (node) => {
            void this.handleCallNode(node).catch(() => {
                // A failed reject must not escape into the receive loop;
                // the guard simply misses this one offer.
            });
        });
    }
    dispose() {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
        this.lastReply.clear();
    }
    /** Test-visible: how many callers are currently inside a cooldown window. */
    get trackedCallers() {
        return this.lastReply.size;
    }
    async handleCallNode(node) {
        if (!this.enabled) {
            return;
        }
        const offer = (0, iq_js_1.childrenOf)(node).find((entry) => entry.tag === 'offer');
        if (!offer) {
            return;
        }
        const callId = (0, iq_js_1.attrOf)(offer, 'call-id');
        const from = (0, iq_js_1.attrOf)(node, 'from') ?? (0, iq_js_1.attrOf)(offer, 'from') ?? (0, iq_js_1.attrOf)(offer, 'call-creator');
        if (!callId || !from) {
            return;
        }
        const video = (0, iq_js_1.childOf)(offer, 'video') !== undefined;
        if (video && !this.rejectVideo) {
            return;
        }
        await this.calls.rejectCall(from, callId);
        let replied = false;
        if (this.autoReplyText && this.sendText) {
            const last = this.lastReply.get(from);
            const now = this.now();
            if (last === undefined || now - last >= this.cooldownMs) {
                this.lastReply.set(from, now);
                try {
                    await this.sendText(from, this.autoReplyText);
                    replied = true;
                }
                catch {
                    replied = false;
                }
            }
        }
        this.bus?.emit('call.rejected', { from, callId, video, replied });
    }
}
exports.AntiTeleGuard = AntiTeleGuard;
//# sourceMappingURL=calls.js.map