import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export type MediaType = 'image' | 'video' | 'audio' | 'document' | 'sticker' | 'gif' | 'ptt' | 'product' | 'thumbnail-image' | 'thumbnail-video' | 'group-history' | 'md-msg-hist' | 'md-app-state' | 'sticker-pack' | 'thumbnail-sticker-pack';
/**
 * D-1703-B: newsletter (channel) upload paths, recorded apart from
 * the regular /mms/ paths. The four recorded media kinds have a
 * newsletter path; a newsletter upload also carries the recorded
 * `server_thumb_gen=1` query flag. The sticker entry is DERIVED
 * (D-1768-A): in the regular /mms/ table stickers upload through
 * the image path ('/mms/image') because a sticker's upload
 * descriptor is identical to an image's, so the newsletter sticker
 * path is the recorded newsletter image path — no new URL pattern
 * is introduced.
 */
export declare const NEWSLETTER_MEDIA_PATH: Partial<Record<MediaType, string>>;
/** The host a directPath-only locator is fetched from when no connection host is known; exported so the message parser derives the same url the downloader would fetch. */
export declare const DEFAULT_MEDIA_HOST = "mmg.whatsapp.net";
export declare const isAllowedMediaHost: (hostname: string) => boolean;
/** HB-982 addendum 42: longest media locator (directPath/url) accepted — a 1.000.000-char locator passed the shape guards and rode into fetches and protos whole. Exported so the descriptor guards and the encoder's caller-allowed branch bind to the same cap instead of a copy that can drift. */
export declare const MAX_MEDIA_LOCATOR_LENGTH = 8192;
export declare const isValidMediaDirectPath: (value: unknown) => value is string;
/**
 * HB-1035 addendum 50: a server-issued directPath carries its
 * auth query (`?ccb=11-4&oh=...&oe=...`) — the media host
 * refuses the bare path without it, and the donor concatenates
 * the locator verbatim onto the allowlisted host. The plain
 * predicate above rejects '?' outright (HB-1021 anti-smuggling
 * for host-supplied locators), which refused every genuine
 * external snapshot reference before any download. This variant
 * judges the pathname by the plain rule and the query by a
 * strict parameter shape: no fragment, no control/space, no
 * backslash, well-formed percent-escapes, and no encoded
 * separator/dot smuggling. The host stays allowlisted by the
 * caller, so the query can neither move the fetch nor reshape
 * the path.
 */
export declare const isValidMediaDirectPathWithQuery: (value: unknown) => value is string;
/**
 * HB-1035 addendum 52: the addendum-50 predicate still refused
 * the genuine server-issued snapshot directPath on the live
 * server (diag.16: same rejection, downloader never called).
 * Its query-value alphabet excluded the base64 alphabet's '='
 * padding and '/', and it had no full-URL form. The donor
 * accepts any locator starting with '/' and concatenates it
 * verbatim onto the allowlisted host; the fetch cannot leave
 * that host. This server-issued variant keeps every
 * anti-smuggling rejection that protects the fetch (control,
 * space, backslash, fragment, empty/dot segments, encoded
 * separator/dot in the pathname, malformed escapes, second
 * '?') and widens only the query-value alphabet to base64,
 * plus a full-URL form judged on the media-host allowlist and
 * normalized to pathname+search. Host-supplied locators keep
 * the plain HB-1021 predicate; this variant is for locators
 * the server issued.
 */
export declare const normalizeServerIssuedDirectPath: (value: unknown) => string | undefined;
export declare const isValidServerIssuedDirectPath: (value: unknown) => value is string;
/**
 * Whether a download url is shaped the way the downloader accepts
 * (HB-633 addendum 5 / HB-853 addendum 4): parseable, https, and on
 * an allowlisted media host — the resolveDownloadUrl url branch,
 * as a predicate. The placeholder host passes: the downloader
 * folds it to the default host (D-1698-A).
 */
export declare const isValidMediaDownloadUrl: (value: unknown) => value is string;
export interface MediaFetchResponse {
    ok: boolean;
    status: number;
    json(): Promise<unknown>;
    arrayBuffer(): Promise<ArrayBuffer>;
    /**
     * Streaming body when the fetch implementation provides one.
     * downloadMedia reads through it in bounded chunks so a hostile
     * response cannot grow the process without limit; fetches without
     * a body fall back to arrayBuffer() with a post-hoc length check.
     */
    body?: ReadableStream<Uint8Array> | null;
    /**
     * Response headers when the fetch implementation provides them.
     * The resumable download (D-1710-A) reads content-length /
     * content-range from here to detect a truncated body; fetches
     * without headers simply never report an expected length, and
     * truncation is then detected only from a failed body read.
     */
    headers?: {
        get(name: string): string | null;
    };
    /**
     * The URL the response ultimately came from, when the fetch
     * implementation reports one. A fetch that follows redirects
     * internally lands wherever the first server sent it; the
     * reported final URL is the only evidence of that landing, and
     * it is checked against the media host allowlist (HB-878).
     */
    url?: string;
}
export type MediaFetch = (url: string, init: {
    method: string;
    headers?: Record<string, string>;
    body?: Uint8Array;
    signal?: AbortSignal;
}) => Promise<MediaFetchResponse>;
export interface MediaServiceOptions {
    fetch?: MediaFetch;
    now?: () => number;
    /** Max downloaded media bytes; defaults to 256 MiB. The server-advertised per-host limit applies when smaller. */
    maxDownloadBytes?: number;
    /** Max uploaded media bytes; defaults to 256 MiB. The server-advertised per-host limit applies when smaller. */
    maxUploadBytes?: number;
    /** Bound on each media HTTP fetch in ms; defaults to 120000. A fetch that exceeds it fails with 'service/media-timeout'. */
    timeoutMs?: number;
    /** Extra upload hosts tried before the server-provided ones. Invalid entries are ignored. */
    customUploadHosts?: string[];
}
export interface MediaConnInfo {
    hosts: {
        hostname: string;
        maxContentLengthBytes?: number;
    }[];
    auth: string;
    ttlSeconds: number;
    fetchedAt: number;
}
export interface UploadResult {
    directPath: string;
    url: string;
    mediaKey: Uint8Array;
    fileSha256: Uint8Array;
    fileEncSha256: Uint8Array;
}
export interface DownloadRequest {
    url?: string;
    directPath?: string;
    /**
     * Required for encrypted media. Optional only for a plaintext
     * download (HB-724): when fileSha256 and fileEncSha256 are both
     * present and equal, the stored blob IS the plaintext, so no
     * media key is needed — or used — to fetch it.
     */
    mediaKey?: Uint8Array;
    mediaType: MediaType;
    mediaHost?: string;
    /**
     * Caller-allowed media hosts beyond the recorded
     * allowlist (HB-878 addendum 26): the download twin of
     * the encoder's allowedMediaHosts facet. A url on one
     * of these hosts is fetched, and a mediaHost naming
     * one is honoured instead of folded to the default
     * host. The service's configured customUploadHosts
     * count as caller-allowed here too — media this
     * service uploaded to a custom host downloads back
     * from it. Hostnames only; at most 64.
     */
    allowedMediaHosts?: readonly string[];
    /** SHA-256 of the plaintext, as parsed from the message carrying this media. */
    fileSha256?: Uint8Array;
    /** SHA-256 of the stored (encrypted) blob, as parsed from the message carrying this media. */
    fileEncSha256?: Uint8Array;
}
/**
 * The SHA-256 of the encrypted blob a media key and type
 * deterministically produce from these plaintext bytes
 * (HB-957 addendum 4): the descriptor guards on the
 * sticker surfaces verify a port's fileEncSha256 against
 * it, so a descriptor naming another blob's encrypted
 * hash is refused before its proto (or cache entry) is
 * minted instead of failing every recipient's download.
 */
export declare const computeMediaEncSha256: (mediaKey: Uint8Array, mediaType: MediaType, plaintext: Uint8Array) => Uint8Array;
export declare class MediaService implements DomainService {
    private readonly port;
    private readonly bus?;
    readonly name = "media";
    private readonly iq;
    private readonly fetchFn;
    private readonly now;
    private readonly maxDownloadBytes;
    private readonly maxUploadBytes;
    private readonly timeoutMs;
    private readonly customUploadHosts;
    private cachedConn;
    /** HB-698 addendum 34: the dispose latch and its generation — dispose used to only clear the cache, so a post-dispose call ran in full and re-filled it. The generation tells a stale in-flight operation (started before a dispose+restart) from a live one. */
    private disposed;
    private generation;
    /**
     * HB-698 addendum 46: the generation's transfer
     * abort. dispose() used to leave in-flight media
     * transfers running — the body was read to its end
     * from a disposed service. Every fetch links its
     * timeout controller to this signal, so dispose
     * aborts the exchange (and its body read) at once;
     * a revive start replaces it.
     */
    private transferAbort;
    /** HB-1080: the in-flight media_conn refresh concurrent callers share, and the sequence guard on cache writes — an older refresh finishing late used to overwrite a fresher cache with stale auth/hosts. */
    private refreshInFlight;
    private refreshSequence;
    private refreshWrittenSequence;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap> | undefined, options?: MediaServiceOptions);
    start(): void;
    dispose(): void;
    /** The verdict an aborted transfer surfaces: the disposed reason dispose() stamped, else the timeout verdict. */
    private abortVerdict;
    /** HB-698 addendum 34: refuse work from a disposed (or stale-generation) service with the structured disposed verdict, at entry and after every await that could have spanned a dispose. */
    private assertNotDisposed;
    /**
     * One fetch bounded by the configured timeout. The timeout covers
     * the whole exchange, not just time-to-headers: the timer stays
     * armed until the caller finishes reading the body and calls
     * `finish()` — a host that sends headers and then stalls the body
     * still trips the timeout (HB-530 addendum). An abort-driven
     * rejection is translated into the stable
     * 'service/media-timeout' code so callers never have to recognise
     * a platform AbortError. Any other failure passes through
     * unchanged, with the timer cleared.
     */
    private fetchWithTimeout;
    /**
     * Whether a hostname may receive a media fetch: the recorded
     * media allowlist, or one of the hosts the media connection
     * itself advertised (the failover path fetches those without a
     * separate allowlist pass, so a redirect between two advertised
     * hosts is the same trust the initial fetch already had).
     */
    private isMediaRedirectHost;
    /**
     * The next request a redirect response asks for, or undefined
     * when the response is not a followable redirect (HB-878 +
     * addendum 1). A redirect is followed only when its target is
     * https on a host that passes the same check as the initial
     * fetch; a target outside it is a structured refusal, never a
     * silent landing. 307/308 replay the request verbatim; a
     * 301/302/303 would rewrite a non-GET request into a GET —
     * for an upload that rewrite is exactly the false success of
     * HB-878 addendum 1 (the follow-up GET returns a success body
     * for bytes that were never stored), so it is refused too.
     */
    private redirectTarget;
    /**
     * HB-878: a fetch implementation that follows redirects
     * internally never surfaces the hops, but it reports where it
     * landed — a final URL on a different, unchecked host means
     * the bytes came from somewhere the allowlist never approved,
     * and the response is refused like a bad hop.
     */
    private assertFinalUrlAllowed;
    /**
     * Await one body-phase operation under the same timeout that
     * bounded the fetch: when the abort fires first, the wait rejects
     * with 'service/media-timeout' even if the underlying promise
     * (a stalled stream read, a never-settling json()) never settles
     * on its own. The underlying operation is left to settle or hang
     * on its own; its late rejection is swallowed by the race, never
     * an orphaned rejection.
     */
    private bodyWithTimeout;
    /**
     * Upload hosts in attempt order: caller-supplied hosts first, then
     * the server-advertised ones, deduplicated. Every candidate must
     * survive the plain-hostname parse (SCAN-X2): the upload URL
     * carries the connection auth, so a hostname with URL
     * metacharacters would leak it to an unintended host.
     */
    private uploadHostnames;
    /**
     * The injected clock, hardened (HB-676 addendum 8): the
     * constructor can only typeof-check the clock — one that throws
     * when CALLED must surface as a structured error at the call
     * site, never as the raw host throw.
     */
    private clockNow;
    refreshMediaConn(force?: boolean): Promise<MediaConnInfo>;
    private performRefresh;
    /**
     * The size limit one upload host advertised for itself, when it
     * advertised a usable one. Caller-supplied hosts carry no
     * advertised limit and are never size-skipped.
     */
    private uploadLimitFor;
    uploadMedia(bytes: Uint8Array, options: {
        mediaType: MediaType;
        mediaKey?: Uint8Array;
        newsletter?: boolean;
    }): Promise<UploadResult>;
    downloadMedia(callerRequest: DownloadRequest): Promise<Uint8Array>;
    /**
     * One download against one resolved url (the single-attempt
     * branches of downloadMedia), with the HB-876 addendum 3
     * stale-limit rescue: these branches never consult the media
     * connection, so an oversize verdict charged against an
     * advertised limit comes from whatever snapshot the cache
     * happens to hold — a limit up to a day old. When the verdict
     * was charged against an advertised limit (the verdict limit
     * fetchDownloadBytes records is below the caller's own cap),
     * force-refresh the connection ONCE and retry the same url
     * under the fresh limit before giving up — the same
     * refresh-after-verdict discipline the failover path and the
     * upload loop (HB-683 addendum 2) already apply. A verdict at
     * the caller's cap is terminal: no refresh may exceed it. A
     * failed refresh keeps the original verdict.
     */
    private fetchDownloadSingleAttempt;
    /** One download against one resolved url, resuming a truncated body from the last received byte (D-1710-A). */
    private fetchDownload;
    /**
     * Fetch a download body, resuming when it arrives incomplete
     * (D-1710-A). A body is incomplete when its stream fails
     * mid-read or when it ends short of the length its headers
     * advertised; the next fetch then carries
     * `Range: bytes=<received>-` and a 206 reply is appended, while
     * a 200 reply means the host ignored the range and the body
     * restarts from that reply. At most
     * MAX_DOWNLOAD_RESUME_ATTEMPTS fetches are made. Everything
     * else keeps the established discipline: HTTP failures and raw
     * fetch rejections are single-attempt 'service/download-failed'
     * (HB-710, so host failover still sees them), and structured
     * body errors (byte cap, timeout) propagate with their own
     * codes — the cap is enforced across the whole resumed body,
     * not per segment.
     */
    private fetchDownloadBytes;
    /**
     * Download a directPath with the same failover discipline as the
     * upload loop (HB-552): the media connection is consulted (and
     * refreshed when stale) instead of trusting whatever host a
     * possibly-stale cache holds, a failed host force-refreshes the
     * connection, and the next untried host is attempted under the
     * shared attempt budget. Only fetch-level failures fail over — a
     * blob that arrived but is oversize, fails its MAC, or fails to
     * decrypt is a property of the blob, not of the host, so those
     * errors propagate immediately.
     */
    private downloadWithFailover;
    /**
     * Resolve the fetch URL for a download request. Both inputs are
     * peer-controlled, so neither is trusted verbatim: the url path
     * must be https on an allowlisted host, and a caller-supplied
     * mediaHost is parsed as a bare hostname first (metacharacters are
     * a structured rejection); a plain host that fails the allowlist
     * falls back to the default host instead of being fetched. The
     * cached connection host comes from the server too, so it goes
     * through the same plain-hostname parse and falls back to the
     * default host when it carries metacharacters (SCAN-X2).
     */
    private resolveDownloadUrl;
    /**
     * The download cap for one fetch: the configured bound,
     * tightened by the limit the host actually being fetched
     * advertised for itself (HB-876 — the per-host discipline the
     * upload side has had since HB-546). The first advertised
     * host's limit used to govern every fetch, so a small first
     * host failed downloads a later, roomier host would have
     * served; a host that advertised no limit is bounded by the
     * configured cap alone.
     */
    private downloadLimitBytes;
    /**
     * Read a response body without letting it grow past the cap. A
     * streaming body is consumed chunk by chunk and aborted the moment
     * the cap is crossed; without a stream the whole buffer is checked
     * after the fact (the fallback only serves fetch implementations
     * that cannot stream). Defaults serve downloads; callers with a
     * smaller body (the upload response, HB-638) pass their own limit
     * and label.
     */
    private readBoundedBody;
}
//# sourceMappingURL=media.d.ts.map