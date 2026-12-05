import type { DownloadRequest } from './media.js';
import type { StoredMessage } from './messages.js';
/** Download port: the caller wires MediaService.downloadMedia. */
export type ViewOnceDownloadPort = (request: DownloadRequest) => Promise<Uint8Array>;
export interface ViewOnceDownloadResult {
    type: 'image' | 'video';
    data: Uint8Array;
    caption?: string;
}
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
    constructor(download: ViewOnceDownloadPort, options?: ViewOnceDownloaderOptions);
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
    /** Remember a message unless a remembered copy already carries usable credentials this copy lacks. */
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
/**
 * True when a stored message's media slot carries credentials a
 * download can actually use: a full-length media key plus a url
 * or directPath locator (D-1709-A's recorded usability
 * predicate). HB-853: the key must be exactly 32 bytes — a
 * truncated/corrupt key (e.g. 16 bytes) is NOT usable: treating
 * it as usable let it evict the intact copy from the recent
 * store, pass the sufficiency gate, and suppress the credential
 * recovery, leaving the media permanently undownloadable.
 * HB-853 addendum 1: the locator half has the same shape — an
 * EMPTY-string url/directPath is a string, so it counted as
 * usable and did the same eviction/gate/recovery damage, while
 * the media inspector in this same tree already treats '' as
 * no location. A usable locator must be a non-empty string.
 * Malformed shapes are simply not usable — this is a predicate,
 * not a validator, so it never throws.
 */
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
    private readonly capacity;
    private readonly ttlMs;
    private readonly now;
    constructor(options?: RecentMessageStoreOptions);
    /**
     * The injected clock, hardened (HB-676 addendum 8): the
     * constructor can only typeof-check the clock — one that throws
     * when CALLED must surface as a structured error at the call
     * site, never as the raw host throw.
     */
    private clockNow;
    /** Remember a stored message, refreshing its recency. The message shape is validated at this boundary. */
    remember(message: StoredMessage): void;
    /** The remembered copy of a message, or undefined when absent or past its TTL. A hit refreshes recency. */
    get(chatId: string, id: string): StoredMessage | undefined;
    get size(): number;
    clear(): void;
    dispose(): void;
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
//# sourceMappingURL=view-once-download.d.ts.map