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
/** HB-982 addendum 48: upgrade-header budgets — 10.001 headers (one value 100.000 chars) were snapshotted and re-sent whole on every reconnect. */
const MAX_WS_HEADERS = 64;
const MAX_WS_HEADER_NAME_LENGTH = 256;
const MAX_WS_HEADER_VALUE_LENGTH = 8192;
const MAX_WS_HEADERS_TOTAL_LENGTH = 32_768;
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
    if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) {
        throw new errors_js_1.TransportError('bad-options', 'WsTransport headers must be a record of header name/value strings');
    }
    const snapshot = {};
    let count = 0;
    let total = 0;
    for (const name in headers) {
        if (!Object.prototype.hasOwnProperty.call(headers, name)) {
            continue;
        }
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
        snapshot[name] = value;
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
/** Every error leaving this transport is a TransportError; raw socket errors never cross the boundary. */
const wrapSocketError = (error, code, context) => {
    // HB-1004 addendum 111: a socket error whose message getter
    // throws used to escape raw from inside the error path itself.
    return error instanceof errors_js_1.TransportError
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
    if (error instanceof errors_js_1.TransportError) {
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
    reconnectTimer;
    dataHandlers = new Set();
    closeHandlers = new Set();
    errorHandlers = new Set();
    disposed = false;
    closeExpected = false;
    lastAttemptFailed = false;
    /** Whether the current socket's close has already been notified (HB-994: exactly once, force-close included). */
    closeNotified = false;
    /** Last moment the peer proved liveness (any inbound message or a pong). */
    lastActivityAt = 0;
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
        if (!options || typeof options !== 'object' || Array.isArray(options)) {
            // A null/undefined options object from a JS host is a
            // configuration failure, not a TypeError (HB-772).
            throw new errors_js_1.TransportError('bad-options', 'WsTransport requires an options object with a url');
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
        if (typeof url !== 'string' || url.trim().length === 0 || /[\s\u0000-\u001f\u007f]/.test(url) || (0, safe_render_js_1.hasLoneSurrogate)(url)) {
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
                if (err instanceof errors_js_1.TransportError) {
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
        // HB-729 addendum 7: a truthy non-object reconnect (the
        // string 'false' from an env/JSON config) used to arm the
        // reconnect timer through the bare truthiness check
        // below. Only an options object, false, or absence is a
        // reconnect setting.
        if (reconnectOption !== undefined &&
            reconnectOption !== false &&
            (typeof reconnectOption !== 'object' || reconnectOption === null || Array.isArray(reconnectOption))) {
            throw new errors_js_1.TransportError('bad-options', 'WsTransport reconnect must be a backoff options object or false');
        }
        let reconnect;
        if (reconnectOption && typeof reconnectOption === 'object') {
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
        this.diagnosticUrl = `${parsedUrl.protocol}//${parsedUrl.host}${parsedUrl.pathname}`;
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
            const fail = (error) => {
                if (settled) {
                    return;
                }
                settled = true;
                this.lastAttemptFailed = true;
                if (this.socket === socket) {
                    // Only the current socket may move shared state: a
                    // superseded attempt timing out must not stamp
                    // 'closed' over its live replacement (HB-1009).
                    this.clearConnectTimer();
                    this._state = 'closed';
                }
                this.emitError(error);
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
                this._state = 'open';
                this.lastActivityAt = Date.now();
                this.reconnectTimer?.reset();
                this.startKeepAlive();
                resolve();
            });
            socket.on('pong', () => {
                if (this.socket === socket) {
                    this.lastActivityAt = Date.now();
                }
            });
            socket.on('message', (data) => {
                if (this.socket !== socket) {
                    return;
                }
                this.lastActivityAt = Date.now();
                const bytes = toBytes(data);
                if (bytes) {
                    for (const handler of [...this.dataHandlers]) {
                        if (this.disposed) {
                            break;
                        }
                        // HB-1004 add. 53: each handler gets its own
                        // copy — the first handler mutating the shared
                        // bytes rewrote the frame for every later one
                        // (the close-info copy of add. 5, for data).
                        invokeHandler(handler, Buffer.from(bytes));
                    }
                }
            });
            socket.on('error', (err) => {
                if (!settled) {
                    fail(wrapSocketError(err, 'connect-failed', `connection to ${this.diagnosticUrl} failed`));
                }
                else if (this.socket === socket) {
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
                    // state, subscribers or keepalive (HB-571).
                    return;
                }
                this.stopKeepAlive();
                this.clearPartialFrameTimer();
                const wasOpen = this._state === 'open';
                const failedAttempt = this.lastAttemptFailed;
                this.lastAttemptFailed = false;
                this._state = 'closed';
                this.socket = undefined;
                this.closeNotified = true;
                const info = {
                    code,
                    reason: reason.toString('utf8'),
                    unexpected: !this.closeExpected && (wasOpen || failedAttempt)
                };
                this.emitClose(info);
            });
        });
    }
    send(data) {
        if (this._state !== 'open' || !this.socket) {
            throw new errors_js_1.TransportError('not-open', `cannot send while transport is ${this._state}`);
        }
        if (!(data instanceof Uint8Array)) {
            // A JS host sending a non-byte value must meet the same
            // structured boundary as every other failure here, not a
            // raw socket TypeError or a silently coerced frame
            // (HB-986).
            throw new errors_js_1.TransportError('bad-data', 'send requires a Uint8Array');
        }
        const socket = this.socket;
        try {
            socket.send(data, (err) => {
                if (err) {
                    this.emitError(wrapSocketError(err, 'send-failed', `send on connection to ${this.diagnosticUrl} failed`));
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
        if (!(data instanceof Uint8Array)) {
            return Promise.reject(new errors_js_1.TransportError('bad-data', 'sendTracked requires a Uint8Array'));
        }
        const socket = this.socket;
        return new Promise((resolve, reject) => {
            try {
                socket.send(data, (err) => {
                    if (err) {
                        const error = wrapSocketError(err, 'send-failed', `send on connection to ${this.diagnosticUrl} failed`);
                        this.emitError(error);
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
                this.emitError(error);
                reject(copyTransportError(error));
            }
        });
    }
    async close() {
        this.closeExpected = true;
        this.reconnectTimer?.stop();
        this.stopKeepAlive();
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
        this.dataHandlers.add(handler);
        return () => this.dataHandlers.delete(handler);
    }
    onClose(handler) {
        this.requireHandler(handler);
        if (this.disposed) {
            // A handler registered on a disposed transport can never
            // fire; accepting it silently strands the subscriber
            // (HB-989), exactly like subscribing on a disposed bus.
            throw new errors_js_1.TransportError('disposed', 'cannot subscribe on a disposed transport');
        }
        this.closeHandlers.add(handler);
        return () => this.closeHandlers.delete(handler);
    }
    onError(handler) {
        this.requireHandler(handler);
        if (this.disposed) {
            // A handler registered on a disposed transport can never
            // fire; accepting it silently strands the subscriber
            // (HB-989), exactly like subscribing on a disposed bus.
            throw new errors_js_1.TransportError('disposed', 'cannot subscribe on a disposed transport');
        }
        this.errorHandlers.add(handler);
        return () => this.errorHandlers.delete(handler);
    }
    /** HB-975 add. 4: a non-function handler is a dead registration; refuse it structured instead of counting it. */
    requireHandler(handler) {
        if (typeof handler !== 'function') {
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
     * pings otherwise updates lastActivityAt forever and the HB-527
     * watchdog never fires, leaving the session wedged open with no
     * completed frame (HB-527 add.1). Reporting `true` again while a
     * timer is already armed does not extend the deadline, so a
     * drip-feed of further partial chunks cannot evade it; reporting
     * `false` (the frame completed or was dropped) disarms it.
     */
    notePartialFramePending(pending) {
        // HB-729 addendum 7: only the boolean true arms the stall
        // timer — a truthy non-boolean ('false' from an untyped
        // host) armed it exactly like a real partial frame.
        if (pending !== true) {
            this.clearPartialFrameTimer();
            return;
        }
        // HB-527 addendum 3: the stall timer is bound to the
        // socket generation that reported the partial frame. A
        // report with no live socket (idle, or stale after a
        // close) arms nothing, and the callback terminates only
        // the captured socket — a timer armed for generation N
        // used to kill the healthy generation N+1 connection.
        const socket = this.socket;
        if (this.disposed || this.partialFrameTimer !== undefined || !socket) {
            return;
        }
        const timeoutMs = positiveMsOr(this.options.partialFrameTimeoutMs, 30_000);
        this.partialFrameTimer = setTimeout(() => {
            this.partialFrameTimer = undefined;
            if (this.disposed || this.socket !== socket) {
                return;
            }
            this.emitError(new errors_js_1.TransportError('partial-frame-timeout', `inbound frame was still incomplete after ${timeoutMs}ms on connection to ${this.diagnosticUrl}`));
            try {
                socket.terminate();
            }
            catch {
                // already gone; the close path handles the fallout
            }
        }, timeoutMs);
        this.partialFrameTimer.unref?.();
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
            if (Date.now() - this.lastActivityAt > Math.max(3 * interval, 1000)) {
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
    }
    clearConnectTimer() {
        if (this.connectTimer !== undefined) {
            clearTimeout(this.connectTimer);
            this.connectTimer = undefined;
        }
    }
    emitError(error) {
        for (const handler of [...this.errorHandlers]) {
            if (this.disposed) {
                return;
            }
            // HB-1004 add. 53: each handler gets its own copy, so
            // one handler rewriting the error cannot rewrite what
            // later handlers (or the rejection) observe.
            invokeHandler(handler, copyTransportError(error));
        }
    }
    /** Notify close subscribers, then engage the reconnect policy for an unexpected close. */
    emitClose(info) {
        // HB-1004 add. 5: decide unexpectedness BEFORE the handler
        // loop and hand each handler its own copy — the first handler
        // mutating the shared info object used to cancel the
        // reconnect (and rewrite what later handlers saw).
        const unexpected = info.unexpected;
        for (const handler of [...this.closeHandlers]) {
            if (this.disposed) {
                return;
            }
            invokeHandler(handler, { ...info, unexpected });
        }
        if (unexpected && this.reconnectTimer && !this.disposed) {
            this.reconnectTimer.schedule();
        }
    }
}
exports.WsTransport = WsTransport;
const toBytes = (data) => {
    if (data instanceof Uint8Array) {
        return data;
    }
    if (Array.isArray(data)) {
        return Buffer.concat(data);
    }
    if (typeof data === 'string') {
        return new TextEncoder().encode(data);
    }
    if (data instanceof ArrayBuffer) {
        return new Uint8Array(data);
    }
    return undefined;
};
//# sourceMappingURL=ws-transport.js.map