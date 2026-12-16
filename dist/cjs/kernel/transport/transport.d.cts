export type TransportState = 'idle' | 'connecting' | 'open' | 'closing' | 'closed';
export interface TransportCloseInfo {
    code?: number;
    reason?: string;
    /** True when the close was not initiated through close()/dispose(). */
    unexpected: boolean;
}
export interface Transport {
    readonly state: TransportState;
    /** Open the connection. Resolves once the transport can send. */
    connect(): Promise<void>;
    /** Send one message. Throws TransportError unless state is 'open'. */
    send(data: Uint8Array): void;
    /**
     * Send one message and settle with the write itself: resolves only
     * when the socket confirms the write, rejects with TransportError
     * 'send-failed' when the write fails and 'not-open' unless state is
     * 'open'. Callers that commit state on a successful send must use
     * this form — the plain send() cannot observe an async write
     * failure (HB-526).
     *
     * HB-982 addendum 131: the send buffer is capped — when the
     * peer stops reading and the queued bytes pass the cap, send
     * refuses with TransportError 'send-buffer-full' and the
     * transport failure-closes instead of buffering without
     * bound and leaving sendTracked promises unsettled forever.
     */
    sendTracked(data: Uint8Array): Promise<void>;
    /** Close the connection. Idempotent; resolves when fully closed. */
    close(): Promise<void>;
    /** Release every timer/listener this transport owns. Idempotent. */
    dispose(): void;
    onData(handler: (data: Uint8Array) => void): () => void;
    onClose(handler: (info: TransportCloseInfo) => void): () => void;
    onError(handler: (error: Error) => void): () => void;
}
/**
 * Deterministic reconnect backoff: delay = min(cap, base * factor^attempt).
 * No jitter — the schedule is a pure function of the attempt count so it
 * can be asserted exactly in tests and reasoned about in incident review.
 */
export interface BackoffOptions {
    baseMs?: number;
    factor?: number;
    maxMs?: number;
}
export declare const backoffDelay: (attempt: number, options?: BackoffOptions) => number;
/**
 * Owns the single reconnect timer for a transport. `stop()` clears the
 * pending timer and disarms the timer: after `stop()` the callback can
 * never fire and `schedule()` is a no-op until `reset()` re-arms it.
 * `reset()` also zeroes the attempt count and cancels a pending
 * timer, so the next schedule recomputes its delay (HB-930 add. 1).
 */
export declare class ReconnectTimer {
    private readonly callback;
    private timer;
    private pendingDelay;
    private attempt;
    private stopped;
    private readonly options;
    constructor(options: BackoffOptions, callback: () => void);
    get attempts(): number;
    get pending(): boolean;
    /** Schedule the next attempt; returns the delay used, or 0 when stopped. No-op if already pending. */
    schedule(): number;
    reset(): void;
    /**
     * Re-arm after `stop()` without touching the attempt count
     * (HB-930): a fresh connect attempt that starts after an
     * exhaustion stop — a manual connect once the pairing window
     * has shifted, or a transport connect after close() — must be
     * able to schedule retries again; the sticky stop otherwise
     * left the owner stranded in `recovering` with a 'reconnecting'
     * event announced and no timer ever firing.
     */
    rearm(): void;
    stop(): void;
}
//# sourceMappingURL=transport.d.ts.map