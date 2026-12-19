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
    /**
     * Ceiling on the aggregate snapshot bytes the queue
     * retains across waiting and in-flight entries
     * (HB-615 addendum 1). Sanitised to an integer in
     * 1..268435456. Default 33554432 (32 MiB). The entry
     * count alone bounded nothing meaningful: 500 entries
     * at the 16 MiB per-entry snapshot cap retained
     * gigabytes while pacing drained. A send whose
     * snapshot would pass the budget rejects with
     * 'runtime/send-queue-full', exactly like the count
     * ceiling.
     */
    maxQueueBytes?: number;
    /**
     * Map a chat id to the canonical identity its per-chat gap
     * keys on (HB-858 addendum 11): the host binds its identity
     * map here (for example LID form to phone-number form), so
     * alternating the two spellings of one peer shares one
     * per-chat gap instead of doubling the per-peer rate. The
     * mapped value is spelling-normalised (device-stripped,
     * leading-zero-normalised) before keying. A canonicalizer
     * that throws or answers a non-string/empty value degrades
     * to spelling-only keying for that send. Without this
     * option the per-chat gap keys on spelling alone, so the
     * LID and phone-number forms of one peer pace separately —
     * bind the option wherever both forms can reach the queue.
     */
    canonicalizeChatId?: (chatId: string) => string;
    /**
     * Bound on one send-port call, in milliseconds (HB-676
     * addendum 99): a port call that has not settled within
     * the bound rejects its entry with
     * 'runtime/send-queue-port-timeout' and the queue moves
     * on, instead of one hung port freezing every entry (and
     * idle()) behind it forever. Sanitised to an integer
     * >= 1. Without this option the port contract is
     * must-settle: an in-flight send settles on its own even
     * after dispose(), though dispose() still settles idle
     * waiters at once.
     *
     * A timeout verdict means MAY STILL DELIVER (HB-676
     * addendum 117): the bound cannot cancel the port call,
     * so the timed-out send may yet reach its recipient —
     * the rejection carries `mayStillDeliver: true`, and
     * retrying it blindly can duplicate the message. The
     * next entry for the same chat starts only after the
     * timed-out call settles, preserving per-chat serial
     * order; entries for other chats proceed meanwhile.
     */
    portTimeoutMs?: number;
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
    private readonly maxQueueBytes;
    /** Snapshot bytes retained by waiting and in-flight entries (HB-615 addendum 1); charged at enqueue, released exactly once per entry as it settles. */
    private retainedBytes;
    private readonly canonicalizeChatId;
    private readonly portTimeoutMs;
    private readonly now;
    private readonly sleep;
    private readonly entries;
    /**
     * Per-chat last send-start stamps, pruned as their gap
     * window expires (HB-858 addendum 17). Each stamp
     * carries its origin chatId (HB-858 addendum 21): the
     * canonicalizer's answer can change between sends (a
     * LID<->PN link learned later), and a stamp keyed only
     * by the old answer was invisible to the next send's
     * lookup. Stored keys are re-canonicalised at lookup
     * (rekeyPacingState).
     */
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
    /** The in-flight port call's timeout timer and its rejecter, while a bounded send runs (HB-676 addendum 99). */
    private portTimer;
    private portReject;
    /**
     * Port calls that outlived their timeout verdict, by
     * pacing key (HB-676 addendum 117): the timeout cannot
     * cancel the call, so the next entry for the same chat
     * waits for the zombie to settle instead of running
     * concurrently with it — per-chat serial order holds,
     * and the timeout verdict is documented as
     * may-still-deliver rather than a certain failure.
     * Each value settles (never rejects) when its zombie
     * does; entries for other chats proceed meanwhile.
     */
    private readonly zombies;
    /** HB-676 addendum 123: resolved when a new entry arrives while the pump waits on zombies, so an entry for an unblocked chat is not stranded behind another chat's hung port call. Recreated per wait. */
    private arrivalSignal;
    private resolveArrival;
    constructor(port: SendQueuePort, options?: SendQueueOptions);
    /** Entries waiting to be sent (the in-flight entry is not counted). */
    get pending(): number;
    get isDisposed(): boolean;
    /** Timed-out port calls still in flight (HB-676 addendum 123): observability for the zombie cap. */
    get zombieCount(): number;
    /** Snapshot bytes retained by waiting and in-flight entries (HB-615 addendum 1): observability for the aggregate byte budget. */
    get pendingBytes(): number;
    /** Release one entry's retained bytes exactly once (fix1298): the settle paths overlap (a timed-out entry's verdict settles while its port call still holds the snapshot), so the release rides the port call's own settle where one ran, and the reject paths where none did. */
    private releaseEntryBytes;
    /**
     * Enqueue one message. The returned promise settles with the send
     * port's own result or failure for this entry.
     */
    send(chatId: string, content: ContentInput): Promise<unknown>;
    /**
     * Resolve when nothing is waiting and no send is in flight.
     * A disposed queue is terminal — nothing more will start —
     * so idle resolves at once after dispose() even while an
     * unbounded in-flight port call is still settling on its
     * own (HB-676 addendum 99: idle used to hang behind a hung
     * port forever, dispose() included).
     */
    idle(): Promise<void>;
    /**
     * The per-chat pacing key for one send (HB-858 addenda 7
     * and 11): the host canonicalizer, when bound, maps the
     * chat id to its canonical identity first (LID and
     * phone-number forms of one peer land on one key); the
     * spelling normalisation then applies to whichever form
     * keying uses. A canonicalizer that throws or answers a
     * non-string/empty value degrades to spelling-only keying
     * — a broken identity shim must not break the queue.
     */
    private pacingKey;
    /**
     * Re-canonicalise the stored pacing state (HB-858
     * addendum 21): stamps and zombies are written under
     * the canonicalizer's answer at write time, and the
     * addendum 15 revalidation only catches a key that
     * flips during an entry's own wait. A link learned
     * BETWEEN sends left the earlier stamp/zombie under
     * the old key — the next send computed the new key,
     * its stamp lookup missed (the per-chat gap did not
     * apply) and its zombie lookup missed (two port calls
     * for one peer overlapped). Every stored record
     * carries its origin chatId, so lookups re-key the
     * records under the canonicalizer's current answer
     * first: stamps merge keeping the latest start, and
     * zombies landing on one key settle together.
     */
    private rekeyPacingState;
    /**
     * One send-port call (HB-676 addendum 99). With a port
     * timeout bound, the call races a queue-owned timer: the
     * timer is cleared the moment the port settles, fires a
     * structural timeout rejection when the bound passes, and
     * dispose() cuts it short (no timer outlives the queue).
     * The port result is adopted either way, so a then()
     * returning a rejected promise cannot orphan it — and a
     * port settling after its timeout settles into handlers
     * that are already attached, never an orphan.
     */
    private callPort;
    /**
     * Reject every waiting entry and stop the queue. An unbounded
     * in-flight send settles on its own; a bounded one is cut
     * short with the disposed verdict so its timer never
     * outlives the queue (HB-676 addendum 99). An entry still
     * in its pacing wait is cut short and rejected at once
     * (HB-996), and idle waiters settle immediately — none of
     * them hangs until a timer happens to expire.
     */
    dispose(): void;
    private pump;
    /**
     * The injected clock's value, sanitised at the point of use
     * (HB-676 addendum 3): a host clock returning NaN or Infinity
     * passes the constructor's typeof check, and the raw value used
     * to spin waitForSlot forever (waitMs NaN is never <= 0, and
     * sleep(NaN) resolves in ~1 ms) with the caller's promise never
     * settling. A non-finite reading falls back to the monotonic
     * clock (fix1338), the domain the pacing stamps live in.
     */
    private safeNow;
    /**
     * HB-858 addendum 17: drop the pacing stamps whose gap
     * window has fully elapsed — they impose no wait, so
     * retaining them only holds cap slots. With no per-chat
     * gap configured every stamp is already elapsed. A
     * stamp in the future (a skewed injected clock) is
     * live by the same arithmetic the wait applies, so it
     * is kept until its window passes.
     */
    private pruneChatStamps;
    /**
     * Wait until the global gap, the per-chat gap and the
     * per-minute cap all allow the next start. The per-chat
     * lookup reads the key the pump revalidates around the
     * wait (HB-858 addendum 15), so lookup and stamp share
     * one stable key.
     */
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