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
// - the one recorded outbound call stanza is the reject:
//   <call from=me to=caller><reject call-id call-creator count="0"/>
//   sent through SessionPort.query and validated with assertIqOk.
//
// NOT recorded, and therefore NOT invented here: outbound
// offer/accept/terminate stanza construction, the relay transport
// wire protocol, audio/video frame formats, codec negotiation, and
// any media-engine implementation. Those surfaces are DEFERRED:
// VOIP_DEFERRED_WIRE_SURFACES names them and the outbound methods
// throw a structured 'voip/deferred-wire-shape' instead of
// fabricating a stanza. The relay / engine / frame-source ports
// below are local injection contracts defined by this module —
// opaque Uint8Array frames pass through untouched — not wire claims.
//
// All state lives in class instances (no module singleton). Every
// malformed caller input is rejected at the boundary with a
// structured KernelError whose code starts with 'voip/'.
Object.defineProperty(exports, "__esModule", { value: true });
exports.VoipSignalingService = exports.MediaFeeder = exports.parseCallTransitions = exports.VOIP_DEFERRED_WIRE_SURFACES = exports.MAX_FRAMES_PER_PUMP = exports.MAX_CALL_FRAME_BYTES = exports.MAX_TRACKED_CALLS = void 0;
const errors_js_1 = require("../kernel/errors.js");
const bounded_map_js_1 = require("../store/bounded-map.js");
const calls_js_1 = require("./calls.js");
const iq_js_1 = require("./iq.js");
// ---- bounds (local) -------------------------------------------------------------
/** Registry bound on simultaneously tracked calls (invariant A). */
exports.MAX_TRACKED_CALLS = 1_000;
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
    'outbound-offer-stanza',
    'outbound-accept-stanza',
    'outbound-terminate-stanza',
    'relay-transport-wire-protocol',
    'media-frame-format-and-codec-negotiation',
    'media-engine-implementation'
];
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
const deferredError = (surface) => new errors_js_1.KernelError('voip/deferred-wire-shape', `the wire shape for "${surface}" is not recorded in this tree, so no stanza is fabricated for it`, { surface, deferred: [...exports.VOIP_DEFERRED_WIRE_SURFACES] });
/**
 * Parse one inbound <call> stanza into its transitions, following
 * exactly the recorded pattern of CallsService: the stanza needs a
 * 'from', each child with a 'call-id' is one transition, and a
 * <video> child marks video. Peer data never throws here — a
 * malformed stanza simply yields no transitions.
 */
const parseCallTransitions = (node) => {
    if (!node || typeof node !== 'object' || node.tag !== 'call') {
        return [];
    }
    const stanza = node;
    const from = (0, iq_js_1.attrOf)(stanza, 'from');
    if (!from) {
        return [];
    }
    const transitions = [];
    for (const child of (0, iq_js_1.childrenOf)(stanza)) {
        const callId = (0, iq_js_1.attrOf)(child, 'call-id');
        if (!callId) {
            continue;
        }
        const video = (0, iq_js_1.childrenOf)(child).some((entry) => entry.tag === 'video');
        transitions.push({ from, callId, status: child.tag, ...(video ? { video: true } : {}) });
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
/**
 * Signaling layer over the recorded call facts. Inbound <call>
 * stanzas are parsed into transitions and tracked in a bounded
 * per-instance registry; the recorded reject stanza is sent through
 * CallsService unchanged. Outbound offer/accept/terminate are
 * DEFERRED (no recorded wire shape) and throw structurally.
 */
class VoipSignalingService {
    port;
    name = 'voip-signaling';
    calls;
    engine;
    relay;
    onTransition;
    tracked = new bounded_map_js_1.BoundedMap({ maxEntries: exports.MAX_TRACKED_CALLS });
    feeders = new Set();
    sequence = 0;
    unsubscribe;
    constructor(port, options = {}) {
        this.port = port;
        if (!port || typeof port !== 'object' || typeof port.onNode !== 'function' || typeof port.query !== 'function') {
            fail('invalid-port', 'VoipSignalingService requires a session port with onNode and query functions');
        }
        this.calls = new calls_js_1.CallsService(port);
        this.engine = options.engine;
        this.relay = options.relay;
        this.onTransition = options.onTransition;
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
        for (const feeder of this.feeders) {
            feeder.dispose();
        }
        this.feeders.clear();
        this.tracked.clear();
    }
    handleCallNode(node) {
        for (const transition of (0, exports.parseCallTransitions)(node)) {
            const previous = this.tracked.get(transition.callId);
            const tracked = {
                callId: transition.callId,
                peer: transition.from,
                status: transition.status,
                video: transition.video ?? previous?.video ?? false,
                sequence: ++this.sequence
            };
            this.tracked.set(transition.callId, tracked);
            // HB-689: a throwing host observer must not kill the
            // remaining transitions of the same stanza — the bus and
            // the message pipeline isolate host hooks the same way.
            try {
                this.onTransition?.(transition, tracked);
            }
            catch {
                // Observer failures are the host's, not the stanza's.
            }
        }
    }
    /** The tracked state of one call, or undefined when it is not (or no longer) tracked. */
    callState(callId) {
        return this.tracked.get(reqString(callId, 'callId'));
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
        if (tracked) {
            this.tracked.set(callId, { ...tracked, status: 'reject', sequence: ++this.sequence });
        }
    }
    /** DEFERRED: the outbound offer stanza shape is not recorded in this tree. */
    async offerCall(_peerJid, _options) {
        throw deferredError('outbound-offer-stanza');
    }
    /** DEFERRED: the outbound accept stanza shape is not recorded in this tree. */
    async acceptCall(_callId) {
        throw deferredError('outbound-accept-stanza');
    }
    /** DEFERRED: the outbound terminate stanza shape is not recorded in this tree. */
    async terminateCall(_callId) {
        throw deferredError('outbound-terminate-stanza');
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
//# sourceMappingURL=voip.js.map