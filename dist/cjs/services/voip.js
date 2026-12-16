"use strict";
// VoIP calling stack (D-1488-A) — signaling over the recorded call
// facts, plus LOCAL injected ports for relay transport, media
// feeders and a media engine.
//
// Recorded facts this module builds on (spec fragment
// spec/catalog-fragments/p2-voip.md, written before this code; the
// underlying facts live in src/services/calls.ts):
// - an inbound <call> stanza carries one child per transition
//   (offer, accept, reject, terminate, ...), each child carrying a
//   'call-id' attribute, and a transition carrying a <video> child
//   marks a video call;
// - the enriched transition parse (normalised statuses, caller /
//   date / offline / latency fields, group offers) lives in
//   calls.ts as parseCallEvents and drives the local call state
//   machine below;
// - the one recorded outbound call stanza is the reject:
//   <call from=me to=caller><reject call-id call-creator count="0"/>
//   sent through SessionPort.query and validated with assertIqOk.
//
// The state machine itself (ringing / accepted / missed / rejected
// / ended phases, per-call timestamps and duration, a bounded
// transition history per call and a bounded ended-call history, and
// the missed-call timer) is LOCAL bookkeeping over those facts —
// it defines no wire shape of its own.
//
// HB-1071 (D-1488-A addendum): the outbound offer/accept/
// terminate stanzas are allocated from the recorded transition
// shapes above — a <call> stanza whose offer/accept/terminate
// child carries call-id and call-creator, a <video> child marking
// video, and type="group" with group-jid on a group offer. No
// media binary is ported: the relay transport wire protocol,
// audio/video frame formats, codec negotiation beyond the
// recorded codec names, and any media-engine implementation stay
// DEFERRED (VOIP_DEFERRED_WIRE_SURFACES). The relay / engine /
// frame-source ports below are local injection contracts defined
// by this module — opaque Uint8Array frames pass through
// untouched — not wire claims.
//
// All state lives in class instances (no module singleton). Every
// malformed caller input is rejected at the boundary with a
// structured KernelError whose code starts with 'voip/'.
Object.defineProperty(exports, "__esModule", { value: true });
exports.registerCallServices = exports.createCallManager = exports.VoipSignalingService = exports.MediaFeeder = exports.parseCallTransitions = exports.buildVoipTerminateNode = exports.buildVoipAcceptNode = exports.buildVoipOfferNode = exports.VOIP_CODECS = exports.VOIP_VIDEO_CODEC = exports.VOIP_AUDIO_CODEC = exports.VOIP_DEFERRED_WIRE_SURFACES = exports.MAX_FRAMES_PER_PUMP = exports.MAX_CALL_FRAME_BYTES = exports.DEFAULT_MISSED_CALL_TIMEOUT_MS = exports.MAX_ENDED_CALL_HISTORY = exports.MAX_CALL_HISTORY_ENTRIES = exports.MAX_TRACKED_CALLS = void 0;
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const thenable_js_1 = require("../kernel/thenable.js");
const bounded_map_js_1 = require("../store/bounded-map.js");
const calls_js_1 = require("./calls.js");
const iq_js_1 = require("./iq.js");
// ---- bounds (local) -------------------------------------------------------------
/** Registry bound on simultaneously tracked calls (invariant A). */
exports.MAX_TRACKED_CALLS = 1_000;
/** Bound on the per-call transition history (invariant A). */
exports.MAX_CALL_HISTORY_ENTRIES = 16;
/** Bound on the service-level ended-call history (invariant A). */
exports.MAX_ENDED_CALL_HISTORY = 100;
/** Default window after which an unanswered ringing call is recorded as missed (local policy). */
exports.DEFAULT_MISSED_CALL_TIMEOUT_MS = 60_000;
/** Local per-frame byte cap enforced by the feeders before a frame reaches the relay port. */
exports.MAX_CALL_FRAME_BYTES = 1_048_576;
/** Local hard cap on frames per feeder pump run. */
exports.MAX_FRAMES_PER_PUMP = 10_000;
/**
 * Wire surfaces named by the recon delta whose shapes are NOT
 * recorded in this tree. Each stays DEFERRED until its shape is
 * recorded; the outbound methods below fail structurally rather
 * than fabricate a stanza.
 */
exports.VOIP_DEFERRED_WIRE_SURFACES = [
    'relay-transport-wire-protocol',
    'media-frame-format-and-codec-negotiation',
    'media-engine-implementation'
];
/** HB-1071: the recorded audio codec name of the donor stack. */
exports.VOIP_AUDIO_CODEC = 'opus';
/** HB-1071: the recorded video codec name of the donor stack. */
exports.VOIP_VIDEO_CODEC = 'h.264';
/** HB-1071: the recorded codec pair, by media kind. Negotiation beyond the names stays deferred. */
exports.VOIP_CODECS = { audio: exports.VOIP_AUDIO_CODEC, video: exports.VOIP_VIDEO_CODEC };
// ---- errors and guards -------------------------------------------------------------
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`voip/${code}`, message, context);
};
const reqString = (value, what) => {
    if (typeof value !== 'string' || value.length === 0) {
        fail('invalid-input', `${what} must be a non-empty string`, { what });
    }
    return value;
};
const isLiveFunction = (value) => {
    if (typeof value !== 'function') {
        return false;
    }
    try {
        Object.getPrototypeOf(value);
        return true;
    }
    catch {
        return false;
    }
};
const isKernelErrorValue = (error) => {
    try {
        return error instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
const CANONICAL_VOIP_USERPART = /^(?:0|[1-9][0-9]{0,31})$/;
/** The canonical user address a value names (device-stripped), or undefined — the calls binding (HB-897 addendum 9). */
const canonicalVoipUserAddressOf = (value) => {
    if (!(0, iq_js_1.isCleanIdentifier)(value)) {
        return undefined;
    }
    const kind = (0, identity_js_1.classifyAddress)(value);
    if (kind !== 'user-pn' && kind !== 'user-lid') {
        return undefined;
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    return parsed !== undefined && CANONICAL_VOIP_USERPART.test(parsed.user) ? `${parsed.user}@${parsed.server}` : undefined;
};
/** The canonical group address a value names (device-stripped), or undefined. */
const canonicalVoipGroupAddressOf = (value) => {
    if (!(0, iq_js_1.isCleanIdentifier)(value) || (0, identity_js_1.classifyAddress)(value) !== 'group') {
        return undefined;
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    return parsed !== undefined && CANONICAL_VOIP_USERPART.test(parsed.user) ? `${parsed.user}@g.us` : undefined;
};
/** The canonical chat address (user or group) a value names, or undefined. */
const canonicalVoipChatAddressOf = (value) => canonicalVoipUserAddressOf(value) ?? canonicalVoipGroupAddressOf(value);
const reqVoipUserAddress = (value, what) => {
    const address = canonicalVoipUserAddressOf(value);
    if (address === undefined) {
        fail('invalid-input', `${what} must be a user address`, { what });
    }
    return address;
};
const reqVoipCallId = (value, what) => {
    if (!(0, iq_js_1.isCleanIdentifier)(value)) {
        fail('invalid-input', `${what} must be a clean call id`, { what });
    }
    return value;
};
/** Build the recorded outbound offer stanza (HB-1071). */
const buildVoipOfferNode = (input) => {
    if (!input || typeof input !== 'object') {
        fail('invalid-input', 'a voip offer input object is required');
    }
    const from = reqVoipUserAddress(input.from, 'offer from');
    const callId = reqVoipCallId(input.callId, 'offer callId');
    const groupJid = input.groupJid !== undefined ? canonicalVoipGroupAddressOf(input.groupJid) : canonicalVoipGroupAddressOf(input.to);
    if (input.groupJid !== undefined && groupJid === undefined) {
        fail('invalid-input', 'offer groupJid must be a group address', { what: 'groupJid' });
    }
    const to = groupJid ?? reqVoipUserAddress(input.to, 'offer to');
    if (input.video !== undefined && typeof input.video !== 'boolean') {
        fail('invalid-input', 'offer video must be a boolean when present', { what: 'video' });
    }
    return {
        tag: 'call',
        attrs: { from, to },
        content: [
            {
                tag: 'offer',
                attrs: {
                    'call-id': callId,
                    'call-creator': from,
                    ...(groupJid !== undefined ? { type: 'group', 'group-jid': groupJid } : {})
                },
                ...(input.video === true ? { content: [{ tag: 'video', attrs: {} }] } : {})
            }
        ]
    };
};
exports.buildVoipOfferNode = buildVoipOfferNode;
/** Build the recorded outbound accept stanza (HB-1071). */
const buildVoipAcceptNode = (input) => {
    if (!input || typeof input !== 'object') {
        fail('invalid-input', 'a voip accept input object is required');
    }
    const from = reqVoipUserAddress(input.from, 'accept from');
    const to = canonicalVoipChatAddressOf(input.to);
    if (to === undefined) {
        fail('invalid-input', 'accept to must be a user or group address', { what: 'to' });
    }
    const target = to;
    const callId = reqVoipCallId(input.callId, 'accept callId');
    const creator = input.callCreator !== undefined ? reqVoipUserAddress(input.callCreator, 'accept callCreator') : reqVoipUserAddress(target, 'accept callCreator');
    return {
        tag: 'call',
        attrs: { from, to: target },
        content: [{ tag: 'accept', attrs: { 'call-id': callId, 'call-creator': creator } }]
    };
};
exports.buildVoipAcceptNode = buildVoipAcceptNode;
/** Build the recorded outbound terminate stanza (HB-1071). */
const buildVoipTerminateNode = (input) => {
    if (!input || typeof input !== 'object') {
        fail('invalid-input', 'a voip terminate input object is required');
    }
    const from = reqVoipUserAddress(input.from, 'terminate from');
    const to = canonicalVoipChatAddressOf(input.to);
    if (to === undefined) {
        fail('invalid-input', 'terminate to must be a user or group address', { what: 'to' });
    }
    const target = to;
    const callId = reqVoipCallId(input.callId, 'terminate callId');
    const creator = input.callCreator !== undefined ? reqVoipUserAddress(input.callCreator, 'terminate callCreator') : from;
    return {
        tag: 'call',
        attrs: { from, to: target },
        content: [{ tag: 'terminate', attrs: { 'call-id': callId, 'call-creator': creator } }]
    };
};
exports.buildVoipTerminateNode = buildVoipTerminateNode;
/**
 * Parse one inbound <call> stanza into its transitions, following
 * exactly the recorded pattern of CallsService: the stanza needs a
 * 'from', each child with a 'call-id' is one transition, and a
 * <video> child marks video. Peer data never throws here — a
 * malformed stanza simply yields no transitions.
 */
const parseCallTransitions = (node) => {
    // HB-1004 addendum 293: the stanza tag probe is guarded
    // and every child tag is pinned by the walk — a revoked
    // node yields no transitions and a flipping tag getter
    // cannot change a status after the walk judged it.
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
    const from = canonicalVoipChatAddressOf((0, iq_js_1.attrOf)(stanza, 'from'));
    if (from === undefined) {
        return [];
    }
    const transitions = [];
    for (const { tag: childTag, node: child } of (0, iq_js_1.iterateChildren)(stanza)) {
        if (transitions.length >= 256) {
            break;
        }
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
        transitions.push({ from, callId, status: childTag, ...(video ? { video: true } : {}) });
    }
    return transitions;
};
exports.parseCallTransitions = parseCallTransitions;
// ---- media feeder -------------------------------------------------------------------------
/**
 * Pump opaque frames from an injected source to an injected relay
 * for one call. Frames are validated at this boundary (non-empty
 * Uint8Array, at most MAX_CALL_FRAME_BYTES) BEFORE the relay sees
 * them; an invalid frame stops the pump with a structured error and
 * is never forwarded. The pump is bounded by the caller's maxFrames
 * (sanitised to 1..MAX_FRAMES_PER_PUMP) and by dispose().
 */
class MediaFeeder {
    relay;
    callId;
    kind;
    disposed = false;
    constructor(relay, callId, kind) {
        this.relay = relay;
        this.callId = callId;
        this.kind = kind;
        if (!relay || typeof relay !== 'object' || typeof relay.sendFrame !== 'function') {
            fail('invalid-relay', 'MediaFeeder requires a relay port with a sendFrame function');
        }
        reqString(callId, 'feeder callId');
        if (kind !== 'audio' && kind !== 'video') {
            fail('invalid-input', 'feeder kind must be "audio" or "video"', { kind: String(kind) });
        }
    }
    /** Feed frames until the source is exhausted, the bound is hit, or dispose() runs. Returns the frames forwarded. */
    async pump(source, maxFrames) {
        if (!source || typeof source !== 'object' || typeof source.nextFrame !== 'function') {
            fail('invalid-source', 'pump requires a frame source with a nextFrame function');
        }
        const bound = maxFrames !== undefined && Number.isFinite(maxFrames) ? Math.min(exports.MAX_FRAMES_PER_PUMP, Math.max(1, Math.trunc(maxFrames))) : exports.MAX_FRAMES_PER_PUMP;
        let forwarded = 0;
        while (!this.disposed && forwarded < bound) {
            const frame = await source.nextFrame();
            if (frame === undefined) {
                break;
            }
            if (!(frame instanceof Uint8Array) || frame.length === 0) {
                fail('invalid-frame', 'a media frame must be a non-empty Uint8Array', { callId: this.callId, kind: this.kind });
            }
            if (frame.length > exports.MAX_CALL_FRAME_BYTES) {
                fail('frame-too-large', `a media frame is at most ${exports.MAX_CALL_FRAME_BYTES} bytes, got ${frame.length}`, {
                    callId: this.callId,
                    kind: this.kind,
                    size: frame.length
                });
            }
            try {
                await this.relay.sendFrame(this.callId, this.kind, frame);
            }
            catch (err) {
                if (err instanceof errors_js_1.KernelError) {
                    throw err;
                }
                throw new errors_js_1.KernelError('voip/relay-failed', 'the relay transport failed to accept a media frame', {
                    callId: this.callId,
                    kind: this.kind
                });
            }
            forwarded++;
        }
        return forwarded;
    }
    dispose() {
        this.disposed = true;
    }
    get isDisposed() {
        return this.disposed;
    }
}
exports.MediaFeeder = MediaFeeder;
const TERMINAL_PHASES = new Set(['missed', 'rejected', 'ended']);
const isTerminalPhase = (phase) => TERMINAL_PHASES.has(phase);
/** Append one entry to a call's transition history, dropping the oldest beyond the bound. */
const pushHistory = (history, status, at) => {
    const next = [...history, { status, at }];
    while (next.length > exports.MAX_CALL_HISTORY_ENTRIES) {
        next.shift();
    }
    return next;
};
/**
 * Signaling layer over the recorded call facts. Inbound <call>
 * stanzas are parsed into enriched transitions (parseCallEvents)
 * and folded into a bounded per-instance registry by the local
 * state machine: offers ring (arming the missed-call timer),
 * accepts answer, rejects and terminations close the call out as
 * rejected / missed / ended with timestamps and a duration, and
 * every applied transition is announced on the optional bus as a
 * normalised 'call.state' event. The recorded reject stanza is
 * sent through CallsService unchanged. Outbound offer/accept/
 * terminate (HB-1071) send the recorded transition stanzas
 * through the port query, fold the result into the registry,
 * and start/stop the injected media engine when one is present;
 * a call link joins through the engine port only (no join
 * stanza is recorded, so none is invented).
 */
class VoipSignalingService {
    name = 'voip-signaling';
    calls;
    portOnNode;
    portQuery;
    portCreds;
    engine;
    relay;
    onTransition;
    bus;
    nowFn;
    missedCallTimeoutMs;
    tracked = new bounded_map_js_1.BoundedMap({
        maxEntries: exports.MAX_TRACKED_CALLS,
        onEvict: (callId) => {
            // A capacity-evicted call must not keep a live timer.
            this.clearMissedTimer(callId);
        }
    });
    missedTimers = new Map();
    endedHistory = [];
    feeders = new Set();
    sequence = 0;
    unsubscribe;
    subscribed = false;
    subscriptionGeneration = 0;
    outboundSequence = 0;
    constructor(port, options = {}) {
        // HB-1071: the port slots are snapshotted and bound
        // at construction (the CallsService shape) — the
        // outbound sends below read query/creds, and a slot
        // revoked after construction must take the
        // structured invalid-port verdict, not a raw throw
        // at first use. sendNode is required because the
        // composed CallsService snapshots it.
        const readSlot = (name) => {
            try {
                return port !== null && typeof port === 'object' ? port[name] : undefined;
            }
            catch {
                return undefined;
            }
        };
        const onNodeSlot = readSlot('onNode');
        const querySlot = readSlot('query');
        const sendNodeSlot = readSlot('sendNode');
        if (!isLiveFunction(onNodeSlot) || !isLiveFunction(querySlot) || !isLiveFunction(sendNodeSlot)) {
            fail('invalid-port', 'VoipSignalingService requires a session port with onNode, query and sendNode functions');
        }
        const bindSlot = (slot) => {
            try {
                return slot.bind(port);
            }
            catch {
                return fail('invalid-port', 'VoipSignalingService port slots could not be bound');
            }
        };
        this.portOnNode = bindSlot(onNodeSlot);
        this.portQuery = bindSlot(querySlot);
        const credsSlot = readSlot('creds');
        this.portCreds = isLiveFunction(credsSlot) ? bindSlot(credsSlot) : undefined;
        if (!options || typeof options !== 'object') {
            fail('invalid-input', 'VoipSignalingService options must be an object when supplied');
        }
        this.calls = new calls_js_1.CallsService(port);
        this.engine = options.engine;
        this.relay = options.relay;
        this.onTransition = options.onTransition;
        this.bus = options.bus;
        this.nowFn = options.now ?? Date.now;
        this.missedCallTimeoutMs =
            options.missedCallTimeoutMs !== undefined && Number.isFinite(options.missedCallTimeoutMs) && options.missedCallTimeoutMs >= 0
                ? Math.min(2_147_483_647, Math.trunc(options.missedCallTimeoutMs))
                : exports.DEFAULT_MISSED_CALL_TIMEOUT_MS;
    }
    start() {
        if (this.subscribed) {
            return;
        }
        const generation = this.subscriptionGeneration + 1;
        this.subscriptionGeneration = generation;
        let unsubscribe;
        try {
            unsubscribe = this.portOnNode('call', (node) => {
                if (!this.subscribed || generation !== this.subscriptionGeneration) {
                    return;
                }
                try {
                    this.handleCallNode(node);
                }
                catch {
                    // Peer data must never break the receive loop.
                }
            });
        }
        catch (error) {
            this.subscriptionGeneration += 1;
            if (isKernelErrorValue(error)) {
                throw error;
            }
            fail('invalid-port', 'the voip signaling subscription could not be started');
        }
        if (typeof unsubscribe === 'function') {
            if (!isLiveFunction(unsubscribe)) {
                this.subscriptionGeneration += 1;
                fail('invalid-port', 'the voip signaling subscription returned a dead unsubscribe handle');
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
            fail('invalid-port', 'the voip signaling subscription returned a non-function unsubscribe handle');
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
        this.subscriptionGeneration += 1;
        const unsubscribe = this.unsubscribe;
        this.unsubscribe = undefined;
        this.subscribed = false;
        for (const timer of this.missedTimers.values()) {
            clearTimeout(timer);
        }
        this.missedTimers.clear();
        for (const feeder of this.feeders) {
            feeder.dispose();
        }
        this.feeders.clear();
        this.tracked.clear();
        this.endedHistory.length = 0;
        if (unsubscribe !== undefined) {
            try {
                (0, thenable_js_1.settleThenable)(unsubscribe());
            }
            catch {
                fail('unsubscribe-failed', 'the voip signaling subscription could not be released');
            }
        }
    }
    /** The session's own canonical user address from one guarded creds snapshot. */
    ownIdentity() {
        let meId;
        try {
            meId = this.portCreds?.()?.me?.id;
        }
        catch {
            meId = undefined;
        }
        const identity = canonicalVoipUserAddressOf(meId);
        if (identity === undefined) {
            fail('not-authenticated', 'cannot place a call before the session identity is known');
        }
        return identity;
    }
    /** Send one outbound call stanza through the port query and validate the iq reply (HB-1071). */
    async sendCallNode(node, operation) {
        let result;
        try {
            result = await (0, thenable_js_1.adoptThenable)(this.portQuery(node));
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            fail('send-failed', `the ${operation} stanza could not be sent`, { operation });
        }
        if (!result || typeof result !== 'object' || result.tag !== 'iq') {
            fail('invalid-response', `the ${operation} stanza received no usable iq response`, { operation });
        }
        (0, iq_js_1.assertIqOk)(result, `voip:${operation}`);
    }
    /** Start the injected engine for a call, when one is present; a failure is structured (HB-1071). */
    async startEngineIfPresent(callId, kind) {
        if (!this.engine) {
            return;
        }
        try {
            await (0, thenable_js_1.adoptThenable)(this.engine.startCall(callId, kind));
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            fail('engine-failed', 'the media engine failed to start the call', { callId, kind });
        }
    }
    /** Stop the injected engine for a call, when one is present; a failure is structured (HB-1071). */
    async stopEngineIfPresent(callId) {
        if (!this.engine) {
            return;
        }
        try {
            await (0, thenable_js_1.adoptThenable)(this.engine.stopCall(callId));
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            fail('engine-failed', 'the media engine failed to stop the call', { callId });
        }
    }
    /** The injected clock's value, sanitised at the point of use: a non-finite reading falls back to the wall clock. */
    now() {
        const value = this.nowFn();
        return Number.isFinite(value) ? value : Date.now();
    }
    handleCallNode(node) {
        for (const event of (0, calls_js_1.parseCallEvents)(node)) {
            const tracked = this.applyEvent(event);
            // HB-689: a throwing host observer must not kill the
            // remaining transitions of the same stanza — the bus and
            // the message pipeline isolate host hooks the same way.
            try {
                this.onTransition?.(event, tracked);
            }
            catch {
                // Observer failures are the host's, not the stanza's.
            }
            this.emitState(tracked);
        }
    }
    /** Fold one parsed transition into the registry and return the resulting tracked snapshot. */
    applyEvent(event) {
        const at = this.now();
        const previous = this.tracked.get(event.id);
        const sequence = ++this.sequence;
        if (previous && isTerminalPhase(previous.phase) && event.status !== 'offer') {
            // A late transition for a finished call is recorded in
            // its history but never resurrects the phase or a timer.
            const tracked = {
                ...previous,
                status: event.status,
                sequence,
                history: pushHistory(previous.history, event.status, at)
            };
            this.tracked.set(event.id, tracked);
            return tracked;
        }
        if (!previous || (previous && isTerminalPhase(previous.phase))) {
            // First sight of the call — or a fresh offer reusing the
            // id of a finished one: the record starts over.
            const tracked = {
                callId: event.id,
                peer: event.chatId,
                ...(event.from !== event.chatId ? { caller: event.from } : {}),
                ...(event.callerPn !== undefined ? { callerPn: event.callerPn } : {}),
                status: event.status,
                phase: 'ringing',
                video: event.isVideo ?? false,
                ...(event.isGroup !== undefined ? { isGroup: event.isGroup } : {}),
                ...(event.groupJid !== undefined ? { groupJid: event.groupJid } : {}),
                startedAt: at,
                sequence,
                history: [{ status: event.status, at }]
            };
            if (event.status === 'accept') {
                // First seen already answered: no ring window ever ran.
                tracked.phase = 'accepted';
                tracked.answeredAt = at;
            }
            this.closeOut(tracked, event.status, at);
            this.tracked.set(event.id, tracked);
            if (tracked.phase === 'ringing') {
                this.armMissedTimer(tracked.callId);
            }
            else {
                this.recordEnded(tracked);
            }
            return tracked;
        }
        const tracked = {
            ...previous,
            ...(previous.caller === undefined && event.from !== event.chatId ? { caller: event.from } : {}),
            ...(event.callerPn !== undefined ? { callerPn: event.callerPn } : {}),
            status: event.status,
            video: event.isVideo ?? previous.video,
            ...(event.isGroup !== undefined ? { isGroup: event.isGroup } : {}),
            ...(event.groupJid !== undefined ? { groupJid: event.groupJid } : {}),
            sequence,
            history: pushHistory(previous.history, event.status, at)
        };
        if (event.status === 'accept' && tracked.phase === 'ringing') {
            tracked.phase = 'accepted';
            tracked.answeredAt = at;
            this.clearMissedTimer(event.id);
        }
        else if (event.status === 'offer') {
            // A re-offer restarts the ring window.
            this.armMissedTimer(event.id);
        }
        this.closeOut(tracked, event.status, at);
        this.tracked.set(event.id, tracked);
        if (isTerminalPhase(tracked.phase)) {
            this.clearMissedTimer(event.id);
            this.recordEnded(tracked);
        }
        return tracked;
    }
    /**
     * Apply the terminal half of a transition: a reject closes the
     * call as rejected; a terminate/timeout closes an answered call
     * as ended and an unanswered one as missed. Stamps endedAt and
     * the duration. Non-terminal statuses leave the record open.
     */
    closeOut(tracked, status, at) {
        if (status === 'reject') {
            tracked.phase = 'rejected';
        }
        else if (status === 'terminate' || status === 'timeout') {
            tracked.phase = tracked.phase === 'accepted' ? 'ended' : 'missed';
        }
        else {
            return;
        }
        tracked.endedAt = at;
        tracked.durationMs = at - (tracked.answeredAt ?? tracked.startedAt);
    }
    recordEnded(tracked) {
        this.endedHistory.push({ ...tracked, history: [...tracked.history] });
        while (this.endedHistory.length > exports.MAX_ENDED_CALL_HISTORY) {
            this.endedHistory.shift();
        }
    }
    emitState(tracked) {
        if (!this.bus) {
            return;
        }
        try {
            this.bus.emit('call.state', {
                callId: tracked.callId,
                peer: tracked.peer,
                status: tracked.status,
                phase: tracked.phase,
                video: tracked.video,
                startedAt: tracked.startedAt,
                ...(tracked.answeredAt !== undefined ? { answeredAt: tracked.answeredAt } : {}),
                ...(tracked.endedAt !== undefined ? { endedAt: tracked.endedAt } : {}),
                ...(tracked.durationMs !== undefined ? { durationMs: tracked.durationMs } : {}),
                sequence: tracked.sequence
            });
        }
        catch {
            // A throwing bus listener is the host's failure, not the stanza's.
        }
    }
    armMissedTimer(callId) {
        this.clearMissedTimer(callId);
        if (this.missedCallTimeoutMs <= 0) {
            return;
        }
        const timer = setTimeout(() => {
            this.missedTimers.delete(callId);
            this.expireMissed(callId);
        }, this.missedCallTimeoutMs);
        if (typeof timer.unref === 'function') {
            timer.unref();
        }
        this.missedTimers.set(callId, timer);
    }
    clearMissedTimer(callId) {
        const timer = this.missedTimers.get(callId);
        if (timer !== undefined) {
            clearTimeout(timer);
            this.missedTimers.delete(callId);
        }
    }
    /** The missed-call deadline elapsed with the call still ringing: close it out as missed. */
    expireMissed(callId) {
        const tracked = this.tracked.get(callId);
        if (!tracked || tracked.phase !== 'ringing') {
            return;
        }
        const at = this.now();
        const missed = {
            ...tracked,
            phase: 'missed',
            endedAt: at,
            durationMs: at - tracked.startedAt,
            sequence: ++this.sequence,
            history: pushHistory(tracked.history, 'timeout', at)
        };
        this.tracked.set(callId, missed);
        this.recordEnded(missed);
        this.emitState(missed);
    }
    /** Test-visible: how many missed-call timers are currently armed. */
    get pendingMissedTimers() {
        return this.missedTimers.size;
    }
    /** The tracked state of one call, or undefined when it is not (or no longer) tracked. */
    callState(callId) {
        return this.tracked.get(reqString(callId, 'callId'));
    }
    /** Snapshots of calls that reached a terminal phase, oldest first (bounded). */
    callHistory() {
        return [...this.endedHistory];
    }
    get trackedCallCount() {
        return this.tracked.size;
    }
    /** Build the recorded reject stanza (delegates to CallsService unchanged). */
    buildRejectNode(fromJid, callId) {
        reqString(fromJid, 'reject peer jid');
        reqString(callId, 'reject callId');
        return this.calls.buildRejectNode(fromJid, callId);
    }
    /** Send the recorded reject stanza and validate the reply exactly as CallsService does. */
    async rejectCall(fromJid, callId) {
        reqString(fromJid, 'reject peer jid');
        reqString(callId, 'reject callId');
        await this.calls.rejectCall(fromJid, callId);
        const tracked = this.tracked.get(callId);
        if (tracked && !isTerminalPhase(tracked.phase)) {
            const at = this.now();
            const rejected = {
                ...tracked,
                status: 'reject',
                phase: 'rejected',
                endedAt: at,
                durationMs: at - (tracked.answeredAt ?? tracked.startedAt),
                sequence: ++this.sequence,
                history: pushHistory(tracked.history, 'reject', at)
            };
            this.tracked.set(callId, rejected);
            this.clearMissedTimer(callId);
            this.recordEnded(rejected);
            this.emitState(rejected);
        }
    }
    /**
     * HB-1071: place an outbound call — send the recorded
     * offer stanza, track the ringing call, arm the
     * no-answer window, and start the injected engine when
     * one is present. Resolves the tracked snapshot.
     */
    async offerCall(peerJid, options) {
        if (options !== undefined && (typeof options !== 'object' || options === null || Array.isArray(options))) {
            fail('invalid-input', 'offerCall options must be an object when supplied');
        }
        let video = false;
        let callId;
        let groupJid;
        if (options !== undefined) {
            try {
                if (options.video !== undefined && typeof options.video !== 'boolean') {
                    fail('invalid-input', 'offerCall video must be a boolean when supplied', { what: 'video' });
                }
                video = options.video === true;
                callId = options.callId !== undefined ? reqVoipCallId(options.callId, 'offerCall callId') : undefined;
                if (options.groupJid !== undefined) {
                    groupJid = canonicalVoipGroupAddressOf(options.groupJid);
                    if (groupJid === undefined) {
                        fail('invalid-input', 'offerCall groupJid must be a group address', { what: 'groupJid' });
                    }
                }
            }
            catch (error) {
                if (isKernelErrorValue(error)) {
                    throw error;
                }
                fail('invalid-input', 'offerCall options could not be read');
            }
        }
        const peerGroup = canonicalVoipGroupAddressOf(peerJid);
        const peer = groupJid ?? peerGroup ?? reqVoipUserAddress(peerJid, 'offerCall peerJid');
        const effectiveGroupJid = groupJid ?? peerGroup;
        const from = this.ownIdentity();
        const id = callId ?? `voip-${this.now().toString(36)}-${(++this.outboundSequence).toString(36)}`;
        const node = (0, exports.buildVoipOfferNode)({ to: peer, from, callId: id, video, ...(effectiveGroupJid !== undefined ? { groupJid: effectiveGroupJid } : {}) });
        await this.sendCallNode(node, 'offer');
        const at = this.now();
        const tracked = {
            callId: id,
            peer,
            status: 'offer',
            phase: 'ringing',
            video,
            ...(effectiveGroupJid !== undefined ? { isGroup: true, groupJid: effectiveGroupJid } : {}),
            outbound: true,
            startedAt: at,
            sequence: ++this.sequence,
            history: [{ status: 'offer', at }]
        };
        this.tracked.set(id, tracked);
        this.armMissedTimer(id);
        this.emitState(tracked);
        await this.startEngineIfPresent(id, video ? 'video' : 'audio');
        return tracked;
    }
    /**
     * HB-1071: accept a tracked ringing call — send the
     * recorded accept stanza, answer the registry entry,
     * and start the injected engine when one is present.
     */
    async acceptCall(callId) {
        const id = reqVoipCallId(callId, 'acceptCall callId');
        const trackedRaw = this.tracked.get(id);
        if (trackedRaw === undefined || isTerminalPhase(trackedRaw.phase)) {
            fail('invalid-input', 'acceptCall names no ringing tracked call', { callId: id });
        }
        const tracked = trackedRaw;
        const from = this.ownIdentity();
        const creator = tracked.caller ?? reqVoipUserAddress(tracked.peer, 'acceptCall call creator');
        const node = (0, exports.buildVoipAcceptNode)({ to: tracked.peer, from, callId: id, callCreator: creator });
        await this.sendCallNode(node, 'accept');
        const at = this.now();
        const accepted = {
            ...tracked,
            status: 'accept',
            phase: 'accepted',
            answeredAt: at,
            sequence: ++this.sequence,
            history: pushHistory(tracked.history, 'accept', at)
        };
        this.tracked.set(id, accepted);
        this.clearMissedTimer(id);
        this.emitState(accepted);
        await this.startEngineIfPresent(id, accepted.video ? 'video' : 'audio');
        return accepted;
    }
    /**
     * HB-1071: terminate a tracked call — send the recorded
     * terminate stanza, close the registry entry as ended,
     * and stop the injected engine when one is present. A
     * call already in a terminal phase resolves its
     * snapshot without a second stanza.
     */
    async terminateCall(callId) {
        const id = reqVoipCallId(callId, 'terminateCall callId');
        const trackedRaw = this.tracked.get(id);
        if (trackedRaw === undefined) {
            fail('invalid-input', 'terminateCall names no tracked call', { callId: id });
        }
        const tracked = trackedRaw;
        if (isTerminalPhase(tracked.phase)) {
            return tracked;
        }
        const from = this.ownIdentity();
        const creator = tracked.outbound === true ? from : (tracked.caller ?? reqVoipUserAddress(tracked.peer, 'terminateCall call creator'));
        const node = (0, exports.buildVoipTerminateNode)({ to: tracked.peer, from, callId: id, callCreator: creator });
        await this.sendCallNode(node, 'terminate');
        const at = this.now();
        const ended = {
            ...tracked,
            status: 'terminate',
            phase: 'ended',
            endedAt: at,
            durationMs: at - (tracked.answeredAt ?? tracked.startedAt),
            sequence: ++this.sequence,
            history: pushHistory(tracked.history, 'terminate', at)
        };
        this.tracked.set(id, ended);
        this.clearMissedTimer(id);
        this.recordEnded(ended);
        this.emitState(ended);
        await this.stopEngineIfPresent(id);
        return ended;
    }
    /**
     * HB-1071: join a call through its link. The link is
     * parsed by the recorded call-link shape; no join
     * stanza is recorded, so the join starts the injected
     * media engine and tracks the joined call — without an
     * engine there is nothing to join with, a structured
     * refusal.
     */
    async joinCallLink(url) {
        const parsedLink = (0, calls_js_1.parseCallLink)(url);
        if (parsedLink === undefined) {
            fail('invalid-input', 'joinCallLink requires a recorded call link url', { what: 'url' });
        }
        const link = parsedLink;
        if (!this.engine) {
            fail('engine-not-configured', 'no media engine was injected; joining a call link needs the engine port', {});
        }
        const at = this.now();
        const tracked = {
            callId: link.token,
            peer: url,
            status: 'accept',
            phase: 'accepted',
            video: link.kind === 'video',
            outbound: true,
            linkToken: link.token,
            startedAt: at,
            answeredAt: at,
            sequence: ++this.sequence,
            history: [{ status: 'accept', at }]
        };
        this.tracked.set(link.token, tracked);
        this.emitState(tracked);
        await this.startEngineIfPresent(link.token, link.kind);
        return tracked;
    }
    /**
     * Start the injected media engine for a tracked call. Without an
     * injected engine this is a structured failure — no engine
     * implementation exists in this tree (DEFERRED).
     */
    async startMedia(callId, kind) {
        const id = reqString(callId, 'media callId');
        if (kind !== 'audio' && kind !== 'video') {
            fail('invalid-input', 'media kind must be "audio" or "video"', { kind: String(kind) });
        }
        if (!this.engine) {
            fail('engine-not-configured', 'no media engine was injected; the media engine implementation is deferred in this tree', {
                callId: id
            });
        }
        await this.engine.startCall(id, kind);
    }
    /** Stop the injected media engine for a call; a no-op report (false) when no engine is injected. */
    async stopMedia(callId) {
        const id = reqString(callId, 'media callId');
        if (!this.engine) {
            return false;
        }
        await this.engine.stopCall(id);
        return true;
    }
    /**
     * Build a feeder binding the injected relay to one call. Without
     * an injected relay this fails structurally — the relay wire
     * protocol is DEFERRED, so there is nothing built in to fall
     * back to.
     */
    feederFor(callId, kind) {
        const id = reqString(callId, 'feeder callId');
        if (!this.relay) {
            fail('relay-not-configured', 'no relay transport was injected; the relay wire protocol is deferred in this tree', { callId: id });
        }
        const feeder = new MediaFeeder(this.relay, id, kind);
        this.feeders.add(feeder);
        return feeder;
    }
}
exports.VoipSignalingService = VoipSignalingService;
/**
 * HB-1071: create the call manager for one session port —
 * the factory form of VoipSignalingService (offer / accept /
 * terminate / reject / joinCallLink over the recorded stanzas,
 * with the injected engine/relay ports). The caller owns
 * start/dispose, like every service in this tree.
 */
const createCallManager = (port, options = {}) => new VoipSignalingService(port, options);
exports.createCallManager = createCallManager;
const registerCallServices = (host, port, options = {}) => {
    if (!host || typeof host !== 'object' || typeof host.register !== 'function') {
        fail('invalid-input', 'registerCallServices requires a service host with a register function');
    }
    if (!options || typeof options !== 'object') {
        fail('invalid-input', 'registerCallServices options must be an object when supplied');
    }
    const calls = new calls_js_1.CallsService(port, options.bus);
    const signaling = new VoipSignalingService(port, {
        ...(options.signaling ?? {}),
        ...(options.voipBus ? { bus: options.voipBus } : {})
    });
    host.register(calls);
    host.register(signaling);
    return { calls, signaling };
};
exports.registerCallServices = registerCallServices;
//# sourceMappingURL=voip.js.map