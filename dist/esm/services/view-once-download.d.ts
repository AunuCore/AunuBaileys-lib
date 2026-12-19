import { type DownloadRequest } from './media.js';
import type { StoredMessage } from './messages.js';
import type { ViewOnceVersion } from './message-proto.js';
/** Download port: the caller wires MediaService.downloadMedia. */
export type ViewOnceDownloadPort = (request: DownloadRequest) => Promise<Uint8Array>;
export interface ViewOnceDownloadResult {
    type: 'image' | 'video';
    data: Uint8Array;
    caption?: string;
}
/**
 * HB-1004 addendum 179: a message identity pinned at one read.
 * Lookup, remember, re-fetch, and recovery all key on the pin —
 * re-reading chatId/id at each boundary let a flipping getter
 * pass the eviction lookup under one identity and store under
 * another, evicting the good copy the guard exists to protect.
 */
type IdentityPin = {
    chatId: string;
    id: string;
};
export interface ViewOnceDownloaderOptions {
    /** Recent-message store used as the credential-recovery source (D-1709-A). A default store is owned when none is injected. */
    recentMessages?: RecentMessageStore;
    /**
     * Re-fetch port for the sufficiency gate (D-1715-A): when a
     * stored message is not sufficient, it is looked up again
     * through this port before the recent store is consulted.
     */
    getMessage?: (key: {
        chatId: string;
        id: string;
    }) => Promise<StoredMessage | undefined> | StoredMessage | undefined;
    /** Bound on each host-port await (getMessage, download) in ms; defaults to 120000 (HB-1043 addendum 11). */
    portTimeoutMs?: number;
}
/**
 * Downloads view-once media through an injected media port. One
 * instance, no module-level state.
 */
export declare class ViewOnceDownloader {
    private readonly download;
    /** The recent-message store this downloader recovers credentials from (D-1709-A); owned by the instance. */
    readonly recentMessages: RecentMessageStore;
    private readonly getMessage;
    private readonly portTimeoutMs;
    /** HB-631 addendum 7: the dispose latch — dispose() used to leave the downloader (and its credential store) fully live. */
    private disposed;
    /**
     * HB-631 addendum 18: the downloader generation,
     * mirrored with its store's — a download or resend
     * remember that began before a dispose -> start
     * cycle must not land credentials (or a result)
     * in the new lifecycle. The store pin refuses the
     * remember itself; this pin stops the downloader
     * paths that consult the store around it.
     */
    private generation;
    /** HB-1043 addendum 26: dispose waiters are registrations each await removes as it settles — the previous shared disposedSignal promise kept every await's .then reaction (and its reject closure) for the instance's whole life. */
    private readonly disposedWaiters;
    constructor(download: ViewOnceDownloadPort, options?: ViewOnceDownloaderOptions);
    /**
     * HB-631 addendum 7: dispose latches the downloader
     * and its credential store — a disposed downloader
     * refuses further downloads and resend remembers
     * instead of refilling the store dispose emptied.
     * In-flight port awaits settle at once with the
     * disposed verdict.
     */
    dispose(): void;
    /** Revive a disposed downloader (and its store) for explicit reuse. */
    start(): void;
    private assertNotDisposed;
    /**
     * HB-1043 addendum 11: one host-port await under a
     * time bound, racing the dispose signal — a port
     * that never settles used to hang the caller
     * forever. The timer is owned here and cleared as
     * the port settles; a late settlement is consumed
     * by the race handlers, never orphaned.
     */
    private awaitPortBounded;
    /**
     * Placeholder-resend recovery hook (D-1709-A addendum): a
     * message recovered from a placeholder resend is remembered
     * into the recent store, so a later download can recover its
     * credentials from there. A recovered message still wrapped in
     * a deviceSentMessage envelope is unwrapped first, at the
     * record level, exactly as the message parser unwraps it.
     * Returns how many messages were remembered.
     */
    onPlaceholderResend(recovered: StoredMessage | readonly StoredMessage[]): number;
    /**
     * Download view-once media recovered from raw message-proto
     * bytes (D-1709-A): the recovered message is remembered into
     * the recent store and then downloaded through the normal
     * path. Bytes that recover no view-once media fail with
     * 'runtime/view-once-no-media'.
     */
    downloadViewOnceFromRaw(rawBytes: unknown, base: RawMessageBase): Promise<ViewOnceDownloadResult>;
    /**
     * Download the media of a view-once message. Pass `quoted` (the
     * message the given message replies to, resolved by the caller
     * from its store) to download through a reply: when the given
     * message itself carries no view-once media, the quoted message
     * is tried instead.
     */
    downloadViewOnce(message: StoredMessage, quoted?: StoredMessage): Promise<ViewOnceDownloadResult>;
    /**
     * Remember a message unless a remembered copy already carries
     * usable credentials this copy lacks. Returns false only for a
     * null / non-record value (HB-632 addendum 3), which the caller
     * skips; every record-shaped value either remembers or fails
     * with the store's structured verdict.
     */
    private rememberIfUseful;
    /** The remembered copy of a message, when the store holds one. */
    private recentCopy;
    /**
     * Apply the sufficiency gate (D-1715-A) to one stored message:
     * sufficient messages pass through untouched; an insufficient
     * one is re-fetched through the getMessage port when wired,
     * and the re-fetched copy wins only when it is itself a valid
     * stored message.
     */
    private resolveSufficient;
    private downloadMedia;
}
export declare const hasUsableMediaCredentials: (message: unknown) => boolean;
/**
 * The sufficiency gate for a stored-message lookup (D-1715-A): a
 * cached message is NOT sufficient when it is a placeholder stub
 * (its content carries no payload at all) or when it carries a
 * media slot whose credentials cannot be used — such a message
 * must be re-fetched rather than hydrated as if it were whole.
 * Messages with real non-media content, and media messages with
 * usable credentials, are sufficient. Never throws.
 */
export declare const isSufficientStoredMessage: (message: unknown) => boolean;
export interface RecentMessageStoreOptions {
    /** Maximum remembered messages; oldest are evicted first. Defaults to 3000 (D-1709-A). */
    capacity?: number;
    /** How long a remembered message stays recoverable, in ms. Defaults to 24 hours (D-1709-A). */
    ttlMs?: number;
    now?: () => number;
    /**
     * HB-982 addendum 181: aggregate retained-byte budget.
     * The capacity bound alone retained 50 copies of 1M
     * chars — per-entry copies are bounded, the aggregate
     * was not. Defaults to 32 MiB; the newest entry is
     * always retained, so one entry past the budget (the
     * copy bound caps it at 16 MiB) still recovers.
     */
    maxBytes?: number;
}
/**
 * Recent-message LRU store (D-1709-A): the credential-recovery
 * source for view-once downloads. Bounded by capacity with
 * least-recently-used eviction and a per-entry TTL, both checked
 * lazily on access — the store owns no timers or listeners, and
 * `dispose()` empties it (invariant A). One instance, no
 * module-level state.
 */
export declare class RecentMessageStore {
    private readonly entries;
    /** HB-982 addendum 181: the running aggregate the byte budget judges. */
    private retainedBytesTotal;
    private readonly maxBytes;
    private readonly capacity;
    private readonly ttlMs;
    private readonly now;
    /** HB-631 addendum 7: the dispose latch — dispose() used to only clear, so the credential store refilled and served again. */
    private disposed;
    /**
     * HB-631 addendum 18: the store generation. The
     * latch refuses a remember STARTED after dispose,
     * but a remember whose clock (or message getter)
     * reentrantly disposed and restarted the store
     * landed its entry in the new lifecycle —
     * credentials dispose meant to destroy resurrected
     * after start(). remember pins the generation and
     * re-checks it after every reentrant read, before
     * the entry is installed.
     */
    private generation;
    constructor(options?: RecentMessageStoreOptions);
    /**
     * The injected clock, hardened (HB-676 addendum 8): the
     * constructor can only typeof-check the clock — one that throws
     * when CALLED must surface as a structured error at the call
     * site, never as the raw host throw.
     */
    private clockNow;
    /** Remember a stored message, refreshing its recency. The message shape is validated at this boundary. `pinnedEnvelope` (HB-1004 addendum 305) is the caller's one-read envelope verdict — a version, or null for pinned-unmarked; when supplied, the stored copy carries that mark instead of whatever a second read of the envelope answers. */
    remember(message: StoredMessage, pinnedIdentity?: IdentityPin, pinnedEnvelope?: ViewOnceVersion | null): void;
    /** The remembered copy of a message, or undefined when absent or past its TTL. A hit refreshes recency. */
    get(chatId: string, id: string): StoredMessage | undefined;
    get size(): number;
    clear(): void;
    /** HB-982 addendum 181: drop one entry and release its byte charge. */
    private dropEntry;
    /**
     * HB-631 addendum 7: dispose empties AND latches —
     * the store holds view-once credentials, so a host
     * disposing it to destroy them (logout, session
     * teardown) must not find it refilled by the next
     * remember. clear() stays the plain emptying.
     */
    dispose(): void;
    /** Revive a disposed store for explicit reuse. */
    start(): void;
    private prune;
    private static keyOf;
}
/** Identity fields a raw-bytes recovery needs from the caller, since the stanza bytes do not carry them in this layer. */
export interface RawMessageBase {
    id: string;
    chatId: string;
    from: string;
    fromMe: boolean;
    timestamp: number;
}
/**
 * Recover a view-once message from raw message-proto bytes
 * (D-1709-A): the bytes are decoded with this tree's own message
 * parser — which already unwraps the view-once and
 * deviceSentMessage envelopes — and a stored message is rebuilt
 * when the decoded content is view-once media. Bytes that do not
 * decode, or decode to something that is not view-once media,
 * recover nothing and yield undefined.
 */
export declare const extractViewOnceFromRawMessage: (rawBytes: unknown, base: RawMessageBase) => StoredMessage | undefined;
/** Recorded one-call surface: download a view-once message's media through a download port. */
export declare const downloadViewOnce: (download: ViewOnceDownloadPort, message: StoredMessage, quoted?: StoredMessage) => Promise<ViewOnceDownloadResult>;
export {};
//# sourceMappingURL=view-once-download.d.ts.map