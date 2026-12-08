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
exports.WsTransport = void 0;
const ws_1 = __importDefault(require("ws"));
const errors_js_1 = require("../errors.js");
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
const positiveMsOr = (value, fallback) => {
    // Clamped to the 32-bit timer range (HB-542): an unclamped
    // connectTimeoutMs above MAX_TIMER_MS overflows Node's setTimeout to
    // ~1ms and aborts the connect almost immediately instead of waiting.
    return value !== undefined && Number.isFinite(value) && value > 0 ? Math.min(value, MAX_TIMER_MS) : fallback;
};
/** Every error leaving this transport is a TransportError; raw socket errors never cross the boundary. */
const wrapSocketError = (error, code, context) => {
    return error instanceof errors_js_1.TransportError
        ? error
        : new errors_js_1.TransportError(code, `${context}: ${error.message}`);
};
class WsTransport {
    options;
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
    /** Last moment the peer proved liveness (any inbound message or a pong). */
    lastActivityAt = 0;
    constructor(options) {
        this.options = options;
        if (!options || typeof options !== 'object') {
            // A null/undefined options object from a JS host is a
            // configuration failure, not a TypeError (HB-772).
            throw new errors_js_1.TransportError('bad-options', 'WsTransport requires an options object with a url');
        }
        if (options.reconnect) {
            this.reconnectTimer = new transport_js_1.ReconnectTimer(options.reconnect, () => {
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
                const error = wrapSocketError(err, 'connect-failed', `connection to ${this.options.url} failed`);
                this.emitError(error);
                reject(error);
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
                this.clearConnectTimer();
                this._state = 'closed';
                this.emitError(error);
                reject(error);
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
                if (this.socket !== socket || settled) {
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
                        try {
                            handler(bytes);
                        }
                        catch {
                            // A throwing data handler must not crash the socket
                            // loop or starve the remaining handlers.
                        }
                    }
                }
            });
            socket.on('error', (err) => {
                if (!settled) {
                    fail(wrapSocketError(err, 'connect-failed', `connection to ${this.options.url} failed`));
                }
                else if (this.socket === socket) {
                    this.emitError(wrapSocketError(err, 'socket-error', `socket error on connection to ${this.options.url}`));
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
        this.socket.send(data, (err) => {
            if (err) {
                this.emitError(wrapSocketError(err, 'send-failed', `send on connection to ${this.options.url} failed`));
            }
        });
    }
    sendTracked(data) {
        if (this._state !== 'open' || !this.socket) {
            return Promise.reject(new errors_js_1.TransportError('not-open', `cannot send while transport is ${this._state}`));
        }
        const socket = this.socket;
        return new Promise((resolve, reject) => {
            try {
                socket.send(data, (err) => {
                    if (err) {
                        const error = wrapSocketError(err, 'send-failed', `send on connection to ${this.options.url} failed`);
                        this.emitError(error);
                        reject(error);
                        return;
                    }
                    resolve();
                });
            }
            catch (err) {
                const error = wrapSocketError(err, 'send-failed', `send on connection to ${this.options.url} failed`);
                this.emitError(error);
                reject(error);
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
            this._state = 'closed';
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
                // a newer connection (HB-571).
                if (this.socket === socket) {
                    this.socket = undefined;
                }
                try {
                    socket.terminate();
                }
                catch {
                    // already gone
                }
                resolve();
            }, 2000);
            forceTimer.unref?.();
        });
        if (this.socket === socket) {
            this.socket = undefined;
        }
        this._state = 'closed';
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
        this.dataHandlers.add(handler);
        return () => this.dataHandlers.delete(handler);
    }
    onClose(handler) {
        this.closeHandlers.add(handler);
        return () => this.closeHandlers.delete(handler);
    }
    onError(handler) {
        this.errorHandlers.add(handler);
        return () => this.errorHandlers.delete(handler);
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
        if (!pending) {
            this.clearPartialFrameTimer();
            return;
        }
        if (this.disposed || this.partialFrameTimer !== undefined) {
            return;
        }
        const timeoutMs = positiveMsOr(this.options.partialFrameTimeoutMs, 30_000);
        this.partialFrameTimer = setTimeout(() => {
            this.partialFrameTimer = undefined;
            if (this.disposed || !this.socket) {
                return;
            }
            this.emitError(new errors_js_1.TransportError('partial-frame-timeout', `inbound frame was still incomplete after ${timeoutMs}ms on connection to ${this.options.url}`));
            try {
                this.socket.terminate();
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
        const interval = Math.min(this.options.keepAliveMs ?? 0, MAX_TIMER_MS);
        if (!Number.isFinite(interval) || interval <= 0 || !this.socket) {
            return;
        }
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
            if (Date.now() - this.lastActivityAt > 3 * interval) {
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
            try {
                handler(error);
            }
            catch {
                // error handlers must not cascade
            }
        }
    }
    /** Notify close subscribers, then engage the reconnect policy for an unexpected close. */
    emitClose(info) {
        for (const handler of [...this.closeHandlers]) {
            try {
                handler(info);
            }
            catch {
                // close handlers must not cascade into the socket loop
            }
        }
        if (info.unexpected && this.reconnectTimer && !this.disposed) {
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