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
    /** Reject every waiting entry and stop the queue. An in-flight send settles on its own. */
    dispose(): void;
    private pump;
    /** Wait until the global gap, the per-chat gap and the per-minute cap all allow the next start. */
    private waitForSlot;
    private notifyIdle;
}
/** Recorded one-call surface: build a send queue over a send port. */
export declare const createSendQueue: (port: SendQueuePort, options?: SendQueueOptions) => SendQueue;
//# sourceMappingURL=send-queue.d.ts.map