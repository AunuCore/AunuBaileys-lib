import { type BackoffOptions, type Transport, type TransportCloseInfo, type TransportState } from './transport.js';
export interface WsTransportOptions {
    url: string;
    headers?: Record<string, string>;
    /** Abort a connect attempt that has not opened within this budget. Default 30s. */
    connectTimeoutMs?: number;
    /** Send protocol-level pings at this interval; 0 disables. Default 0. */
    keepAliveMs?: number;
    /**
     * Budget for an incomplete inbound frame reported through
     * notePartialFramePending() to finish. Default 30s. Pongs do not
     * extend this budget.
     */
    partialFrameTimeoutMs?: number;
    /** When set, unexpected closes schedule a deterministic-backoff reconnect. */
    reconnect?: BackoffOptions | false;
}
type Handler<T> = (value: T) => void;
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
export declare const snapshotWsHeaders: (headers: unknown) => Record<string, string>;
export declare class WsTransport implements Transport {
    private socket;
    private _state;
    private connectTimer;
    private keepAliveTimer;
    private partialFrameTimer;
    /**
     * HB-1004 addendum 326: the partial-frame stall deadline
     * on the monotonic clock. Completions move this stamp;
     * the single armed timer checks it when it fires and
     * re-arms only for the remainder — a burst of small
     * frames used to churn one clearTimeout+setTimeout per
     * completed frame.
     */
    private partialFrameDeadlineAt;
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
    private frameHeaderBytes;
    private frameBodyRemaining;
    private frameTrackerBroken;
    /** HB-527 addendum 9: inbound bytes the per-message header bound deferred — resumed at the next message instead of breaking the tracker. Capped at one maximum inbound message; past the cap the tracker breaks and the partial-frame deadline disarms with it. */
    private frameTrackerPending;
    /** HB-930 addendum 4: connect attempts started — emitClose compares it across the handler loop so a handler's own reconnect is not charged a second, timer-scheduled attempt. */
    private connectGeneration;
    private readonly reconnectTimer;
    /** HB-930 addendum 2: the stability timer for the current socket — armed on open, it resets the reconnect attempt only once the session has outlived the instant-drop window; every close/dispose path clears it. */
    private reconnectStableTimer;
    private readonly dataHandlers;
    private readonly closeHandlers;
    private readonly errorHandlers;
    private disposed;
    private closeExpected;
    private lastAttemptFailed;
    /** Whether the current socket's close has already been notified (HB-994: exactly once, force-close included). */
    private closeNotified;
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
    private closeInFlight;
    private closeInFlightSocket;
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
    private readonly notifiedSockets;
    /**
     * Last moment the peer proved liveness (any inbound
     * message or a pong), on the monotonic clock: the
     * keepalive compares elapsed time, and a wall-clock
     * jump must not age the stamp into a false death
     * verdict (HB-1004 addendum 331).
     */
    private lastActivityMonoAt;
    private readonly options;
    /**
     * HB-1018 addendum 91: the URL as error messages may render
     * it — protocol, host, and path only. The configured URL
     * can carry credentials (userinfo, a signed-URL query
     * token), and error text reaches onError handlers and
     * third-party logs; the connection itself keeps using the
     * full URL.
     */
    private readonly diagnosticUrl;
    constructor(options: WsTransportOptions);
    get state(): TransportState;
    connect(): Promise<void>;
    /**
     * HB-982 addendum 131: refuse a send that would push the
     * socket's queued backlog past the cap. The refusal
     * terminates the socket into the failure-close path (the
     * HB-891 addendum 4 treatment): a peer that stopped
     * reading is a broken session, and queueing more only
     * grows memory while every tracked send hangs.
     */
    private assertSendBufferRoom;
    send(data: Uint8Array): void;
    sendTracked(data: Uint8Array): Promise<void>;
    close(): Promise<void>;
    private performClose;
    dispose(): void;
    onData(handler: Handler<Uint8Array>): () => void;
    onClose(handler: Handler<TransportCloseInfo>): () => void;
    onError(handler: Handler<Error>): () => void;
    /** HB-795 addendum 81: a registry at its cap refuses a new handler structured; a repeat registration of a handler already present is not new and stays legal. */
    private requireHandlerCapacity;
    /** HB-975 add. 4: a non-function handler is a dead registration; refuse it structured instead of counting it. */
    private requireHandler;
    /** Number of currently registered external handlers (lifecycle assertions in tests). */
    get handlerCount(): number;
    /** Delay the reconnect policy would use for the next attempt (diagnostics/tests). */
    nextReconnectDelay(): number;
    /** Whether the partial-frame stall timer is currently armed (lifecycle assertions in tests). */
    get partialFrameTimeoutPending(): boolean;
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
    notePartialFramePending(pending: boolean, frameCompleted?: boolean): void;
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
    private armPartialFrameTimer;
    /** Wait until the stored deadline, re-checking it at each firing (HB-1004 addendum 326). */
    private schedulePartialFrameTimer;
    /** The partial-frame stall verdict for one socket generation (HB-527). */
    private firePartialFrameTimeout;
    private resetFrameTracker;
    /** HB-527 addendum 9: a broken tracker can no longer re-anchor the partial-frame deadline — the deadline disarms with it instead of firing against a stream the tracker stopped judging (the reassembler remains the framing authority). */
    private breakFrameTracker;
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
    private trackInboundFrameProgress;
    /** HB-527 addendum 5: one inbound frame completed — an armed stall deadline re-anchors on the completion. */
    private noteFrameCompleted;
    private startKeepAlive;
    private stopKeepAlive;
    private clearPartialFrameTimer;
    private clearConnectTimer;
    /** HB-930 addendum 2: arm the stability verdict for the socket that just opened — only a session still open when the window lapses earns the attempt reset. */
    private armReconnectStableTimer;
    private clearReconnectStableTimer;
    private emitError;
    /**
     * HB-1004 addendum 378: liveness was judged only at
     * registration — a handler revoked afterwards threw on
     * every invocation, the throw was swallowed, and the
     * dead registration silently ate every message. The
     * verdict is re-judged at invocation: a dead handler is
     * deregistered, and (outside the error registry itself)
     * the loss surfaces on the error channel.
     */
    private invokeRegisteredHandler;
    /** Notify close subscribers, then engage the reconnect policy for an unexpected close (unless a replacement attempt already owns the connection — HB-994 addendum 1). */
    private emitClose;
}
export {};
//# sourceMappingURL=ws-transport.d.ts.map