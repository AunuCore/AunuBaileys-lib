import type { TypedBus } from '../bus/bus.js';
import type { MessagingHistoryChat, MessagingHistoryContact, MessagingHistoryLidPnMapping, MessagingHistoryMessage, ServiceEventMap } from './events-config.js';
import { type HistorySyncDocument } from './history-proto.js';
import type { DownloadRequest } from './media.js';
import type { HistorySyncNotificationInput } from './message-proto.js';
/** Sync types the pipeline processes (recorded list, in recorded order). */
export declare const PROCESSABLE_HISTORY_TYPES: readonly number[];
/** Default pause horizon for a RECENT sync: a chunk arriving later than this after the previous one reads as paused. */
export declare const HISTORY_SYNC_PAUSED_TIMEOUT_MS = 120000;
/** Default bound on one history media download (HB-1043 addendum 25): the media service's own timeout class. */
export declare const HISTORY_SYNC_DOWNLOAD_TIMEOUT_MS = 120000;
/** The downloader the pipeline needs: the media service's download entry point, structurally. */
export interface HistorySyncDownloader {
    downloadMedia(request: DownloadRequest): Promise<Uint8Array>;
}
/** The notification as routed by the messages service: the parsed notification plus the stanza's own-direction flag. */
export interface HistorySyncRouteInput {
    notification: HistorySyncNotificationInput;
    fromMe: boolean;
}
export interface HistorySyncServiceOptions {
    /** Service bus the history events are emitted on. */
    bus: TypedBus<ServiceEventMap>;
    /** Media downloader for the blob path; required unless every notification arrives inline. */
    downloader?: HistorySyncDownloader;
    /**
     * Predicate deciding whether a notification is processed, on top
     * of the built-in gates. Default: accept every sync type except
     * FULL. Receives the notification and the stanza's fromMe flag.
     */
    shouldSyncHistoryMessage?: (input: HistorySyncRouteInput) => boolean;
    /** Pause horizon for RECENT syncs in ms (injectable so tests can use a short one). Default: HISTORY_SYNC_PAUSED_TIMEOUT_MS. */
    pausedTimeoutMs?: number;
    /** Bound on one history media download in ms (HB-1043 addendum 25). Default: HISTORY_SYNC_DOWNLOAD_TIMEOUT_MS. */
    downloadTimeoutMs?: number;
}
/** The processed result of one history document — the 'messaging-history.set' payload fields before routing metadata is attached. */
export interface ProcessedHistory {
    chats: MessagingHistoryChat[];
    contacts: MessagingHistoryContact[];
    messages: MessagingHistoryMessage[];
    lidPnMappings: MessagingHistoryLidPnMapping[];
    pastParticipants: Uint8Array[];
    syncType?: number;
    progress?: number;
}
/**
 * Pure processing of one decoded HistorySync document into the
 * chats/contacts/messages/mappings surface. Exported so the mapping
 * and conversation semantics are testable without the download path.
 */
export declare const processHistoryDocument: (document: HistorySyncDocument) => ProcessedHistory;
export declare class HistorySyncService implements HistorySyncRouteTarget {
    readonly name = "history-sync-pipeline";
    /**
     * The bus emit snapshot bound once at construction
     * (HB-1004 addendum 268): the emit sites used to read a
     * fresh `emit` off the host bus per chunk, and a
     * throwing/rejecting emit escaped handleNotification
     * after the chunk was already consumed (the
     * processedAnyChunk latch stands before the emit), so
     * the retry read isLatest=false for a chunk the host
     * never saw. Every emit now goes through this snapshot
     * with throw/rejection isolation: a hostile bus loses
     * the event, never the chunk's verdict.
     */
    private readonly busEmit;
    private readonly downloader;
    private readonly shouldSyncHistoryMessage;
    private readonly pausedTimeoutMs;
    private readonly downloadTimeoutMs;
    /** HB-1043 addendum 25: in-flight download waits dispose() settles at once; each wait removes its own entry as it settles, so nothing accumulates on the instance (addendum 26). */
    private readonly disposedWaiters;
    /** True until the first chunk this instance processes (see the isLatest boundary note in the file header). */
    private processedAnyChunk;
    private bootstrapCompleted;
    private recentCompleted;
    private recentPausedReported;
    private recentTimer;
    private disposed;
    /**
     * HB-1086: notifications are processed one at a time,
     * in arrival order. handleNotification used to run
     * concurrently with itself: two calls for one
     * notification both passed the gates, downloaded the
     * same blob, and emitted 'messaging-history.set'
     * twice; two different chunks could emit out of order
     * (a progress-100 chunk finishing first locked the
     * episode complete, then the older chunk opened a new
     * one and reported a false paused). The chain
     * serializes processing; the in-flight map coalesces
     * a duplicate of a notification still being processed
     * onto the same verdict, with no second download or
     * emit. Entries leave the map as their processing
     * settles, so nothing accumulates.
     */
    private notificationChain;
    private readonly notificationsInFlight;
    private notificationDepth;
    constructor(options: HistorySyncServiceOptions);
    /** Emit one history event through the bound snapshot, isolated (HB-1004 addendum 268). */
    private emitHistory;
    start(): void;
    /** Clear the owned pause timer and latch the service shut: a disposed service processes and emits nothing. In-flight downloads settle at once (HB-1043 addendum 25) instead of parking their handleNotification callers past the dispose. */
    dispose(): void;
    /**
     * Route one parsed history-sync notification. Returns true when
     * the notification was processed and emitted, false when a gate
     * refused it. Download/decode failures propagate as structured
     * errors — the caller (the messages service) isolates them from
     * its receive pipeline.
     *
     * HB-1086: processing is serialized per instance and a
     * duplicate of an in-flight notification coalesces onto
     * the same verdict (see the chain fields) — the inner
     * pipeline below therefore never runs concurrently with
     * itself.
     */
    handleNotification(input: HistorySyncRouteInput): Promise<boolean>;
    /**
     * HB-1086: the identity a duplicate notification shares
     * with the original — sync type plus every
     * chunk-identifying field the notification carries. A
     * notification with no chunk-identifying field (or one
     * whose fields cannot be read) does not coalesce; it
     * still serializes. Reads are guarded: a throwing
     * accessor yields no key here and takes the inner
     * pipeline's structured verdict there.
     *
     * HB-1086 addendum 1: the key is a JSON tuple, not a
     * separator-joined string — a session id carrying
     * "|path:/p" collided with the session+path pair and
     * the second chunk inherited the first's verdict
     * unprocessed. The tuple also carries fromMe and
     * progress (a non-fromMe copy coalesced onto the
     * genuine run, a progress-100 copy onto progress-50),
     * and chunkOrder keys unclamped (the 1e6 clamp folded
     * distinct orders together).
     */
    private notificationCoalesceKey;
    private handleNotificationInner;
    /** Obtain the inflated HistorySync bytes for one notification: inline payload first, media download otherwise. Undefined only when dispose settled an in-flight download (HB-1043 addendum 25). */
    private fetchChunkBytes;
    /** The status tracker: exact recorded semantics, one verdict per sync episode. */
    private trackStatus;
    private clearRecentTimer;
}
/** The structural route target the messages service depends on (declared here so messages.ts needs no concrete service import). */
export interface HistorySyncRouteTarget {
    handleNotification(input: HistorySyncRouteInput): Promise<boolean>;
}
/**
 * Cap on one inflated history chunk (HB-990): the media download
 * cap bounds only the COMPRESSED blob, and deflate expands ~1000x,
 * so an uncapped inflate let a small, well-formed blob expand to
 * hundreds of gigabytes before the proto decoder ever refused it.
 * 256 MiB matches the download cap's class and sits far above a
 * legitimate history chunk (tens of megabytes).
 */
export declare const MAX_HISTORY_SYNC_INFLATED_BYTES: number;
//# sourceMappingURL=history-pipeline.d.ts.map