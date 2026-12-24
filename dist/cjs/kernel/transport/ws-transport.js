"use strict";
// WebSocket transport built on the `ws` package.
//
// The socket is an implementation detail behind the Transport interface:
// swapping it for another WebSocket client must not affect the session
// layer. All timers created here (connect timeout, keepalive,
// partial-frame stall) are owned by this instance and cleared on
// close/dispose.
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.WsTransport = exports.snapshotWsHeaders = void 0;
const ws_1 = __importDefault(require("ws"));
const errors_js_1 = require("../errors.js");
const safe_render_js_1 = require("../safe-render.js");
const thenable_js_1 = require("../thenable.js");
const transport_js_1 = require("./transport.js");
/** Largest delay a platform timer accepts without overflowing to ~1ms. */
const MAX_TIMER_MS = 2_147_483_647;
/**
 * Largest single inbound WebSocket message accepted. The session
 * layer caps one frame at 10 MiB, but that cap only bites AFTER a
 * whole message has been received and copied; without a transport
 * cap a peer could force unbounded allocation with a single message
 * (SCAN-T1). This ceiling sits above the frame cap — one message may
 * carry a whole maximum frame plus framing, or several smaller
 * frames — while still bounding one message's memory outright. The
 * socket library enforces it by failing the connection, which the
 * reconnect path already treats as a dropped session.
 */
const MAX_INBOUND_MESSAGE_BYTES = 16 * 1024 * 1024;
/**
 * HB-527 addendum 5: the session layer's frame cap, mirrored
 * for the frame-progress tracker — a header declaring more
 * than this is the reassembler's fatal frame-too-large
 * verdict, and the tracker stops judging that stream.
 */
const FRAME_PROGRESS_MAX_FRAME_BYTES = 10 * 1024 * 1024;
/**
 * HB-527 addendum 8: headers the frame-progress tracker
 * parses per inbound message. The tracker mirrored the
 * reassembler's frame cap but not its per-push frame
 * bound, so a 16 MiB message tiled with 4-byte frames
 * burned ~4M completion steps (each re-anchoring the
 * stall deadline) in one synchronous scan before the
 * reassembler's own bound could cut the stream. Past
 * the bound the tracker stops judging the stream —
 * the reassembler fails it fatally on its own verdict.
 */
const FRAME_PROGRESS_MAX_HEADERS_PER_MESSAGE = 1024;
/**
 * HB-527 addendum 7: the partial-frame deadline takes
 * the reassembler's semantics — an explicit 0
 * disables it. The transport used to price 0 through
 * positiveMsOr and arm the 30 s default, so a host
 * disabling the deadline still lost stalled sessions
 * to it.
 */
const sanitizePartialFrameTimeoutMs = (value) => {
    if (value === undefined || !Number.isFinite(value) || value < 0) {
        return 30_000;
    }
    return value > 0 ? Math.min(Math.max(1, Math.round(value)), MAX_TIMER_MS) : 0;
};
/**
 * HB-982 addendum 131: largest queued outbound backlog tolerated
 * before a send refuses. A peer that stops reading used to grow
 * the socket's send buffer without bound — memory proportional
 * to however much the session queued (acks are peer-driven) —
 * and sendTracked promises never settled. Past the cap the send
 * refuses structured and the socket terminates into the
 * failure-close path, exactly like a failed write (HB-891
 * addendum 4).
 */
const MAX_SEND_BUFFER_BYTES = 16 * 1024 * 1024;
/** HB-982 addendum 48: upgrade-header budgets — 10.001 headers (one value 100.000 chars) were snapshotted and re-sent whole on every reconnect. */
const MAX_WS_HEADERS = 64;
/** fix2049 (HB-982 addendum 229): url length cap, aligned with the client surface — the snapshot is retained for the transport's life and re-parsed per reconnect. */
const MAX_WS_URL_LENGTH = 8192;
const MAX_WS_HEADER_NAME_LENGTH = 256;
const MAX_WS_HEADER_VALUE_LENGTH = 8192;
const MAX_WS_HEADERS_TOTAL_LENGTH = 32_768;
/**
 * HB-795 addendum 81: ceiling on each handler registry,
 * mirroring the bus per-event cap. The registries are
 * host-driven and dispose() returns them to zero, but
 * invariant A bounds every collection during its life, not
 * only at teardown: 5.000 handlers used to register without
 * a refusal, and every inbound frame then paid 5.000
 * handler invocations. Re-registering a handler already in
 * the set is not a new registration and stays legal at the
 * cap.
 */
const MAX_WS_HANDLERS_PER_REGISTRY = 256;
/**
 * HB-930 addendum 2: how long a socket must stay open
 * before its open earns a fresh reconnect backoff. The
 * attempt count used to reset on every open, so a peer
 * that accepts then drops at once reconnected at the base
 * delay forever and backoff escalation — this transport's
 * only anti-hammering protection — never happened. A
 * session that outlives this window was a lived session
 * and resets as before; an open that drops inside it
 * keeps its attempt, the transport-level form of the
 * stability verdicts the layers above already apply.
 */
const RECONNECT_STABLE_MS = 1000;
// HB-1004 addenda 247-250 (batch 3.0.24): shape and error probes
// must survive a revoked Proxy — `Array.isArray` and `instanceof`
// run the proxy's getPrototypeOf trap, which throws a raw
// TypeError once the proxy is revoked, replacing the structured
// verdict the probe exists to produce. A value that cannot answer
// its own shape is simply not that shape.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
const isTransportErrorValue = (value) => {
    try {
        return value instanceof errors_js_1.TransportError;
    }
    catch {
        return false;
    }
};
const isArrayBufferValue = (value) => {
    try {
        return value instanceof ArrayBuffer;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 250: `typeof` alone answers 'function' for a
// revoked callable Proxy, yet every call on it throws — the
// verdict accepted a dead handler as a live registration and
// counted it. A function that cannot answer its own prototype
// is not callable in any usable sense.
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
// fix2320 (HB-975 addendum 109): definitive failure fields
// — acknowledged false, or a non-empty error/errors —
// riding on a lawful handler function state that handler
// failed, so it must never be registered or counted. The
// empty domain matches the kernel ack judgement (0, '' and
// [] are no-data, not refusals). A throwing field getter
// proves nothing and is guarded.
const hasDefinitiveFields = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    try {
        const record = value;
        if (record.acknowledged === false) {
            return true;
        }
        const error = record.error;
        if (error !== undefined &&
            error !== null &&
            error !== false &&
            error !== '' &&
            error !== 0 &&
            !(isArrayValue(error) && error.length === 0)) {
            return true;
        }
        const errors = record.errors;
        return (errors !== undefined &&
            errors !== null &&
            errors !== false &&
            errors !== '' &&
            errors !== 0 &&
            !(isArrayValue(errors) && errors.length === 0));
    }
    catch {
        return false;
    }
};
/**
 * Snapshot and validate caller-supplied upgrade headers
 * (HB-982 addendum 48): at most MAX_WS_HEADERS entries, bounded
 * name/value lengths and a bounded total, no control bytes in
 * either (a CR/LF in a value is header injection into the
 * upgrade request). Anything else is a structured bad-options
 * refusal at construction, never a raw socket-library throw at
 * connect time. The walk stops at the cap instead of
 * materialising the whole record first.
 */
const snapshotWsHeaders = (headers) => {
    if (headers === null || typeof headers !== 'object' || isArrayValue(headers)) {
        throw new errors_js_1.TransportError('bad-options', 'WsTransport headers must be a record of header name/value strings');
    }
    const snapshot = {};
    let count = 0;
    let total = 0;
    // HB-1004 addendum 247: the enumeration itself runs host
    // traps — a revoked headers Proxy (or a throwing ownKeys
    // trap) escaped raw from the walk instead of the
    // structured bad-options refusal. The walk's own
    // TransportErrors pass through; any other throw is an
    // unreadable headers record.
    try {
        // HB-982 addendum 194: enumerate OWN keys only — the
        // for...in walk traversed inherited keys without
        // bound (the cap counted only own keys, past the
        // hasOwnProperty skip), so a hostile prototype chain
        // made construction work unboundedly. Object.keys
        // materialises the own-key list the cap then judges.
        const names = Object.keys(headers);
        for (const name of names) {
            count += 1;
            if (count > MAX_WS_HEADERS) {
                throw new errors_js_1.TransportError('bad-options', `WsTransport accepts at most ${MAX_WS_HEADERS} headers`);
            }
            // HB-1004 addendum 149: a throwing value getter escaped
            // raw from this snapshot instead of the structured
            // bad-options refusal its contract promises.
            let value;
            try {
                value = headers[name];
            }
            catch {
                throw new errors_js_1.TransportError('bad-options', 'WsTransport headers could not be read (an accessor threw)');
            }
            // HB-982 addendum 71: a header name must be an HTTP
            // token (RFC 9110 tchar) — a name carrying a space or
            // a colon used to snapshot cleanly and fail only at
            // connect time as a transient connect-failed, so the
            // reconnect policy retried a configuration that can
            // never connect. The token shape subsumes the old
            // control-byte check on names.
            // HB-982 addendum 78: the same permanence applies to
            // the value charset — HTTP field values are latin1,
            // so a value carrying a code point above U+00FF used
            // to snapshot cleanly and throw ERR_INVALID_CHAR at
            // connect time, classified transient, and the
            // reconnect policy retried it forever. Refuse it
            // here as the bad-options it is.
            if (name.length === 0 ||
                name.length > MAX_WS_HEADER_NAME_LENGTH ||
                !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name) ||
                typeof value !== 'string' ||
                value.length > MAX_WS_HEADER_VALUE_LENGTH ||
                /[\u0000-\u001f\u007f]/.test(value) ||
                /[^\u0000-\u00ff]/.test(value)) {
                throw new errors_js_1.TransportError('bad-options', 'WsTransport headers must carry bounded token names and latin1 string values without control bytes');
            }
            total += name.length + value.length;
            if (total > MAX_WS_HEADERS_TOTAL_LENGTH) {
                throw new errors_js_1.TransportError('bad-options', 'WsTransport headers exceed the total header length cap');
            }
            // HB-982 addendum 193: define the entry instead
            // of assigning it — '__proto__' passes the token
            // regex, and a plain assignment invoked the
            // prototype setter instead of creating the own
            // property, silently dropping the header.
            Object.defineProperty(snapshot, name, { value, enumerable: true, writable: true, configurable: true });
        }
    }
    catch (err) {
        if (isTransportErrorValue(err)) {
            throw err;
        }
        throw new errors_js_1.TransportError('bad-options', 'WsTransport headers could not be read (an accessor threw)');
    }
    return snapshot;
};
exports.snapshotWsHeaders = snapshotWsHeaders;
const positiveMsOr = (value, fallback) => {
    // Clamped to the 32-bit timer range (HB-542): an unclamped
    // connectTimeoutMs above MAX_TIMER_MS overflows Node's setTimeout to
    // ~1ms and aborts the connect almost immediately instead of waiting.
    // Floored at 1 ms (HB-542 add. 1): a positive fraction below 1
    // handed raw to a timer fires at ~1 ms while the liveness math
    // still compares against the fraction, killing a healthy socket.
    return value !== undefined && Number.isFinite(value) && value > 0 ? Math.min(Math.max(1, Math.round(value)), MAX_TIMER_MS) : fallback;
};
// HB-1004 addendum 248: `instanceof` runs the getPrototypeOf
// trap on host values — a revoked view threw a raw TypeError
// out of the send gates, and out of sendTracked
// synchronously, breaking its Promise contract. A value
// that cannot answer its own shape is not byte data.
const isByteArray = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 318: byte lengths at this boundary are
// measured through the intrinsic TypedArray getter, never
// the shadowable `byteLength` property — a Buffer carrying
// an own-property byteLength of 0 read as empty to the
// send-buffer cap while the socket queued its real bytes.
// An unmeasurable (Proxy-wrapped) view measures -1 and the
// cap refuses it fail-closed below.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array).prototype, 'byteLength')?.get;
const intrinsicByteLength = (bytes) => {
    try {
        return typedArrayByteLength ? typedArrayByteLength.call(bytes) : bytes.byteLength;
    }
    catch {
        return -1;
    }
};
/** Every error leaving this transport is a TransportError; raw socket errors never cross the boundary. */
const wrapSocketError = (error, code, context) => {
    // HB-1004 addendum 111: a socket error whose message getter
    // throws used to escape raw from inside the error path itself.
    // HB-1004 addendum 249: the classification probe runs
    // guarded — an unprobeable (revoked) error value is not
    // a TransportError, so it takes the wrap like any other
    // foreign error instead of throwing raw out of the
    // error path itself.
    return isTransportErrorValue(error)
        ? error
        : new errors_js_1.TransportError(code, `${context}: ${(0, errors_js_1.safeErrorMessage)(error)}`);
};
/**
 * One recipient's own copy of a transport error (HB-1004 add. 53):
 * the same Error object used to reach every onError handler AND
 * the connect()/sendTracked() rejection, so the first handler
 * rewriting `code` rewrote what later handlers and the awaiting
 * caller saw. Code, message, context, cause and stack carry over.
 */
const copyTransportError = (error) => {
    if (isTransportErrorValue(error)) {
        const suffix = error.code.startsWith('transport/') ? error.code.slice('transport/'.length) : error.code;
        // HB-1004 addendum 111: the message/context reads are
        // guarded like wrapSocketError's — a throwing getter on a
        // foreign TransportError lookalike must not escape raw.
        let context;
        try {
            context = error.context ? { ...error.context } : undefined;
        }
        catch {
            context = undefined;
        }
        const copy = new errors_js_1.TransportError(suffix, (0, errors_js_1.safeErrorMessage)(error), context);
        const cause = error.cause;
        if (cause !== undefined) {
            ;
            copy.cause = cause;
        }
        if (error.stack !== undefined) {
            copy.stack = error.stack;
        }
        return copy;
    }
    const copy = new Error((0, errors_js_1.safeErrorMessage)(error));
    copy.name = (0, errors_js_1.safeStringify)(error.name);
    if (error.stack !== undefined) {
        copy.stack = error.stack;
    }
    return copy;
};
/** Invoke one handler, isolating sync throws and async rejections alike (HB-676 add. 25). */
const invokeHandler = (handler, value) => {
    try {
        // HB-676 addendum 85: settle through settleThenable, not
        // Promise.resolve assimilation — assimilation calls the
        // handler result's then() and discards whatever it
        // returns, so a foreign thenable handing back a rejected
        // promise orphaned that rejection even though the
        // handler itself succeeded.
        (0, thenable_js_1.settleThenable)(handler(value));
    }
    catch {
        // A handler failure must not crash the socket loop or starve
        // the remaining handlers.
    }
};
class WsTransport {
    socket;
    _state = 'idle';
    connectTimer;
    keepAliveTimer;
    partialFrameTimer;
    /**
     * HB-1004 addendum 326: the partial-frame stall deadline
     * on the monotonic clock. Completions move this stamp;
     * the single armed timer checks it when it fires and
     * re-arms only for the remainder — a burst of small
     * frames used to churn one clearTimeout+setTimeout per
     * completed frame.
     */
    partialFrameDeadlineAt = 0;
    /**
     * HB-527 addendum 5: inbound frame-progress tracking for
     * the partial-frame deadline. The deadline's contract is
     * "no completed frame for the budget", but the only
     * signal crossing from the framing layer was a boolean
     * "a partial frame is pending" — on a pipelined stream
     * that boolean never falls (every completion leaves a
     * partial tail), so the timer armed on the first partial
     * fired 30 s later against a healthy, actively-completing
     * stream. The transport therefore watches frame
     * boundaries itself (3-byte length prefix + body, the
     * session framing): a completion re-anchors the deadline,
     * while drip-fed partial bytes earn no credit — the
     * anti-drip property HB-527 addendum 1 established.
     * The tracker holds at most a 3-byte header and a byte
     * countdown; it never buffers frame bodies.
     */
    frameHeaderBytes = [];
    frameBodyRemaining = 0;
    frameTrackerBroken = false;
    /** HB-527 addendum 9: inbound bytes the per-message header bound deferred — resumed at the next message instead of breaking the tracker. Capped at one maximum inbound message; past the cap the tracker breaks and the partial-frame deadline disarms with it. */
    frameTrackerPending;
    /** HB-930 addendum 4: connect attempts started — emitClose compares it across the handler loop so a handler's own reconnect is not charged a second, timer-scheduled attempt. */
    connectGeneration = 0;
    reconnectTimer;
    /** HB-930 addendum 2: the stability timer for the current socket — armed on open, it resets the reconnect attempt only once the session has outlived the instant-drop window; every close/dispose path clears it. */
    reconnectStableTimer;
    // fix1966 (HB-795 addendum 142): registries refcount per
    // handler — two owners subscribing the same function each
    // hold a registration, and one owner's unsubscribe (or a
    // stale handle re-invoked after re-registration) must not
    // detach the other's.
    dataHandlers = new Map();
    closeHandlers = new Map();
    errorHandlers = new Map();
    disposed = false;
    closeExpected = false;
    lastAttemptFailed = false;
    /** Whether the current socket's close has already been notified (HB-994: exactly once, force-close included). */
    closeNotified = false;
    /**
     * fix1321 (HB-813 addendum 6): the in-flight close of
     * the socket it names. Concurrent close() calls used
     * to each register a 'close' listener and a force
     * timer on the same socket — twenty concurrent calls
     * tripped MaxListenersExceededWarning and multiplied
     * the timers, against the transport contract's
     * idempotent close. Concurrent calls for one socket
     * now share this promise; a close for a newer socket
     * starts its own.
     */
    closeInFlight;
    closeInFlightSocket;
    /**
     * HB-994 addendum 1: every socket whose close has been
     * notified, by identity. A failed attempt whose error
     * handler reconnected synchronously installs a replacement
     * socket before the old socket's 'close' event arrives;
     * the identity guard then dropped that close entirely, so
     * the failed attempt was never close-notified. The
     * superseded branch of the close handler consults this
     * set to emit the deferred notification exactly once —
     * and never for a socket the force-close path already
     * notified synthetically.
     */
    notifiedSockets = new WeakSet();
    /**
     * Last moment the peer proved liveness (any inbound
     * message or a pong), on the monotonic clock: the
     * keepalive compares elapsed time, and a wall-clock
     * jump must not age the stamp into a false death
     * verdict (HB-1004 addendum 331).
     */
    lastActivityMonoAt = 0;
    options;
    /**
     * HB-1018 addendum 91: the URL as error messages may render
     * it — protocol, host, and path only. The configured URL
     * can carry credentials (userinfo, a signed-URL query
     * token), and error text reaches onError handlers and
     * third-party logs; the connection itself keeps using the
     * full URL.
     */
    diagnosticUrl;
    constructor(options) {
        // HB-975 addendum 29: an array is not an options record.
        if (!options || typeof options !== 'object' || isArrayValue(options)) {
            // A null/undefined options object from a JS host is a
            // configuration failure, not a TypeError (HB-772).
            throw new errors_js_1.TransportError('bad-options', 'WsTransport requires an options object with a url');
        }
        // HB-729 addendum 23: a typo'd key (`keepAliveMS`) used
        // to drop silently — keepalive stayed off, or a
        // `reconnect:{enable:false}` typo left reconnect armed.
        // Unknown keys refuse up front; the enumeration is
        // guarded against a throwing ownKeys trap.
        {
            let keys;
            try {
                keys = Object.keys(options);
            }
            catch {
                throw new errors_js_1.TransportError('bad-options', 'WsTransport options could not be read');
            }
            const known = new Set(['url', 'headers', 'connectTimeoutMs', 'keepAliveMs', 'partialFrameTimeoutMs', 'reconnect']);
            if (keys.length > 64) {
                throw new errors_js_1.TransportError('bad-options', 'WsTransport options carry too many keys');
            }
            for (const key of keys) {
                if (!known.has(key)) {
                    throw new errors_js_1.TransportError('bad-options', `WsTransport options received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`, { key: (0, safe_render_js_1.sliceWellFormed)(key, 512) });
                }
            }
        }
        // HB-1004 addendum 56: snapshot every option once at
        // construction, nested reconnect/headers included. The live
        // options object used to be read on every connect, so a host
        // mutating url/reconnect.baseMs after construction rewrote a
        // transport already in service — and nextReconnectDelay read
        // the mutated backoff while ReconnectTimer (which snapshots,
        // transport.ts) kept the original schedule, so the diagnostic
        // delay disagreed with the timer. Both now read this snapshot.
        // HB-1004 addendum 127: the snapshot reads are guarded — a
        // throwing options getter escaped raw from the constructor.
        let url;
        try {
            url = options.url;
        }
        catch {
            throw new errors_js_1.TransportError('bad-options', 'WsTransport options could not be read');
        }
        // HB-1018 addendum 59: the url and header values are
        // validated here, at construction — a lone surrogate (or
        // a blank/non-string url) used to snapshot verbatim and
        // fail only inside the socket library at connect time,
        // as an opaque raw throw instead of a structured
        // bad-options refusal.
        if (typeof url !== 'string' || url.length > MAX_WS_URL_LENGTH || url.trim().length === 0 || /[\s\u0000-\u001f\u007f]/.test(url) || (0, safe_render_js_1.hasLoneSurrogate)(url)) {
            throw new errors_js_1.TransportError('bad-options', 'WsTransport requires a non-empty url string');
        }
        // HB-982 addendum 71: the scheme is part of the
        // construction contract — an http: url used to
        // snapshot cleanly and fail at connect as a
        // transient connect-failed, so the reconnect policy
        // retried a configuration that can never connect.
        // Only ws:/wss: can ever open here.
        // HB-982 addendum 86: a url too broken to parse is
        // the same permanent configuration failure — it used
        // to keep the HB-572 connect path, so construction
        // passed, the socket constructor threw at connect as
        // a transient connect-failed, and the reconnect
        // policy retried a url that can never parse without
        // bound. The HB-572 path stands for socket
        // constructor failures at connect; an unparseable
        // url is refused here instead.
        let parsedUrl;
        try {
            parsedUrl = new URL(url);
        }
        catch {
            throw new errors_js_1.TransportError('bad-options', 'WsTransport requires a parseable ws: or wss: url');
        }
        if (parsedUrl.protocol !== 'ws:' && parsedUrl.protocol !== 'wss:') {
            throw new errors_js_1.TransportError('bad-options', 'WsTransport requires a ws: or wss: url');
        }
        let headersOption;
        try {
            headersOption = options.headers;
        }
        catch {
            throw new errors_js_1.TransportError('bad-options', 'WsTransport options could not be read');
        }
        // HB-982 addendum 48: the bounded snapshot runs FIRST —
        // Object.entries used to materialise every header before
        // any cap was checked. The surrogate check then runs over
        // the bounded snapshot only.
        let headers;
        if (headersOption !== undefined) {
            try {
                headers = (0, exports.snapshotWsHeaders)(headersOption);
            }
            catch (err) {
                if (isTransportErrorValue(err)) {
                    throw err;
                }
                throw new errors_js_1.TransportError('bad-options', 'WsTransport headers could not be read');
            }
            for (const [name, value] of Object.entries(headers)) {
                if ((0, safe_render_js_1.hasLoneSurrogate)(name) || (0, safe_render_js_1.hasLoneSurrogate)(value)) {
                    throw new errors_js_1.TransportError('bad-options', 'WsTransport header names and values must be well-formed strings without control characters');
                }
            }
        }
        let connectTimeoutMs;
        let keepAliveMs;
        let partialFrameTimeoutMs;
        let reconnectOption;
        try {
            connectTimeoutMs = options.connectTimeoutMs;
            keepAliveMs = options.keepAliveMs;
            partialFrameTimeoutMs = options.partialFrameTimeoutMs;
            reconnectOption = options.reconnect;
        }
        catch {
            throw new errors_js_1.TransportError('bad-options', 'WsTransport options could not be read');
        }
        // fix2068 (HB-729 addendum 58): the numeric options take
        // a type verdict at construction — an env-string
        // keepAliveMs silently disabled ping, and a string
        // partialFrameTimeoutMs silently became the 30 s
        // default. Range stays sanitised at the use sites; a
        // present non-finite/non-number value is bad-options.
        for (const [name, value] of [
            ['connectTimeoutMs', connectTimeoutMs],
            ['keepAliveMs', keepAliveMs],
            ['partialFrameTimeoutMs', partialFrameTimeoutMs]
        ]) {
            if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value))) {
                throw new errors_js_1.TransportError('bad-options', `WsTransport ${name} must be a finite number of milliseconds when supplied`);
            }
        }
        // HB-729 addendum 7: a truthy non-object reconnect (the
        // string 'false' from an env/JSON config) used to arm the
        // reconnect timer through the bare truthiness check
        // below. Only an options object, false, or absence is a
        // reconnect setting.
        if (reconnectOption !== undefined &&
            reconnectOption !== false &&
            (typeof reconnectOption !== 'object' || reconnectOption === null || isArrayValue(reconnectOption))) {
            throw new errors_js_1.TransportError('bad-options', 'WsTransport reconnect must be a backoff options object or false');
        }
        let reconnect;
        if (reconnectOption && typeof reconnectOption === 'object') {
            // HB-729 addendum 23: the nested backoff record
            // takes the same unknown-key refusal — a typo'd
            // `baseMS` silently reverted the schedule.
            {
                let keys;
                try {
                    keys = Object.keys(reconnectOption);
                }
                catch {
                    throw new errors_js_1.TransportError('bad-options', 'WsTransport reconnect options could not be read');
                }
                const known = new Set(['baseMs', 'factor', 'maxMs']);
                if (keys.length > 64) {
                    throw new errors_js_1.TransportError('bad-options', 'WsTransport reconnect options carry too many keys');
                }
                for (const key of keys) {
                    if (!known.has(key)) {
                        throw new errors_js_1.TransportError('bad-options', `WsTransport reconnect options received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`, { key: (0, safe_render_js_1.sliceWellFormed)(key, 512) });
                    }
                }
            }
            // HB-1004 addendum 127: same guarded read for the
            // nested backoff fields.
            let baseMs;
            let factor;
            let maxMs;
            try {
                baseMs = reconnectOption.baseMs;
                factor = reconnectOption.factor;
                maxMs = reconnectOption.maxMs;
            }
            catch {
                throw new errors_js_1.TransportError('bad-options', 'WsTransport reconnect options could not be read');
            }
            reconnect = {
                ...(baseMs !== undefined ? { baseMs } : {}),
                ...(factor !== undefined ? { factor } : {}),
                ...(maxMs !== undefined ? { maxMs } : {})
            };
        }
        else {
            reconnect = reconnectOption;
        }
        // HB-1018 addendum 107: the diagnostic form is
        // protocol//host only. Userinfo and query were
        // already dropped (addendum 91), but the path rode
        // verbatim into every connect/send/socket error —
        // a signed URL carrying its token in the path
        // leaked the whole token to onError and any log
        // behind it on each failed connection. The host
        // names the endpoint a diagnostic needs; the path
        // is the host's routing detail, not the failure's.
        this.diagnosticUrl = `${parsedUrl.protocol}//${parsedUrl.host}`;
        this.options = {
            url,
            ...(headers !== undefined ? { headers } : {}),
            ...(connectTimeoutMs !== undefined ? { connectTimeoutMs } : {}),
            ...(keepAliveMs !== undefined ? { keepAliveMs } : {}),
            ...(partialFrameTimeoutMs !== undefined ? { partialFrameTimeoutMs } : {}),
            ...(reconnect !== undefined ? { reconnect } : {})
        };
        if (reconnect) {
            this.reconnectTimer = new transport_js_1.ReconnectTimer(reconnect, () => {
                void this.connect().catch(() => {
                    // A failed attempt reports through onError; the close path
                    // schedules the next attempt.
                });
            });
        }
    }
    get state() {
        return this._state;
    }
    connect() {
        if (this.disposed) {
            return Promise.reject(new errors_js_1.TransportError('disposed', 'transport has been disposed'));
        }
        if (this._state === 'open' || this._state === 'connecting' || this._state === 'closing') {
            return Promise.reject(new errors_js_1.TransportError('bad-state', `cannot connect while ${this._state}`));
        }
        this._state = 'connecting';
        this.connectGeneration += 1;
        this.closeExpected = false;
        this.lastAttemptFailed = false;
        this.closeNotified = false;
        // HB-930 facet 2: a fresh connect attempt re-arms the
        // reconnect timer — close() stops it, and without this a
        // connect after close() could fail with no retry ever
        // scheduled, where the identical sequence without the
        // close() retried normally.
        this.reconnectTimer?.rearm();
        const timeoutMs = positiveMsOr(this.options.connectTimeoutMs, 30_000);
        return new Promise((resolve, reject) => {
            let socket;
            try {
                socket = new ws_1.default(this.options.url, { headers: this.options.headers ?? {}, maxPayload: MAX_INBOUND_MESSAGE_BYTES });
            }
            catch (err) {
                // The constructor throws raw errors (e.g. SyntaxError for a
                // malformed URL); the caller only ever sees TransportError.
                this._state = 'closed';
                const error = wrapSocketError(err, 'connect-failed', `connection to ${this.diagnosticUrl} failed`);
                this.emitError(error);
                reject(copyTransportError(error));
                // No socket exists, so no 'close' event will ever fire for
                // this attempt: run the close notification and reconnect
                // scheduling the socket close path performs, or onClose
                // subscribers and the reconnect policy are silently
                // bypassed for this failure class (HB-572).
                this.emitClose({ reason: '', unexpected: !this.closeExpected });
                return;
            }
            this.socket = socket;
            let settled = false;
            // HB-994 addendum 1: per-attempt close bookkeeping.
            // fail() runs before the socket's 'close' event; an
            // error handler that reconnects synchronously
            // supersedes this socket in between, and the close
            // handler's identity guard then swallowed this
            // attempt's close notification. These locals carry
            // the attempt's own verdict into that later event,
            // immune to the shared fields connect() resets.
            let attemptFailed = false;
            let attemptCloseUnexpected = false;
            const fail = (error) => {
                if (settled) {
                    return;
                }
                settled = true;
                attemptFailed = true;
                attemptCloseUnexpected = !this.closeExpected;
                this.lastAttemptFailed = true;
                if (this.socket === socket) {
                    // Only the current socket may move shared state: a
                    // superseded attempt timing out must not stamp
                    // 'closed' over its live replacement (HB-1009).
                    this.clearConnectTimer();
                    this._state = 'closed';
                }
                // HB-1058: a deliberate close() during connecting
                // aborts the handshake, and the socket library
                // reports that abort as an 'error' before 'close'
                // — fail() then emitted transport/connect-failed
                // to onError subscribers, indistinguishable from
                // a peer failure, for a cancellation the host
                // itself ordered. The connect() rejection still
                // carries the verdict and onClose still reports
                // unexpected=false; the error channel stays
                // silent for an expected terminal close. fail()
                // only runs before open (settled flips on open),
                // so closeExpected here always means the host
                // cancelled this attempt.
                if (!this.closeExpected) {
                    this.emitError(error);
                }
                reject(copyTransportError(error));
            };
            this.connectTimer = setTimeout(() => {
                try {
                    socket.terminate();
                }
                catch {
                    // already gone
                }
                fail(new errors_js_1.TransportError('connect-timeout', `connection did not open within ${timeoutMs}ms`));
            }, timeoutMs);
            socket.on('open', () => {
                if (this.socket !== socket) {
                    if (!settled) {
                        // Superseded before it opened: settle this
                        // attempt instead of leaving its promise to
                        // the connect timeout, whose fail() would
                        // then stamp state over the replacement
                        // (HB-1009).
                        settled = true;
                        reject(new errors_js_1.TransportError('superseded', 'connection attempt was superseded before it opened'));
                    }
                    return;
                }
                if (settled) {
                    return;
                }
                settled = true;
                this.clearConnectTimer();
                // HB-527 addendum 5: a fresh socket generation
                // starts a fresh frame stream — the progress
                // tracker must not carry the dead generation's
                // partial frame into it.
                this.resetFrameTracker();
                this._state = 'open';
                this.lastActivityMonoAt = performance.now();
                // HB-930 addendum 2: an open re-arms the
                // reconnect timer but no longer resets its
                // attempt count — the reset is earned only
                // by outliving the stability window (see
                // armReconnectStableTimer), so an
                // accept-then-drop peer escalates its
                // backoff instead of hammering at the base
                // delay forever.
                this.reconnectTimer?.rearm();
                this.armReconnectStableTimer(socket);
                this.startKeepAlive();
                resolve();
            });
            socket.on('pong', () => {
                if (this.socket === socket) {
                    this.lastActivityMonoAt = performance.now();
                }
            });
            socket.on('message', (data) => {
                if (this.socket !== socket) {
                    return;
                }
                this.lastActivityMonoAt = performance.now();
                const bytes = toBytes(data);
                if (bytes) {
                    // HB-527 addendum 5: frame completions
                    // re-anchor the partial-frame deadline
                    // (see the tracker fields) — tracked
                    // before the handlers run, so the
                    // framing layer's own signal below
                    // observes the already re-anchored
                    // timer.
                    this.trackInboundFrameProgress(bytes);
                    for (const handler of [...this.dataHandlers.keys()]) {
                        if (this.disposed) {
                            break;
                        }
                        // HB-1004 add. 53: each handler gets its own
                        // copy — the first handler mutating the shared
                        // bytes rewrote the frame for every later one
                        // (the close-info copy of add. 5, for data).
                        this.invokeRegisteredHandler(this.dataHandlers, handler, Buffer.from(bytes));
                    }
                }
            });
            socket.on('error', (err) => {
                if (!settled) {
                    fail(wrapSocketError(err, 'connect-failed', `connection to ${this.diagnosticUrl} failed`));
                }
                else if (this.socket === socket && !this.closeExpected) {
                    // HB-1058: an error surfacing while an
                    // expected close is in flight is part of
                    // that terminal close, which the 'close'
                    // event reports once — emitting it here
                    // too double-reports a normal shutdown.
                    this.emitError(wrapSocketError(err, 'socket-error', `socket error on connection to ${this.diagnosticUrl}`));
                }
            });
            socket.on('close', (code, reason) => {
                if (!settled) {
                    // close()/dispose() or a peer drop before 'open': the pending
                    // connect() promise must settle, never hang. Settling is
                    // local to this attempt, so it runs even when this socket
                    // has already been superseded.
                    fail(new errors_js_1.TransportError('closed-before-open', 'connection closed before it opened'));
                }
                if (this.socket !== socket) {
                    // A superseded socket (force-timed-out close(), dispose()):
                    // its late close must never touch the current connection's
                    // state or keepalive (HB-571).
                    // HB-994 addendum 1: one exception — a FAILED
                    // attempt superseded by a synchronous reconnect
                    // from its own error handler was never
                    // close-notified at all: fail() emitted the
                    // error, the handler installed the replacement,
                    // and this guard dropped the close, so
                    // subscribers counted one close for two
                    // attempts. Emit that attempt's deferred close
                    // now, exactly once (notifiedSockets), with
                    // the verdict fail() captured. The reconnect
                    // policy is not engaged: a replacement attempt
                    // already owns the connection, and scheduling
                    // would only inflate the backoff attempt count
                    // for a connect() the state guard refuses.
                    if (attemptFailed && !this.disposed && !this.notifiedSockets.has(socket)) {
                        this.notifiedSockets.add(socket);
                        this.emitClose({ code, reason: reason.toString('utf8'), unexpected: attemptCloseUnexpected }, false);
                    }
                    return;
                }
                this.stopKeepAlive();
                this.clearReconnectStableTimer();
                this.clearPartialFrameTimer();
                const wasOpen = this._state === 'open';
                const failedAttempt = this.lastAttemptFailed;
                this.lastAttemptFailed = false;
                this._state = 'closed';
                this.socket = undefined;
                this.closeNotified = true;
                this.notifiedSockets.add(socket);
                const info = {
                    code,
                    reason: reason.toString('utf8'),
                    unexpected: !this.closeExpected && (wasOpen || failedAttempt)
                };
                this.emitClose(info);
            });
        });
    }
    /**
     * HB-982 addendum 131: refuse a send that would push the
     * socket's queued backlog past the cap. The refusal
     * terminates the socket into the failure-close path (the
     * HB-891 addendum 4 treatment): a peer that stopped
     * reading is a broken session, and queueing more only
     * grows memory while every tracked send hangs.
     */
    assertSendBufferRoom(socket, data) {
        // HB-1004 addendum 318: the data length is judged by
        // the intrinsic getter, and an unmeasurable view
        // fails closed — the raw `data.byteLength` read let
        // a shadowed 0 pass the cap while the socket queued
        // the view's real bytes, and the fail-open catch
        // waved through anything whose measurement threw.
        const dataLength = intrinsicByteLength(data);
        if (dataLength < 0) {
            throw new errors_js_1.TransportError('bad-data', 'send data could not be measured (not a genuine byte view)');
        }
        let buffered = 0;
        try {
            buffered = socket.bufferedAmount;
        }
        catch {
            return;
        }
        if (typeof buffered !== 'number' || !Number.isFinite(buffered) || buffered + dataLength <= MAX_SEND_BUFFER_BYTES) {
            return;
        }
        if (this.socket === socket && this._state === 'open') {
            try {
                socket.terminate();
            }
            catch {
                // The close path owns whatever follows.
            }
        }
        throw new errors_js_1.TransportError('send-buffer-full', `send buffer on connection to ${this.diagnosticUrl} is full (${buffered} bytes queued, cap ${MAX_SEND_BUFFER_BYTES}); the peer is not reading`, { bufferedAmount: buffered, capBytes: MAX_SEND_BUFFER_BYTES });
    }
    send(data) {
        if (this._state !== 'open' || !this.socket) {
            throw new errors_js_1.TransportError('not-open', `cannot send while transport is ${this._state}`);
        }
        if (!isByteArray(data)) {
            // A JS host sending a non-byte value must meet the same
            // structured boundary as every other failure here, not a
            // raw socket TypeError or a silently coerced frame
            // (HB-986).
            throw new errors_js_1.TransportError('bad-data', 'send requires a Uint8Array');
        }
        // fix2450 (HB-527 addendum 12): lawful bytes carrying
        // a definitive refusal field are declared-failed
        // material and must never reach the socket.
        if (hasDefinitiveFields(data)) {
            throw new errors_js_1.TransportError('bad-data', 'send data carries a definitive refusal field');
        }
        const socket = this.socket;
        this.assertSendBufferRoom(socket, data);
        try {
            socket.send(data, (err) => {
                if (err) {
                    // HB-1058 addendum 1: a host-ordered close
                    // errors the queued writes — that is the
                    // shutdown working, not a peer failure, so
                    // the send-failed verdict takes the same
                    // closeExpected gate fail() and the socket
                    // error handler already carry.
                    if (!this.closeExpected && this.socket === socket) {
                        this.emitError(wrapSocketError(err, 'send-failed', `send on connection to ${this.diagnosticUrl} failed`));
                    }
                    // HB-891 addendum 4: an async write failure
                    // left the socket open and the session
                    // desynchronized — the frame is lost but
                    // later frames keep "succeeding" into a
                    // stream the peer can no longer read. A
                    // failed write is a broken socket: terminate
                    // it so the close path runs as a failure
                    // close (closeExpected is false while open).
                    if (this.socket === socket && this._state === 'open') {
                        try {
                            socket.terminate();
                        }
                        catch {
                            // The close path owns whatever follows.
                        }
                    }
                }
            });
        }
        catch (err) {
            throw wrapSocketError(err, 'send-failed', `send on connection to ${this.diagnosticUrl} failed`);
        }
    }
    sendTracked(data) {
        if (this._state !== 'open' || !this.socket) {
            return Promise.reject(new errors_js_1.TransportError('not-open', `cannot send while transport is ${this._state}`));
        }
        if (!isByteArray(data)) {
            return Promise.reject(new errors_js_1.TransportError('bad-data', 'sendTracked requires a Uint8Array'));
        }
        // fix2450 (HB-527 addendum 12): as send() above.
        if (hasDefinitiveFields(data)) {
            return Promise.reject(new errors_js_1.TransportError('bad-data', 'sendTracked data carries a definitive refusal field'));
        }
        const socket = this.socket;
        try {
            this.assertSendBufferRoom(socket, data);
        }
        catch (err) {
            const error = isTransportErrorValue(err) ? err : wrapSocketError(err, 'send-failed', `send on connection to ${this.diagnosticUrl} failed`);
            // HB-1058 addendum 1: the rejection always stands;
            // the onError verdict is gated like send()'s.
            if (!this.closeExpected && this.socket === socket) {
                this.emitError(error);
            }
            return Promise.reject(copyTransportError(error));
        }
        return new Promise((resolve, reject) => {
            try {
                socket.send(data, (err) => {
                    if (err) {
                        const error = wrapSocketError(err, 'send-failed', `send on connection to ${this.diagnosticUrl} failed`);
                        // HB-1058 addendum 1: see send() — a
                        // host-ordered close erroring this queued
                        // write rejects the tracked send but emits
                        // no peer-failure verdict.
                        if (!this.closeExpected && this.socket === socket) {
                            this.emitError(error);
                        }
                        // HB-891 addendum 4: as send() — a failed
                        // write terminates the socket into the
                        // failure-close path.
                        if (this.socket === socket && this._state === 'open') {
                            try {
                                socket.terminate();
                            }
                            catch {
                                // The close path owns whatever follows.
                            }
                        }
                        reject(copyTransportError(error));
                        return;
                    }
                    resolve();
                });
            }
            catch (err) {
                const error = wrapSocketError(err, 'send-failed', `send on connection to ${this.diagnosticUrl} failed`);
                if (!this.closeExpected && this.socket === socket) {
                    this.emitError(error);
                }
                reject(copyTransportError(error));
            }
        });
    }
    close() {
        // fix1321: coalesce concurrent closes of one socket
        // onto the in-flight close (see closeInFlight).
        const socket = this.socket;
        if (socket !== undefined && this.closeInFlightSocket === socket && this.closeInFlight !== undefined) {
            return this.closeInFlight;
        }
        const run = this.performClose();
        if (socket !== undefined) {
            this.closeInFlight = run;
            this.closeInFlightSocket = socket;
            const clear = () => {
                if (this.closeInFlight === run) {
                    this.closeInFlight = undefined;
                    this.closeInFlightSocket = undefined;
                }
            };
            void run.then(clear, clear);
        }
        return run;
    }
    async performClose() {
        this.closeExpected = true;
        this.reconnectTimer?.stop();
        this.stopKeepAlive();
        this.clearReconnectStableTimer();
        this.clearPartialFrameTimer();
        this.clearConnectTimer();
        const socket = this.socket;
        if (!socket) {
            if (this._state !== 'connecting' && this._state !== 'open') {
                this._state = 'closed';
            }
            return;
        }
        this._state = 'closing';
        await new Promise((resolve) => {
            let forceTimer;
            const done = () => {
                if (forceTimer !== undefined) {
                    clearTimeout(forceTimer);
                    forceTimer = undefined;
                }
                resolve();
            };
            socket.once('close', done);
            try {
                socket.close();
            }
            catch {
                done();
                return;
            }
            forceTimer = setTimeout(() => {
                forceTimer = undefined;
                // The peer never answered the close handshake. Unregister
                // the socket before terminating it, so its late 'close'
                // event is recognised as stale and can never run against
                // a newer connection (HB-571) — but the close itself
                // must still be notified exactly once (HB-994):
                // unregistering first used to make the socket's own
                // close handler return at the identity guard before
                // emitClose, so a failure close against a blackholed
                // peer left the owner zombie-open with no reconnect
                // signal at all. Emit a synthetic close for the socket
                // being force-closed when it is still current and its
                // real close was never notified.
                const notify = this.socket === socket && !this.closeNotified && !this.disposed;
                const unexpected = !this.closeExpected || this.lastAttemptFailed;
                if (this.socket === socket) {
                    this.socket = undefined;
                    this._state = 'closed';
                    this.closeNotified = true;
                    // HB-994 addendum 1: the synthetic close
                    // below is this socket's one notification —
                    // its real 'close' event, arriving after
                    // terminate(), must not re-emit through
                    // the superseded branch.
                    this.notifiedSockets.add(socket);
                    this.lastAttemptFailed = false;
                }
                try {
                    socket.terminate();
                }
                catch {
                    // already gone
                }
                if (notify) {
                    this.emitClose({ code: 1006, reason: 'close handshake timed out', unexpected });
                }
                resolve();
            }, 2000);
            forceTimer.unref?.();
        });
        if (this.socket === socket) {
            this.socket = undefined;
        }
        // A close handler may have started a replacement connection
        // synchronously during emitClose (HB-1009): this continuation
        // must not stamp 'closed' over that live attempt, or a third
        // connect() would be admitted alongside it. Only settle the
        // state when this close still owns it.
        if (this.socket === undefined && this._state === 'closing') {
            this._state = 'closed';
        }
    }
    dispose() {
        this.disposed = true;
        this.reconnectTimer?.stop();
        this.stopKeepAlive();
        this.clearReconnectStableTimer();
        this.clearPartialFrameTimer();
        this.clearConnectTimer();
        if (this.socket) {
            try {
                this.socket.terminate();
            }
            catch {
                // already gone
            }
            this.socket = undefined;
        }
        this._state = 'closed';
        this.dataHandlers.clear();
        this.closeHandlers.clear();
        this.errorHandlers.clear();
    }
    onData(handler) {
        this.requireHandler(handler);
        if (this.disposed) {
            // A handler registered on a disposed transport can never
            // fire; accepting it silently strands the subscriber
            // (HB-989), exactly like subscribing on a disposed bus.
            throw new errors_js_1.TransportError('disposed', 'cannot subscribe on a disposed transport');
        }
        this.requireHandlerCapacity(this.dataHandlers, handler);
        this.dataHandlers.set(handler, (this.dataHandlers.get(handler) ?? 0) + 1);
        let released = false;
        return () => {
            if (released) {
                return;
            }
            released = true;
            const refs = this.dataHandlers.get(handler);
            if (refs === undefined || refs <= 1) {
                this.dataHandlers.delete(handler);
            }
            else {
                this.dataHandlers.set(handler, refs - 1);
            }
        };
    }
    onClose(handler) {
        this.requireHandler(handler);
        if (this.disposed) {
            // A handler registered on a disposed transport can never
            // fire; accepting it silently strands the subscriber
            // (HB-989), exactly like subscribing on a disposed bus.
            throw new errors_js_1.TransportError('disposed', 'cannot subscribe on a disposed transport');
        }
        this.requireHandlerCapacity(this.closeHandlers, handler);
        this.closeHandlers.set(handler, (this.closeHandlers.get(handler) ?? 0) + 1);
        let released = false;
        return () => {
            if (released) {
                return;
            }
            released = true;
            const refs = this.closeHandlers.get(handler);
            if (refs === undefined || refs <= 1) {
                this.closeHandlers.delete(handler);
            }
            else {
                this.closeHandlers.set(handler, refs - 1);
            }
        };
    }
    onError(handler) {
        this.requireHandler(handler);
        if (this.disposed) {
            // A handler registered on a disposed transport can never
            // fire; accepting it silently strands the subscriber
            // (HB-989), exactly like subscribing on a disposed bus.
            throw new errors_js_1.TransportError('disposed', 'cannot subscribe on a disposed transport');
        }
        this.requireHandlerCapacity(this.errorHandlers, handler);
        this.errorHandlers.set(handler, (this.errorHandlers.get(handler) ?? 0) + 1);
        let released = false;
        return () => {
            if (released) {
                return;
            }
            released = true;
            const refs = this.errorHandlers.get(handler);
            if (refs === undefined || refs <= 1) {
                this.errorHandlers.delete(handler);
            }
            else {
                this.errorHandlers.set(handler, refs - 1);
            }
        };
    }
    /** HB-795 addendum 81: a registry at its cap refuses a new handler structured; a repeat registration of a handler already present is not new and stays legal. */
    requireHandlerCapacity(registry, handler) {
        if (!registry.has(handler) && registry.size >= MAX_WS_HANDLERS_PER_REGISTRY) {
            throw new errors_js_1.TransportError('handler-limit', 'WsTransport handler registry is at its cap');
        }
    }
    /** HB-975 add. 4: a non-function handler is a dead registration; refuse it structured instead of counting it. */
    requireHandler(handler) {
        // fix2320: a handler carrying a definitive failure field
        // is a handler stated failed, like a non-function.
        if (!isLiveFunction(handler) || hasDefinitiveFields(handler)) {
            throw new errors_js_1.TransportError('bad-handler', 'a transport handler must be a function');
        }
    }
    /** Number of currently registered external handlers (lifecycle assertions in tests). */
    get handlerCount() {
        return this.dataHandlers.size + this.closeHandlers.size + this.errorHandlers.size;
    }
    /** Delay the reconnect policy would use for the next attempt (diagnostics/tests). */
    nextReconnectDelay() {
        return (0, transport_js_1.backoffDelay)(this.reconnectTimer?.attempts ?? 0, this.options.reconnect || {});
    }
    /** Whether the partial-frame stall timer is currently armed (lifecycle assertions in tests). */
    get partialFrameTimeoutPending() {
        return this.partialFrameTimer !== undefined;
    }
    /**
     * Report whether the layer above currently holds an incomplete
     * inbound frame. Framing lives above this transport, so the stall
     * signal has to cross the boundary explicitly: while a partial
     * frame is pending, a stall timer runs that protocol pongs cannot
     * reset — a peer that sends part of a frame and then only answers
     * pings otherwise updates the activity stamp forever and the HB-527
     * watchdog never fires, leaving the session wedged open with no
     * completed frame (HB-527 add.1). Reporting `true` again while a
     * timer is already armed does not extend the deadline, so a
     * drip-feed of further partial chunks cannot evade it; reporting
     * `false` (the frame completed or was dropped) disarms it.
     *
     * HB-527 addendum 5: a caller that knows a frame just
     * completed while a partial tail remains may say so with
     * `frameCompleted` — the deadline re-anchors on the
     * completion, exactly as the reassembler's own deadline
     * does. The in-tree caller reports the boolean alone; the
     * transport's own frame-progress tracker supplies the
     * completion signal for it.
     */
    notePartialFramePending(pending, frameCompleted = false) {
        // HB-729 addendum 7: only the boolean true arms the stall
        // timer — a truthy non-boolean ('false' from an untyped
        // host) armed it exactly like a real partial frame.
        if (pending !== true) {
            this.clearPartialFrameTimer();
            // HB-527 addendum 5: no partial frame is pending —
            // the framing layer either sits at a frame
            // boundary (the tracker already agrees) or
            // dropped its buffer (the tracker must not judge
            // the next stream by the dropped one's shape).
            this.resetFrameTracker();
            return;
        }
        // HB-527 addendum 3: the stall timer is bound to the
        // socket generation that reported the partial frame. A
        // report with no live socket (idle, or stale after a
        // close) arms nothing, and the callback terminates only
        // the captured socket — a timer armed for generation N
        // used to kill the healthy generation N+1 connection.
        const socket = this.socket;
        if (this.disposed || !socket) {
            return;
        }
        if (this.partialFrameTimer !== undefined) {
            // HB-527 addendum 5: only a completion moves an
            // armed deadline; a bare re-report of "still
            // pending" does not, so drip-fed partial chunks
            // cannot evade it.
            if (frameCompleted === true) {
                this.armPartialFrameTimer(socket);
            }
            return;
        }
        this.armPartialFrameTimer(socket);
    }
    /**
     * Arm (or re-anchor) the partial-frame stall deadline
     * for one socket generation (HB-527 addenda 3/5). The
     * deadline is a monotonic stamp: re-anchoring moves
     * the stamp and leaves the armed timer standing, and
     * the timer re-arms itself for the remainder when it
     * fires early (HB-1004 addendum 326) — completions
     * cost no timer churn, and a wall-clock jump cannot
     * move the deadline.
     */
    armPartialFrameTimer(socket) {
        // HB-527 addendum 9: a broken tracker cannot
        // re-anchor a deadline — arming one would fire it
        // against a stream the tracker stopped judging.
        if (this.frameTrackerBroken) {
            return;
        }
        // HB-527 addendum 7: 0 disables the deadline
        // (see sanitizePartialFrameTimeoutMs) — no
        // timer arms and no deadline stands.
        const timeoutMs = sanitizePartialFrameTimeoutMs(this.options.partialFrameTimeoutMs);
        if (timeoutMs === 0) {
            return;
        }
        this.partialFrameDeadlineAt = performance.now() + timeoutMs;
        if (this.partialFrameTimer === undefined) {
            this.schedulePartialFrameTimer(socket, timeoutMs, timeoutMs);
        }
    }
    /** Wait until the stored deadline, re-checking it at each firing (HB-1004 addendum 326). */
    schedulePartialFrameTimer(socket, timeoutMs, delayMs) {
        this.partialFrameTimer = setTimeout(() => {
            this.partialFrameTimer = undefined;
            if (this.disposed || this.socket !== socket) {
                return;
            }
            const remainingMs = this.partialFrameDeadlineAt - performance.now();
            if (remainingMs > 0) {
                // A completion moved the deadline past this
                // firing: wait out the new remainder.
                this.schedulePartialFrameTimer(socket, timeoutMs, remainingMs);
                return;
            }
            this.firePartialFrameTimeout(socket, timeoutMs);
        }, delayMs);
        this.partialFrameTimer.unref?.();
    }
    /** The partial-frame stall verdict for one socket generation (HB-527). */
    firePartialFrameTimeout(socket, timeoutMs) {
        this.emitError(new errors_js_1.TransportError('partial-frame-timeout', `inbound frame was still incomplete after ${timeoutMs}ms on connection to ${this.diagnosticUrl}`));
        try {
            socket.terminate();
        }
        catch {
            // already gone; the close path handles the fallout
        }
    }
    resetFrameTracker() {
        this.frameHeaderBytes = [];
        this.frameBodyRemaining = 0;
        this.frameTrackerBroken = false;
        this.frameTrackerPending = undefined;
    }
    /** HB-527 addendum 9: a broken tracker can no longer re-anchor the partial-frame deadline — the deadline disarms with it instead of firing against a stream the tracker stopped judging (the reassembler remains the framing authority). */
    breakFrameTracker() {
        this.frameTrackerBroken = true;
        this.frameTrackerPending = undefined;
        this.clearPartialFrameTimer();
    }
    /**
     * HB-527 addendum 5: watch inbound bytes for frame
     * completions (3-byte big-endian length prefix + body).
     * A completion re-anchors an armed partial-frame
     * deadline; partial bytes earn nothing. A zero-length
     * header earns no completion credit either, mirroring
     * the reassembler's HB-1023 rule, and an oversize header
     * stops the tracker — the reassembler fails that stream
     * fatally on its own verdict.
     */
    trackInboundFrameProgress(bytes) {
        if (this.frameTrackerBroken) {
            return;
        }
        // HB-527 addendum 9: resume bytes a previous message
        // deferred at the header bound before judging the
        // new message's own bytes.
        let work = bytes;
        if (this.frameTrackerPending !== undefined) {
            work = Buffer.concat([this.frameTrackerPending, bytes]);
            this.frameTrackerPending = undefined;
        }
        const length = intrinsicByteLength(work);
        if (length < 0) {
            this.breakFrameTracker();
            return;
        }
        let offset = 0;
        // HB-527 addendum 8: the per-message work bound
        // (see FRAME_PROGRESS_MAX_HEADERS_PER_MESSAGE).
        let headersParsed = 0;
        while (offset < length) {
            if (this.frameBodyRemaining > 0) {
                const take = Math.min(this.frameBodyRemaining, length - offset);
                this.frameBodyRemaining -= take;
                offset += take;
                if (this.frameBodyRemaining === 0) {
                    this.noteFrameCompleted();
                }
                continue;
            }
            while (this.frameHeaderBytes.length < 3 && offset < length) {
                this.frameHeaderBytes.push(work[offset]);
                offset += 1;
            }
            if (this.frameHeaderBytes.length < 3) {
                break;
            }
            const size = (this.frameHeaderBytes[0] << 16) | (this.frameHeaderBytes[1] << 8) | this.frameHeaderBytes[2];
            this.frameHeaderBytes = [];
            headersParsed += 1;
            if (size > FRAME_PROGRESS_MAX_FRAME_BYTES) {
                this.breakFrameTracker();
                return;
            }
            if (size > 0) {
                this.frameBodyRemaining = size;
            }
            if (headersParsed > FRAME_PROGRESS_MAX_HEADERS_PER_MESSAGE) {
                // HB-527 addendum 9: the header bound and
                // the reassembler's completion bound count
                // different things — a legal message can
                // complete the full completion budget and
                // still carry one trailing partial header,
                // parsing one header past this bound.
                // Breaking the tracker permanently there
                // left the partial-frame deadline
                // un-anchorable and killed a healthy
                // stream. Defer the unjudged tail to the
                // next message instead; the deferral is
                // capped at one maximum inbound message,
                // past which the tracker breaks (and the
                // deadline disarms with it).
                const rest = work.subarray(offset);
                if (rest.length > MAX_INBOUND_MESSAGE_BYTES) {
                    this.breakFrameTracker();
                    return;
                }
                this.frameTrackerPending = Buffer.from(rest);
                return;
            }
        }
    }
    /** HB-527 addendum 5: one inbound frame completed — an armed stall deadline re-anchors on the completion. */
    noteFrameCompleted() {
        const socket = this.socket;
        if (this.disposed || !socket || this.partialFrameTimer === undefined) {
            return;
        }
        this.armPartialFrameTimer(socket);
    }
    startKeepAlive() {
        // Clamped to the 32-bit timer range (HB-542): an unclamped
        // keepAliveMs above MAX_TIMER_MS overflows Node's setInterval
        // to ~1ms and turns the keep-alive into a ping storm.
        const configured = this.options.keepAliveMs ?? 0;
        if (!Number.isFinite(configured) || configured <= 0 || !this.socket) {
            return;
        }
        // HB-542 add. 1: a fractional keepalive (0.5 ms) pinged at
        // ~1 ms while liveness compared against 1.5 ms and
        // terminated a healthy connection before its pong could
        // land; even a 1 ms floor ping-storms enough to delay pongs
        // past the 3x window. The interval floors at 50 ms, the
        // smallest cadence whose liveness window can distinguish a
        // dead peer from ordinary round-trip jitter.
        const interval = Math.min(Math.max(50, Math.round(configured)), MAX_TIMER_MS);
        this.keepAliveTimer = setInterval(() => {
            const socket = this.socket;
            if (!socket) {
                return;
            }
            // A peer that has produced nothing — no message, no pong —
            // for three whole ping cycles is dead, however healthy the
            // local socket object still looks. Terminate so the close
            // path reports an unexpected close and the owner runs its
            // reconnect policy, instead of pinging a corpse forever
            // (HB-527). A live peer answers every ping with a pong, so
            // its activity timestamp never ages past one interval.
            // HB-1023: the window floors at one second — the pong
            // handler and this timer share the event loop, so a
            // synchronous block (key minting proofs, a loaded host)
            // ages the activity timestamp by the block's own length
            // and a 150 ms window at the 50 ms cadence floor
            // terminated healthy connections whose pong was merely
            // queued behind local work. One second still separates
            // a dead peer from ordinary jitter at any cadence; at
            // the production cadence the 3x window dominates.
            if (performance.now() - this.lastActivityMonoAt > Math.max(3 * interval, 1000)) {
                try {
                    socket.terminate();
                }
                catch {
                    // already gone; the close path handles the fallout
                }
                return;
            }
            try {
                socket.ping();
            }
            catch {
                // the close path handles the fallout
            }
        }, interval);
    }
    stopKeepAlive() {
        if (this.keepAliveTimer !== undefined) {
            clearInterval(this.keepAliveTimer);
            this.keepAliveTimer = undefined;
        }
    }
    clearPartialFrameTimer() {
        if (this.partialFrameTimer !== undefined) {
            clearTimeout(this.partialFrameTimer);
            this.partialFrameTimer = undefined;
        }
        this.partialFrameDeadlineAt = 0;
    }
    clearConnectTimer() {
        if (this.connectTimer !== undefined) {
            clearTimeout(this.connectTimer);
            this.connectTimer = undefined;
        }
    }
    /** HB-930 addendum 2: arm the stability verdict for the socket that just opened — only a session still open when the window lapses earns the attempt reset. */
    armReconnectStableTimer(socket) {
        this.clearReconnectStableTimer();
        if (!this.reconnectTimer) {
            return;
        }
        this.reconnectStableTimer = setTimeout(() => {
            this.reconnectStableTimer = undefined;
            if (this.socket === socket && this._state === 'open' && !this.disposed) {
                this.reconnectTimer?.reset();
            }
        }, RECONNECT_STABLE_MS);
        this.reconnectStableTimer.unref?.();
    }
    clearReconnectStableTimer() {
        if (this.reconnectStableTimer !== undefined) {
            clearTimeout(this.reconnectStableTimer);
            this.reconnectStableTimer = undefined;
        }
    }
    emitError(error) {
        for (const handler of [...this.errorHandlers.keys()]) {
            if (this.disposed) {
                return;
            }
            // HB-1004 add. 53: each handler gets its own copy, so
            // one handler rewriting the error cannot rewrite what
            // later handlers (or the rejection) observe.
            this.invokeRegisteredHandler(this.errorHandlers, handler, copyTransportError(error), false);
        }
    }
    /**
     * HB-1004 addendum 378: liveness was judged only at
     * registration — a handler revoked afterwards threw on
     * every invocation, the throw was swallowed, and the
     * dead registration silently ate every message. The
     * verdict is re-judged at invocation: a dead handler is
     * deregistered, and (outside the error registry itself)
     * the loss surfaces on the error channel.
     */
    invokeRegisteredHandler(registry, handler, value, surfaceDead = true) {
        if (!isLiveFunction(handler)) {
            registry.delete(handler);
            if (surfaceDead && !this.disposed) {
                this.emitError(new errors_js_1.TransportError('bad-handler', 'a transport handler is no longer callable and was deregistered'));
            }
            return;
        }
        invokeHandler(handler, value);
    }
    /** Notify close subscribers, then engage the reconnect policy for an unexpected close (unless a replacement attempt already owns the connection — HB-994 addendum 1). */
    emitClose(info, engageReconnect = true) {
        // HB-1004 add. 5: decide unexpectedness BEFORE the handler
        // loop and hand each handler its own copy — the first handler
        // mutating the shared info object used to cancel the
        // reconnect (and rewrite what later handlers saw).
        const unexpected = info.unexpected;
        // HB-930 addendum 4: a close handler that reconnects
        // synchronously has already started the next attempt
        // — scheduling the timer on top of it charged that
        // attempt twice (the next delay priced one level
        // high, and the armed timer later fired connect()
        // at an open socket). The generation captured
        // before the loop decides: a handler-started attempt
        // owns the reconnect, the timer stays out.
        const generationBeforeHandlers = this.connectGeneration;
        for (const handler of [...this.closeHandlers.keys()]) {
            if (this.disposed) {
                return;
            }
            this.invokeRegisteredHandler(this.closeHandlers, handler, { ...info, unexpected });
        }
        if (engageReconnect && unexpected && this.reconnectTimer && !this.disposed && this.connectGeneration === generationBeforeHandlers) {
            this.reconnectTimer.schedule();
        }
    }
}
exports.WsTransport = WsTransport;
const toBytes = (data) => {
    // HB-1004 addendum 248: the shape probes run guarded —
    // an unprobeable inbound value is not byte data, so it
    // takes the no-bytes verdict instead of throwing raw
    // into the socket's message dispatch.
    if (isByteArray(data)) {
        return data;
    }
    if (isArrayValue(data)) {
        return Buffer.concat(data);
    }
    if (typeof data === 'string') {
        return new TextEncoder().encode(data);
    }
    if (isArrayBufferValue(data)) {
        return new Uint8Array(data);
    }
    return undefined;
};
//# sourceMappingURL=ws-transport.js.map