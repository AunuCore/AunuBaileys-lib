import { type ContentInput, type MessageKeyInput, type StickerInput } from './message-proto.js';
/** Recorded cap: at most 30 distinct reactions on one message. */
export declare const MAX_PHOTO_REACTIONS = 30;
/** Recorded upload reuse window: 6 hours. */
export declare const PHOTO_REACTION_CACHE_TTL_MS: number;
/** Recorded tap freshness window: reactions older than 60 seconds are ignored. */
export declare const REACTION_TAP_MAX_AGE_MS = 60000;
/**
 * Whether the bytes are a webp image at all: a sound RIFF/WEBP
 * container whose canvas the shared container inspection can
 * determine. A pure format check — never throws.
 */
export declare const isWebp: (bytes: unknown) => boolean;
/**
 * Whether a webp is animated, detected from the file itself: the
 * VP8X extended header carries an animation flag (bit 0x02 of its
 * flags byte), and animated files carry an ANIM chunk. Non-webp
 * input is simply not an animated webp (false, never a throw).
 */
export declare const isAnimatedWebp: (bytes: unknown) => boolean;
/** Upload port: turns sticker bytes into a sendable sticker input (the caller wires the tree's media upload). */
export type StickerUploadPort = (bytes: Uint8Array) => Promise<StickerInput>;
/** Send port: sends one content to a chat (the caller wires MessagesService.send). */
export type ReactionSendPort = (chatId: string, content: ContentInput) => Promise<unknown>;
/** Converter port: turns a photo/GIF/video buffer into sticker webp bytes. Not recorded in this tree; injected by hosts that have one. */
export type StickerConvertPort = (bytes: Uint8Array) => Promise<Uint8Array>;
export interface PhotoReactionsOptions {
    upload: StickerUploadPort;
    send: ReactionSendPort;
    convertToSticker?: StickerConvertPort;
    /** Injectable wait between reactions; tests pass an instant one. */
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
    /** Bound on each host-port await (convert, upload, send) in ms; defaults to 120000 (HB-1043 addendum 11). */
    portTimeoutMs?: number;
}
export interface StickerReactionOptions {
    /** How many reactions to place in total (they cycle through the distinct stickers). Sanitised to 1..30. Default: the number of distinct stickers. */
    count?: number;
    /** Gap between reactions in milliseconds. Sanitised to 0..60000. Default 300 in the recorded example; this module defaults to 0 when absent — the caller picks the pace. */
    delayMs?: number;
}
/**
 * Sends sticker/photo reactions onto a message through injected
 * upload/send ports. Distinct stickers are uploaded once and the
 * upload is reused for the recorded 6 hours (per instance).
 */
export declare class PhotoReactions {
    private readonly uploadCache;
    /** In-flight prepares by sticker hash (HB-998), cleaned up as each settles. */
    private readonly prepareInFlight;
    private readonly options;
    private readonly portTimeoutMs;
    private disposed;
    /** HB-996 addendum 1: pacing sleeps in flight, owned by this instance — dispose() clears their timers and settles them at once. The dispose signal races an injected sleep the instance cannot cancel. */
    private readonly pendingSleeps;
    /** HB-1043 addendum 26: dispose waiters are registrations each await removes as it settles — the previous shared disposedSignal promise kept every await's .then reaction (and its reject closure) for the instance's whole life. */
    private readonly disposedWaiters;
    constructor(options: PhotoReactionsOptions);
    /** Number of distinct sticker uploads currently cached. */
    get cachedUploads(): number;
    /**
     * Place sticker reactions on the message named by `key`. Accepts
     * one buffer or an array of buffers (recorded surface). Returns
     * how many reactions were sent.
     */
    sendStickerReaction(key: MessageKeyInput, stickers: Uint8Array | Uint8Array[], opts?: StickerReactionOptions): Promise<number>;
    /** Clear the upload cache and refuse further sends. */
    dispose(): void;
    /**
     * HB-996 addendum 1: one pacing wait owned by this
     * instance. The default wait is an instance timer
     * dispose() clears; an injected sleep cannot be
     * cancelled from here, so it races the dispose signal
     * (its own timer stays the injector's to own) and the
     * caller settles immediately either way.
     */
    /**
     * HB-1043 addendum 11: one host-port await under a
     * time bound, racing the dispose signal — a port
     * that never settles used to hang the caller
     * forever, and a dispose landing mid-await settled
     * nothing. The timer is owned here and cleared as
     * the port settles; a late settlement is consumed
     * by the race handlers, never orphaned.
     */
    private awaitPortBounded;
    private sleepInterruptible;
    /**
     * HB-698 addendum 25: the disposed verdict is re-asserted
     * after every await in the send path, not only at entry —
     * a dispose landing mid-upload, mid-sleep or mid-send used
     * to let the remaining reactions go out anyway.
     */
    private assertNotDisposed;
    private prepare;
    private prepareOnce;
}
export interface ReactionTapEvent {
    key: MessageKeyInput;
    emoji: string;
    /** JID of the user who reacted. */
    reactor: string;
    /** True when the reaction was removed rather than placed. */
    removed?: boolean;
    /** Epoch milliseconds of the reaction; stale taps (> 60 s) are ignored. */
    timestampMs: number;
}
/** Event source port: the caller wires the tree's reaction events into this shape. */
export interface ReactionTapSource {
    onReaction(handler: (event: ReactionTapEvent) => void): () => void;
}
export interface ReactionTapOptions {
    /**
     * Admission predicate. Recorded default: only the linked
     * account's own emoji triggers — "own" is an identity fact of the
     * caller, so without a predicate the watcher fails closed and
     * admits nothing.
     */
    allow?: (event: ReactionTapEvent) => boolean;
    /** Cooldown per reactor+message in milliseconds; sanitised. Default 0 (no cooldown). */
    cooldownMs?: number;
    now?: () => number;
}
/**
 * Watches reaction taps and runs a handler for the admitted ones,
 * applying the recorded filters: removed reactions ignored, taps
 * older than 60 seconds ignored, taps inside the cooldown ignored.
 */
export declare class ReactionTapWatcher {
    /** Handler failures observed (isolated and counted). */
    handlerErrorCount: number;
    private readonly lastTapAt;
    private unsubscribe;
    private readonly allow;
    private readonly cooldownMs;
    private readonly now;
    private stopped;
    constructor(source: ReactionTapSource, handler: (event: ReactionTapEvent) => void | Promise<void>, options?: ReactionTapOptions);
    stop(): void;
    /**
     * The injected clock, hardened (HB-831 add. 1): a now that
     * THROWS when called escaped handle() raw into the event
     * source, a NaN reading failed the staleness check OPEN, and
     * an infinite reading silently dropped every fresh tap.
     * Degrade to the wall clock, the safeNow pattern.
     */
    private safeNow;
    private handle;
    private safeAllow;
}
//# sourceMappingURL=photo-reactions.d.ts.map