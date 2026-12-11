import type { ContentInput } from './message-proto.js';
/** Send port: sends one content to one chat (the caller wires MessagesService.send). */
export type SendQueuePort = (chatId: string, content: ContentInput) => Promise<unknown>;
export interface SendQueueOptions {
    /** Global minimum gap between send starts, in milliseconds. Sanitised to a finite value >= 0. Default 0. */
    minDelayMs?: number;
    /** Minimum gap between send starts to the same chat, in milliseconds. Sanitised likewise. Default 0. */
    perChatDelayMs?: number;
    /** Cap on send starts per rolling minute. Sanitised to an integer >= 1. Default: no cap. */
    maxPerMinute?: number;
    /**
     * Ceiling on entries waiting in the queue (the in-flight entry is
     * not counted). Sanitised to an integer in 1..100000. Default 500.
     * A send that arrives while the queue is full rejects with
     * 'runtime/send-queue-full' instead of enqueueing (HB-615): the
     * queue is the backpressure signal, so memory stays bounded no
     * matter how much faster the producer is than the port.
     */
    maxQueueSize?: number;
    /** Injectable clock; tests pass a scripted one. */
    now?: () => number;
    /** Injectable wait; tests pass a scripted one that advances their clock. */
    sleep?: (ms: number) => Promise<void>;
}
/** A paced, serial send queue over an injected send port. */
export declare class SendQueue {
    private readonly port;
    private readonly minDelayMs;
    private readonly perChatDelayMs;
    private readonly maxPerMinute;
    private readonly maxQueueSize;
    private readonly now;
    private readonly sleep;
    private readonly entries;
    private readonly lastChatStartAt;
    private readonly recentStarts;
    private lastGlobalStartAt;
    private running;
    private disposed;
    private idleWaiters;
    /** Resolved by dispose(); races an injected pacing sleep (HB-996). */
    private readonly disposedSignal;
    private resolveDisposed;
    /** The default pacing timer and its resolver, while a wait runs (HB-996). */
    private pacingTimer;
    private pacingResolve;
    constructor(port: SendQueuePort, options?: SendQueueOptions);
    /** Entries waiting to be sent (the in-flight entry is not counted). */
    get pending(): number;
    get isDisposed(): boolean;
    /**
     * Enqueue one message. The returned promise settles with the send
     * port's own result or failure for this entry.
     */
    send(chatId: string, content: ContentInput): Promise<unknown>;
    /** Resolve when nothing is waiting and no send is in flight. */
    idle(): Promise<void>;
    /**
     * Reject every waiting entry and stop the queue. An in-flight send
     * settles on its own; an entry still in its pacing wait is cut
     * short and rejected at once (HB-996) instead of hanging — with
     * `idle()` — until the pacing timer happens to expire.
     */
    dispose(): void;
    private pump;
    /**
     * The injected clock's value, sanitised at the point of use
     * (HB-676 addendum 3): a host clock returning NaN or Infinity
     * passes the constructor's typeof check, and the raw value used
     * to spin waitForSlot forever (waitMs NaN is never <= 0, and
     * sleep(NaN) resolves in ~1 ms) with the caller's promise never
     * settling. A non-finite reading falls back to the wall clock,
     * the pattern content.ts already uses for its injected clock.
     */
    private safeNow;
    /** Wait until the global gap, the per-chat gap and the per-minute cap all allow the next start. */
    private waitForSlot;
    /**
     * One pacing wait, interruptible by dispose() (HB-996). The
     * default wait is a queue-owned timer dispose() clears, so no
     * timer survives the queue; an injected sleep cannot be
     * cancelled from here, so it is raced against the dispose signal
     * (its own timer stays the injector's to own) and the entry
     * settles immediately either way.
     */
    private pacingSleep;
    private notifyIdle;
}
/** Recorded one-call surface: build a send queue over a send port. */
export declare const createSendQueue: (port: SendQueuePort, options?: SendQueueOptions) => SendQueue;
//# sourceMappingURL=send-queue.d.ts.map