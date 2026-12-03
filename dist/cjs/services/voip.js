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
exports.registerCallServices = exports.VoipSignalingService = exports.MediaFeeder = exports.parseCallTransitions = exports.VOIP_DEFERRED_WIRE_SURFACES = exports.MAX_FRAMES_PER_PUMP = exports.MAX_CALL_FRAME_BYTES = exports.DEFAULT_MISSED_CALL_TIMEOUT_MS = exports.MAX_ENDED_CALL_HISTORY = exports.MAX_CALL_HISTORY_ENTRIES = exports.MAX_TRACKED_CALLS = void 0;
const errors_js_1 = require("../kernel/errors.js");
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
 * terminate are DEFERRED (no recorded wire shape) and throw
 * structurally.
 */
class VoipSignalingService {
    port;
    name = 'voip-signaling';
    calls;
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
    constructor(port, options = {}) {
        this.port = port;
        if (!port || typeof port !== 'object' || typeof port.onNode !== 'function' || typeof port.query !== 'function') {
            fail('invalid-port', 'VoipSignalingService requires a session port with onNode and query functions');
        }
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
/**
 * Opt-in facade wiring for the call stack: construct the call
 * services against a session port and register them on the host —
 * the composition pattern every domain service in this tree uses.
 * Each service subscribes to the 'call' tag exactly once (its own
 * role: stanza processing vs state tracking), the host refuses a
 * duplicate registration, and the host owns start/dispose, so a
 * disposed stack holds no subscription and no timer. Nothing is
 * wired unless the host calls this.
 */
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