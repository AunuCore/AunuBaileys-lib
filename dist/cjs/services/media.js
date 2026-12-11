"use strict";
// Media domain service.
//
// Upload/download follow the recorded media facts: keys are derived
// from a 32-byte media key with HKDF (112 bytes expanded; the info
// string is `WhatsApp <Type> Keys`), encryption is AES-256-CBC under
// the derived cipher key and IV, and the stored blob is
// ciphertext || HMAC-SHA256(macKey, iv || ciphertext)[0..10].
// Downloads verify the MAC before decrypting — a mismatch is a
// structured error, never partially-decrypted output.
//
// The HTTP fetch is injectable (options.fetch) so the whole round trip
// is testable offline; the media connection (hosts + auth + ttl) comes
// from the 'w:m' iq and is cached only until its ttl lapses.
Object.defineProperty(exports, "__esModule", { value: true });
exports.MediaService = exports.isValidMediaDownloadUrl = exports.isValidMediaDirectPath = exports.isAllowedMediaHost = exports.NEWSLETTER_MEDIA_PATH = void 0;
const node_crypto_1 = require("node:crypto");
const errors_js_1 = require("../kernel/errors.js");
const iq_js_1 = require("./iq.js");
/** HKDF info fragments per media type (wire facts). */
const HKDF_INFO = {
    image: 'Image',
    video: 'Video',
    audio: 'Audio',
    document: 'Document',
    sticker: 'Image',
    gif: 'Video',
    ptt: 'Audio',
    product: 'Image',
    'thumbnail-image': 'Image Thumbnail',
    'thumbnail-video': 'Video Thumbnail',
    // F2: the group-history bundle download derives with the full
    // info string `WhatsApp Group History Keys` (the derive step
    // wraps the fragment in `WhatsApp … Keys` like every other type).
    'group-history': 'Group History',
    // The history-sync blob download derives with the full info
    // string `WhatsApp History Keys`, like every other type.
    'md-msg-hist': 'History'
};
/** Upload path per media type (wire facts). */
const MEDIA_PATH = {
    // The history-sync blob is served from the app-state media path.
    'md-msg-hist': '/mms/md-app-state',
    image: '/mms/image',
    video: '/mms/video',
    audio: '/mms/audio',
    document: '/mms/document',
    sticker: '/mms/image',
    gif: '/mms/video',
    ptt: '/mms/audio'
};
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
// HB-988 addendum 3: frozen — this table is interpolated into an
// upload URL that carries the connection auth, so a same-process
// mutation of the exported object must not be able to re-point
// uploads (auth included) at a foreign host.
exports.NEWSLETTER_MEDIA_PATH = Object.freeze({
    image: '/newsletter/newsletter-image',
    video: '/newsletter/newsletter-video',
    document: '/newsletter/newsletter-document',
    audio: '/newsletter/newsletter-audio',
    ptt: '/newsletter/newsletter-audio',
    sticker: '/newsletter/newsletter-image',
    // HB-965: the gif entry is DERIVED the same way as the
    // sticker entry above (D-1768-A): in the regular /mms/ table
    // a gif uploads through the video path ('/mms/video')
    // because a gif is an animated video, so the newsletter gif
    // path is the recorded newsletter video path — no new URL
    // pattern is introduced.
    gif: '/newsletter/newsletter-video'
});
const DEFAULT_MEDIA_HOST = 'mmg.whatsapp.net';
/**
 * Placeholder host some messages carry in their download url
 * (D-1698-A): it does not resolve, but the path it carries is a
 * valid direct path, so the download must be re-pointed at the
 * default media host instead of being fetched from it verbatim.
 */
const PLACEHOLDER_MEDIA_HOST = 'a.whatsapp.net';
const MAC_LENGTH = 10;
/** Default download cap: generous for legitimate media, but a fixed bound against hostile blobs. */
const DEFAULT_MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
/**
 * Hosts a media download may be fetched from. Media is served from
 * the operator's own hosts only; anything else is either rejected
 * (a caller-supplied url) or folded back to the default host (a
 * caller-supplied mediaHost paired with a directPath). The suffix
 * match is exact — 'evilwhatsapp.net' does not end in
 * '.whatsapp.net' — and the bare domains are included for completeness.
 */
const ALLOWED_MEDIA_HOST_SUFFIXES = ['.whatsapp.net', '.fbcdn.net'];
const isAllowedMediaHost = (hostname) => {
    const host = hostname.toLowerCase();
    return (host === 'whatsapp.net' ||
        host === 'fbcdn.net' ||
        ALLOWED_MEDIA_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix)));
};
exports.isAllowedMediaHost = isAllowedMediaHost;
/**
 * Whether a directPath is shaped the way the downloader accepts
 * (HB-633 addendum 5 / HB-853 addendum 4): an absolute path with no
 * parent segment. Shared so the readiness classifier and the
 * view-once credential predicate judge a locator by exactly the
 * rule resolveDownloadUrl enforces, instead of a looser copy that
 * reports 'ready' / 'usable' for a locator the download then
 * refuses before any fetch.
 */
// HB-1018 addendum 25: C0/DEL controls are not whitespace, so a
// /\s/ guard alone let them ride verbatim into fetches and protos.
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f]/;
const isValidMediaDirectPath = (value) => 
// HB-1021: a whitespace-only remainder ('/   ') is not a locator —
// it fetched verbatim and embedded into outgoing protos.
typeof value === 'string' && value.startsWith('/') && !CONTROL_OR_SPACE.test(value) && !value.split('/').includes('..');
exports.isValidMediaDirectPath = isValidMediaDirectPath;
/**
 * Whether a download url is shaped the way the downloader accepts
 * (HB-633 addendum 5 / HB-853 addendum 4): parseable, https, and on
 * an allowlisted media host — the resolveDownloadUrl url branch,
 * as a predicate. The placeholder host passes: the downloader
 * folds it to the default host (D-1698-A).
 */
const isValidMediaDownloadUrl = (value) => {
    // HB-1018 addendum 15: whitespace anywhere is refused —
    // new URL silently trims padding, so a padded locator used
    // to pass here and ride verbatim into protos.
    if (typeof value !== 'string' || value.length === 0 || CONTROL_OR_SPACE.test(value)) {
        return false;
    }
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'https:' && (0, exports.isAllowedMediaHost)(parsed.hostname);
    }
    catch {
        return false;
    }
};
exports.isValidMediaDownloadUrl = isValidMediaDownloadUrl;
/**
 * Parse a caller-supplied mediaHost into the hostname a fetch would
 * actually reach. The raw value must be exactly one hostname: any URL
 * metacharacter in it ('#', '?', '/', '\\', '@', a port, whitespace)
 * makes the parsed hostname diverge from the input or leaves extra
 * URL structure behind, and such a value is rejected instead of being
 * suffix-checked as a string and then interpolated verbatim — the
 * string 'evil.example.test#@mmg.whatsapp.net' ends in an allowlisted
 * suffix, but a fetch would reach 'evil.example.test' (HB-522
 * addendum). Callers check the returned hostname against the
 * allowlist, never the raw input.
 */
const parseMediaHost = (raw) => {
    if (typeof raw !== 'string' || raw.length === 0 || CONTROL_OR_SPACE.test(raw)) {
        throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia requires a media host that is a plain hostname', {});
    }
    let parsed;
    try {
        parsed = new URL(`https://${raw}`);
    }
    catch {
        throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia requires a media host that is a plain hostname', {
            host: raw
        });
    }
    if (parsed.hostname !== raw.toLowerCase() ||
        parsed.username.length > 0 ||
        parsed.password.length > 0 ||
        parsed.port.length > 0 ||
        parsed.search.length > 0 ||
        parsed.hash.length > 0 ||
        parsed.pathname !== '/') {
        throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia refuses a media host carrying URL metacharacters', {
            host: raw
        });
    }
    return parsed.hostname;
};
/** A hostname that survives the plain-hostname parse, else undefined. */
const plainHostnameOrUndefined = (raw) => {
    try {
        return parseMediaHost(raw);
    }
    catch {
        return undefined;
    }
};
/**
 * The upload media key: a caller-supplied key is used only when it is
 * really 32 BYTES. A length-32 non-byte value (a string from an
 * untyped host) must not pass this gate: `new Uint8Array(<string>)`
 * builds a ZERO-length array, so the upload would be encrypted under
 * an empty, publicly derivable key and the returned key could never
 * decrypt it (SCAN-G1). A malformed supplied key is rejected with the
 * same error downloadMedia uses, never silently replaced.
 */
// HB-1004 addendum 68: an own 'length' property shadows the
// typed-array length, so a zero-byte key could claim 32 and pass
// the gate below, encrypting under an empty key. The prototype
// getter reports the real length without copying first.
const typedArrayLengthGetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'length')?.get;
const trueByteLength = (value) => typedArrayLengthGetter === undefined ? value.length : typedArrayLengthGetter.call(value);
const resolveUploadMediaKey = (provided) => {
    if (provided === undefined) {
        return new Uint8Array((0, node_crypto_1.randomBytes)(32));
    }
    if (!(provided instanceof Uint8Array) || trueByteLength(provided) !== 32) {
        throw new errors_js_1.KernelError('service/invalid-request', 'uploadMedia requires a 32-byte media key', {});
    }
    return new Uint8Array(provided);
};
/** Default bound on a single media HTTP fetch, so a host that accepts the connection and then goes silent cannot hang an upload or download forever. */
const DEFAULT_MEDIA_TIMEOUT_MS = 120_000;
/**
 * Hard cap on upload attempts per uploadMedia call. The failover loop
 * force-refreshes the media connection after each failure, and a server
 * that keeps advertising NEW hostnames would otherwise keep the loop
 * finding untried hosts forever (HB-538). Real host lists are a handful
 * of entries, so eight attempts leave generous failover headroom while
 * bounding the total work — and the tried set — per call.
 */
const MAX_UPLOAD_ATTEMPTS = 8;
/**
 * Cap for an upload response body (HB-638). The reply is a small JSON
 * document carrying direct_path / url — never media — so 1 MiB is
 * generous. Without it the response was parsed with response.json(),
 * which reads the whole body unbounded: a compromised upload host (or
 * a malicious customUploadHosts entry) could grow the heap at will
 * while the download side of this same file already enforced a cap.
 */
const MAX_UPLOAD_RESPONSE_BYTES = 1 * 1024 * 1024;
/** Download failover shares the upload attempt budget (HB-538 / HB-552): the same handful-of-hosts reasoning applies in both directions. */
const MAX_DOWNLOAD_ATTEMPTS = 8;
/**
 * Total fetch attempts one download makes when a body arrives
 * truncated or its stream fails mid-read (D-1710-A): the download
 * resumes from the last received byte with a Range request instead
 * of restarting, and gives up after this many fetches so a host
 * that keeps cutting the body cannot loop the caller forever.
 */
const MAX_DOWNLOAD_RESUME_ATTEMPTS = 8;
/** Largest delay a 32-bit timer accepts; larger values overflow and fire immediately. */
const MAX_TIMER_MS = 2_147_483_647;
/**
 * Sanitise caller-supplied extra upload hosts: only non-empty strings
 * survive, duplicates collapse, order is preserved. Anything else is
 * ignored rather than trusted as a hostname.
 */
// HB-982 addendum 11: host collections are capped before they are
// materialised or retained — a wire/caller list of tens of
// thousands was spread, deduplicated and cached whole, then
// iterated on every attempt. Real lists are a handful of hosts.
const MAX_MEDIA_HOSTS = 64;
const MAX_MEDIA_HOST_SCAN = 256;
const sanitizeCustomUploadHosts = (value) => {
    if (!Array.isArray(value)) {
        return [];
    }
    const seen = new Set();
    const hosts = [];
    const scan = Math.min(value.length, MAX_MEDIA_HOST_SCAN);
    for (let index = 0; index < scan && hosts.length < MAX_MEDIA_HOSTS; index += 1) {
        const entry = value[index];
        if (typeof entry !== 'string') {
            continue;
        }
        const hostname = entry.trim();
        if (hostname.length === 0 || seen.has(hostname)) {
            continue;
        }
        seen.add(hostname);
        hosts.push(hostname);
    }
    return hosts;
};
/**
 * Hostnames of a media connection in advertised order, deduplicated.
 * Connection hostnames arrive over the wire, so each one must survive
 * the plain-hostname parse before it may be interpolated into a fetch
 * URL: a value carrying URL metacharacters (`@`, `#`, `:port/path`)
 * would steer the fetch — and the connection auth sent with an
 * upload — to a different host than the one advertised (SCAN-X2, the
 * rule HB-522's addendum set for caller-supplied hosts). Entries that
 * fail the parse are dropped, never fetched.
 */
const dedupHostnames = (conn) => {
    const seen = new Set();
    const hostnames = [];
    for (const entry of conn?.hosts ?? []) {
        if (hostnames.length >= MAX_MEDIA_HOSTS) {
            break;
        }
        const hostname = plainHostnameOrUndefined(entry.hostname);
        if (hostname !== undefined && !seen.has(hostname)) {
            seen.add(hostname);
            hostnames.push(hostname);
        }
    }
    return hostnames;
};
/**
 * The content-length limit one advertised host set for itself,
 * when it advertised a usable one (a positive integer). Hosts
 * that advertised none carry no per-host limit; the lookup matches
 * on the plain-parsed hostname, the same normalisation the fetch
 * URL is built from (SCAN-X2).
 */
const advertisedLimitIn = (hosts, hostname) => {
    const advertised = hosts?.find((entry) => plainHostnameOrUndefined(entry.hostname) === hostname)?.maxContentLengthBytes;
    return advertised !== undefined && Number.isInteger(advertised) && advertised > 0 ? advertised : undefined;
};
/**
 * Whether a failed download attempt is a property of the host (worth
 * failing over to the next one) rather than of the blob or the
 * request: an HTTP failure, a fetch-level timeout, or a raw fetch
 * rejection. Structured content errors (oversize, MAC, decrypt,
 * invalid request) never fail over.
 */
const isDownloadFailoverError = (error) => {
    if (!(error instanceof errors_js_1.KernelError)) {
        return true;
    }
    return error.code === 'service/download-failed' || error.code === 'service/media-timeout';
};
/**
 * The limit an oversize verdict was charged against, when the
 * error carries it (HB-876 addendum 2): fetchDownloadBytes
 * records the attempt's limit — the serving host's advertised
 * limit, or the caller's cap when it advertised none — in the
 * error context. A non-numeric or non-positive limit is not a
 * verdict limit; the caller falls back to the requested host.
 */
const mediaTooLargeLimit = (error) => {
    if (!(error instanceof errors_js_1.KernelError) || error.code !== 'service/media-too-large') {
        return undefined;
    }
    const limit = error.context?.limit;
    return typeof limit === 'number' && Number.isFinite(limit) && limit > 0 ? limit : undefined;
};
/** Parse a content-length header value; anything malformed or negative is treated as unreported. */
const parseContentLength = (raw) => {
    if (typeof raw !== 'string') {
        return undefined;
    }
    const value = Number(raw.trim());
    return Number.isInteger(value) && value >= 0 ? value : undefined;
};
/** Parse a content-range header into its start/end/total triple; unreported when absent or malformed. */
const parseContentRange = (range) => {
    if (typeof range !== 'string') {
        return undefined;
    }
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range.trim());
    return match ? { start: Number(match[1]), end: Number(match[2]), total: Number(match[3]) } : undefined;
};
/**
 * The total blob length a ranged (206) response describes: the
 * total in its content-range header when present, else the range
 * start plus its content-length. Unreported when neither parses.
 */
const parseRangedTotal = (rangeHeader, lengthHeader, rangeStart) => {
    const range = parseContentRange(rangeHeader);
    if (range) {
        return range.total;
    }
    const length = parseContentLength(lengthHeader);
    return length === undefined ? undefined : rangeStart + length;
};
/** Concatenate two byte arrays into a fresh buffer (the resume path appends a ranged segment to the bytes already held). */
const concatBytes = (head, tail) => {
    const joined = new Uint8Array(head.length + tail.length);
    joined.set(head);
    joined.set(tail, head.length);
    return joined;
};
/**
 * HB-1004 addendum 50: a media-conn snapshot with the hosts array
 * and each host entry copied, so a caller mutating the returned
 * info can never poison the cached entry (host, auth or ttl) that
 * later uploads and the download-host allowlist read.
 */
const snapshotMediaConn = (info) => ({
    hosts: info.hosts.map((host) => ({ ...host })),
    auth: info.auth,
    ttlSeconds: info.ttlSeconds,
    fetchedAt: info.fetchedAt
});
/**
 * Whether a download request describes unencrypted media (HB-724):
 * the encrypted-blob hash equalling the plaintext hash means the
 * blob was stored without encryption, so it must be fetched as
 * plaintext and verified against the plaintext hash instead of
 * being run through media-key decryption, which can only fail its
 * MAC check. Malformed hash fields never qualify — the caller
 * validates their shape before consulting this.
 */
const isPlaintextDownload = (request) => {
    const plain = request.fileSha256;
    const enc = request.fileEncSha256;
    return (plain instanceof Uint8Array &&
        enc instanceof Uint8Array &&
        plain.length === 32 &&
        enc.length === 32 &&
        (0, node_crypto_1.timingSafeEqual)(Buffer.from(plain), Buffer.from(enc)));
};
const deriveMediaKeys = (mediaKey, mediaType) => {
    const expanded = new Uint8Array((0, node_crypto_1.hkdfSync)('sha256', mediaKey, new Uint8Array(0), new TextEncoder().encode(`WhatsApp ${HKDF_INFO[mediaType]} Keys`), 112));
    return {
        iv: expanded.subarray(0, 16),
        cipherKey: expanded.subarray(16, 48),
        macKey: expanded.subarray(48, 80)
    };
};
const computeMac = (macKey, iv, ciphertext) => {
    const hmac = (0, node_crypto_1.createHmac)('sha256', macKey);
    hmac.update(iv);
    hmac.update(ciphertext);
    return new Uint8Array(hmac.digest()).subarray(0, MAC_LENGTH);
};
const encryptMedia = (plaintext, keys) => {
    const cipher = (0, node_crypto_1.createCipheriv)('aes-256-cbc', keys.cipherKey, keys.iv);
    const ciphertext = new Uint8Array(Buffer.concat([cipher.update(plaintext), cipher.final()]));
    const mac = computeMac(keys.macKey, keys.iv, ciphertext);
    return new Uint8Array(Buffer.concat([ciphertext, mac]));
};
const decryptMedia = (blob, keys) => {
    if (blob.length <= MAC_LENGTH) {
        throw new errors_js_1.KernelError('service/invalid-response', 'media blob is too short to carry a MAC', {});
    }
    const ciphertext = blob.subarray(0, blob.length - MAC_LENGTH);
    const mac = blob.subarray(blob.length - MAC_LENGTH);
    const expected = computeMac(keys.macKey, keys.iv, new Uint8Array(ciphertext));
    if (!(0, node_crypto_1.timingSafeEqual)(Buffer.from(expected), Buffer.from(mac))) {
        throw new errors_js_1.KernelError('service/media-mac-mismatch', 'media MAC verification failed; refusing to decrypt', {});
    }
    try {
        const decipher = (0, node_crypto_1.createDecipheriv)('aes-256-cbc', keys.cipherKey, keys.iv);
        return new Uint8Array(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
    }
    catch {
        throw new errors_js_1.KernelError('service/media-decrypt-failed', 'media decryption failed after MAC verification', {});
    }
};
/** URL-safe base64 without padding, as the upload endpoint expects. */
const encodeForUpload = (bytes) => {
    return encodeURIComponent(Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
};
const defaultFetch = async (url, init) => {
    // HB-878: redirects are handled explicitly by the service
    // (fetchWithTimeout re-checks every hop against the media host
    // allowlist) — the platform fetch must not follow them on its
    // own, or a reply from an allowlisted host could land the
    // transfer on any host the first server names.
    const response = await globalThis.fetch(url, {
        method: init.method,
        ...(init.headers ? { headers: init.headers } : {}),
        ...(init.body ? { body: Buffer.from(init.body) } : {}),
        ...(init.signal ? { signal: init.signal } : {}),
        redirect: 'manual'
    });
    // HB-876 addendum 1: report where the response actually came
    // from — the download cap is computed against the serving
    // host, and without the reported URL the service could only
    // ever charge the requested host's limit. The read is
    // defensive (a fetch implementation whose response carries
    // no URL simply omits the field, like one that never
    // followed a redirect).
    const reportedUrl = response.url;
    return {
        ok: response.ok,
        status: response.status,
        json: () => response.json(),
        arrayBuffer: () => response.arrayBuffer(),
        body: response.body,
        headers: { get: (name) => response.headers.get(name) },
        ...(typeof reportedUrl === 'string' ? { url: reportedUrl } : {})
    };
};
/** Redirect statuses a media fetch may be asked to follow. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/**
 * Hard cap on redirect hops per media fetch (HB-878): real media
 * redirects are a single hop between operator hosts; a chain
 * longer than this is a loop or an attempt to walk the transfer
 * somewhere else, and is refused rather than followed.
 */
const MAX_REDIRECT_HOPS = 5;
const mediaTimeoutError = (timeoutMs) => new errors_js_1.KernelError('service/media-timeout', `media fetch timed out after ${timeoutMs} ms`, { timeoutMs });
/**
 * Release a response body nobody will read (HB-1010): a redirect
 * hop, an HTTP error, a refused redirect, or a fetch that lost the
 * timeout race. With redirects handled manually, an unread,
 * uncancelled body holds its connection/socket open — and the
 * timeout timer is already released by then, so nothing else ever
 * aborts it; failover/resume multiply the leak per call.
 * Best-effort and fire-and-forget, mirroring readBoundedBody's
 * reader cancel: a body without a cancel, a synchronously throwing
 * cancel, and a rejecting cancel are all equally ignored, and the
 * rejection handler keeps it from becoming an orphan rejection.
 */
const discardBody = (response) => {
    try {
        const body = response?.body;
        if (body && typeof body.cancel === 'function') {
            void Promise.resolve(body.cancel()).catch(() => { });
        }
    }
    catch {
        // A synchronously throwing cancel is equally best-effort.
    }
};
class MediaService {
    port;
    bus;
    name = 'media';
    iq;
    fetchFn;
    now;
    maxDownloadBytes;
    timeoutMs;
    customUploadHosts;
    cachedConn;
    constructor(port, bus, options = {}) {
        this.port = port;
        this.bus = bus;
        // The port is dereferenced by every method through the iq
        // client, so a missing or malformed port is rejected here
        // with a structured error instead of surfacing as a raw
        // TypeError on the first call (HB-777).
        if (!port || typeof port.query !== 'function') {
            throw new errors_js_1.KernelError('service/invalid-request', 'MediaService requires a session port with a query method', {});
        }
        // The default parameter only covers `undefined`: a null (or
        // otherwise non-object) options value would be dereferenced
        // below into a raw TypeError from a public constructor
        // (HB-769).
        if (options === null || typeof options !== 'object') {
            throw new errors_js_1.KernelError('service/invalid-request', 'MediaService options must be an object when supplied', {});
        }
        // HB-1004 addendum 17: snapshot every option exactly once,
        // then validate and store the snapshot. Validating
        // options.fetch and then re-reading it for the assignment
        // let a getter answer a function twice and a non-function
        // third, so construction passed and every download failed
        // as a fake host outage.
        const fetchOption = options.fetch;
        const nowOption = options.now;
        const maxDownloadBytesOption = options.maxDownloadBytes;
        const timeoutMsOption = options.timeoutMs;
        const customUploadHostsOption = options.customUploadHosts;
        this.iq = new iq_js_1.IqClient(port);
        // The injected fetch is validated like the injected clock
        // below (HB-676 addendum 12): a non-function fetch used to
        // be accepted here and then burn the whole attempt budget,
        // surfacing as misleading host-failure codes
        // ('service/download-failed' / 'service/upload-failed')
        // indistinguishable from a real outage.
        if (fetchOption !== undefined && typeof fetchOption !== 'function') {
            throw new errors_js_1.KernelError('service/invalid-request', 'MediaService fetch must be a function when supplied', {
                received: typeof fetchOption
            });
        }
        this.fetchFn = fetchOption ?? defaultFetch;
        // The injected clock is validated like every other injected
        // function in this batch (HB-676 addendum 1): a non-function
        // `now` would otherwise escape refreshMediaConn/uploadMedia
        // as a raw TypeError with no code.
        if (nowOption !== undefined && typeof nowOption !== 'function') {
            throw new errors_js_1.KernelError('service/invalid-request', 'MediaService now must be a function when supplied', {
                received: typeof nowOption
            });
        }
        this.now = nowOption ?? Date.now;
        const configuredCap = maxDownloadBytesOption;
        // An invalid cap is a host misconfiguration of a security
        // bound: it is rejected with the same structured discipline
        // timeoutMs gets below, never silently replaced by the
        // default, which would fail open at 256 MiB (HB-747).
        if (configuredCap !== undefined && (!Number.isInteger(configuredCap) || configuredCap <= 0)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'maxDownloadBytes must be a positive integer number of bytes', {
                maxDownloadBytes: configuredCap
            });
        }
        this.maxDownloadBytes = configuredCap ?? DEFAULT_MAX_DOWNLOAD_BYTES;
        const configuredTimeout = timeoutMsOption;
        if (configuredTimeout !== undefined && (!Number.isFinite(configuredTimeout) || configuredTimeout <= 0)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'timeoutMs must be a finite positive number of milliseconds', {
                timeoutMs: configuredTimeout
            });
        }
        this.timeoutMs =
            configuredTimeout === undefined
                ? DEFAULT_MEDIA_TIMEOUT_MS
                : Math.max(1, Math.min(MAX_TIMER_MS, Math.round(configuredTimeout)));
        this.customUploadHosts = sanitizeCustomUploadHosts(customUploadHostsOption);
    }
    start() { }
    dispose() {
        this.cachedConn = undefined;
    }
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
    async fetchWithTimeout(url, init) {
        const controller = new AbortController();
        const timer = setTimeout(() => {
            controller.abort();
        }, this.timeoutMs);
        const finish = () => {
            clearTimeout(timer);
        };
        // The fetch promise itself is raced against the abort, not
        // merely signalled: a fetch implementation that ignores its
        // AbortSignal and never settles would otherwise hang the
        // call forever even after the timer fired (HB-530 addendum
        // facet 2). Both handlers are attached unconditionally, so
        // a fetch that loses the race and rejects later is consumed
        // by the race — never an orphaned rejection.
        const raceFetch = (target, requestInit) => new Promise((resolve, reject) => {
            const onAbort = () => {
                reject(mediaTimeoutError(this.timeoutMs));
            };
            if (controller.signal.aborted) {
                onAbort();
                return;
            }
            controller.signal.addEventListener('abort', onAbort, { once: true });
            // HB-676 add. 15: adopt the return value with
            // Promise.resolve first — a fetch that returns a
            // plain (non-promise) response object used to throw
            // a raw TypeError on `.then`, which the upload and
            // download paths then reported as a host outage,
            // indistinguishable from a real network failure.
            // The ViewOnceDownloader port was hardened the same
            // way (HB-823 add. 1).
            Promise.resolve(this.fetchFn(target, { ...requestInit, signal: controller.signal })).then((value) => {
                controller.signal.removeEventListener('abort', onAbort);
                // HB-1010: a fetch that resolves after losing
                // the timeout race is discarded by the race —
                // its body must still be cancelled, or the
                // connection it holds is never released.
                if (controller.signal.aborted) {
                    discardBody(value);
                }
                resolve(value);
            }, (error) => {
                controller.signal.removeEventListener('abort', onAbort);
                reject(error);
            });
        });
        try {
            // HB-878: redirects are followed explicitly, one hop at
            // a time, under the same timeout — every hop target is
            // re-checked against the media host allowlist before it
            // is fetched, so a reply from an allowlisted host cannot
            // walk the transfer to an unchecked host.
            let currentUrl = url;
            let currentInit = init;
            for (let hop = 0;; hop += 1) {
                const response = await raceFetch(currentUrl, currentInit);
                let redirect;
                try {
                    redirect = this.redirectTarget(response, currentUrl, currentInit, hop);
                    if (redirect === undefined) {
                        const finalUrl = this.assertFinalUrlAllowed(response, currentUrl);
                        return { response, ...(finalUrl !== undefined ? { finalUrl } : {}), signal: controller.signal, finish };
                    }
                }
                catch (error) {
                    // HB-1010: a refused redirect / landing discards
                    // this response unread — cancel its body before
                    // the refusal propagates.
                    discardBody(response);
                    throw error;
                }
                // HB-1010: the hop response is discarded unread;
                // cancel its body so its connection is released
                // before the next hop is fetched.
                discardBody(response);
                currentUrl = redirect.url;
                currentInit = redirect.init;
            }
        }
        catch (error) {
            finish();
            if (controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')) {
                throw mediaTimeoutError(this.timeoutMs);
            }
            throw error;
        }
    }
    /**
     * Whether a hostname may receive a media fetch: the recorded
     * media allowlist, or one of the hosts the media connection
     * itself advertised (the failover path fetches those without a
     * separate allowlist pass, so a redirect between two advertised
     * hosts is the same trust the initial fetch already had).
     */
    isMediaRedirectHost(hostname) {
        return (0, exports.isAllowedMediaHost)(hostname) || dedupHostnames(this.cachedConn).includes(hostname.toLowerCase());
    }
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
    redirectTarget(response, currentUrl, init, hop) {
        // HB-1004 addendum 45: snapshot the status once — re-reading
        // it for the 307/308 replay decision let a getter answer
        // 302 at the gate and 307 at the decision, replaying an
        // upload POST past the method-rewrite refusal below.
        const status = response.status;
        if (!REDIRECT_STATUSES.has(status)) {
            return undefined;
        }
        const location = response.headers?.get('location');
        if (typeof location !== 'string' || location.length === 0) {
            return undefined;
        }
        if (hop >= MAX_REDIRECT_HOPS) {
            throw new errors_js_1.KernelError('service/download-failed', `media fetch exceeded ${MAX_REDIRECT_HOPS} redirects`, {});
        }
        let target;
        try {
            target = new URL(location, currentUrl);
        }
        catch {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch redirect carried an unparseable location', {});
        }
        if (target.protocol !== 'https:' || !this.isMediaRedirectHost(target.hostname)) {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch redirect points outside the media host allowlist', {
                host: target.hostname
            });
        }
        // HB-878 addendum 4: an explicit non-default port is
        // refused too — the host checks above are hostname-only,
        // so an allowlisted host on an arbitrary port used to
        // pass verbatim. Mirrors the port refusal parseMediaHost
        // already applies to caller-supplied hosts (the URL
        // parser normalises the default https port away, so any
        // surviving port is non-default).
        if (target.port.length > 0) {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch redirect points at a non-default port', {
                host: target.hostname,
                port: target.port
            });
        }
        if (status === 307 || status === 308) {
            return { url: target.toString(), init };
        }
        if (init.method !== 'GET') {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch redirect would change the request method; refusing to follow', {
                status
            });
        }
        return { url: target.toString(), init: { method: 'GET', ...(init.headers ? { headers: init.headers } : {}) } };
    }
    /**
     * HB-878: a fetch implementation that follows redirects
     * internally never surfaces the hops, but it reports where it
     * landed — a final URL on a different, unchecked host means
     * the bytes came from somewhere the allowlist never approved,
     * and the response is refused like a bad hop.
     */
    assertFinalUrlAllowed(response, requestUrl) {
        // HB-1004 addendum 45: read response.url exactly once and
        // hand the snapshot to the caller — the download cap is
        // charged against this same value, so a getter flipping
        // the URL after this check cannot swap the serving host
        // (and its advertised limit) for another one.
        const finalUrl = response.url;
        if (typeof finalUrl !== 'string' || finalUrl.length === 0) {
            return undefined;
        }
        let parsed;
        let requested;
        try {
            parsed = new URL(finalUrl);
            requested = new URL(requestUrl);
        }
        catch {
            return finalUrl;
        }
        // HB-878 addendum 2: the scheme is judged BEFORE the
        // same-host return — a landing on plain http is a
        // downgrade even when the host never changed, and the
        // same-host shortcut used to wave it through unchecked
        // (the explicit-hop guard in redirectTarget has always
        // refused a non-https target).
        if (parsed.protocol !== 'https:') {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch landed on a non-https URL', {
                host: parsed.hostname
            });
        }
        // HB-878 addendum 4: the port is judged before the
        // same-host return as well — a landing on an allowlisted
        // host at a non-default port is outside the allowlist
        // even when the host never changed.
        if (parsed.port.length > 0) {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch landed on a URL with a non-default port', {
                host: parsed.hostname,
                port: parsed.port
            });
        }
        if (parsed.hostname === requested.hostname) {
            return finalUrl;
        }
        if (!this.isMediaRedirectHost(parsed.hostname)) {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch landed on a host outside the media host allowlist', {
                host: parsed.hostname
            });
        }
        return finalUrl;
    }
    /**
     * Await one body-phase operation under the same timeout that
     * bounded the fetch: when the abort fires first, the wait rejects
     * with 'service/media-timeout' even if the underlying promise
     * (a stalled stream read, a never-settling json()) never settles
     * on its own. The underlying operation is left to settle or hang
     * on its own; its late rejection is swallowed by the race, never
     * an orphaned rejection.
     */
    async bodyWithTimeout(signal, operation) {
        if (signal.aborted) {
            throw mediaTimeoutError(this.timeoutMs);
        }
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                reject(mediaTimeoutError(this.timeoutMs));
            };
            signal.addEventListener('abort', onAbort, { once: true });
            // HB-676 addendum 19: adopt the return value with
            // Promise.resolve first, mirroring raceFetch (addendum
            // 15) — a body operation that returns a plain value
            // instead of a promise used to throw a raw TypeError on
            // `.then`, which the upload path then reported as a host
            // failure indistinguishable from a real outage and the
            // download path burned through its whole resume budget.
            Promise.resolve(operation()).then((value) => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            }, (error) => {
                signal.removeEventListener('abort', onAbort);
                reject(signal.aborted ? mediaTimeoutError(this.timeoutMs) : error);
            });
        });
    }
    /**
     * Upload hosts in attempt order: caller-supplied hosts first, then
     * the server-advertised ones, deduplicated. Every candidate must
     * survive the plain-hostname parse (SCAN-X2): the upload URL
     * carries the connection auth, so a hostname with URL
     * metacharacters would leak it to an unintended host.
     */
    uploadHostnames(conn) {
        const seen = new Set();
        const hostnames = [];
        const consider = (raw) => {
            if (hostnames.length >= MAX_MEDIA_HOSTS) {
                return;
            }
            const hostname = plainHostnameOrUndefined(raw);
            if (hostname !== undefined && !seen.has(hostname)) {
                seen.add(hostname);
                hostnames.push(hostname);
            }
        };
        for (const raw of this.customUploadHosts) {
            consider(raw);
        }
        for (const entry of conn.hosts) {
            consider(entry.hostname);
        }
        return hostnames;
    }
    /**
     * The injected clock, hardened (HB-676 addendum 8): the
     * constructor can only typeof-check the clock — one that throws
     * when CALLED must surface as a structured error at the call
     * site, never as the raw host throw.
     */
    clockNow() {
        try {
            const value = this.now();
            // HB-676 addendum 31: a non-finite reading is not a
            // time — Infinity stamped into fetchedAt pinned the
            // media_conn cache forever after the clock recovered,
            // and NaN forced a query on every call. Fall back to
            // the wall clock, the safeNow pattern.
            return Number.isFinite(value) ? value : Date.now();
        }
        catch (error) {
            throw new errors_js_1.KernelError('service/clock-failed', 'the injected media clock threw when called', {
                reason: error instanceof Error ? error.message : String(error)
            });
        }
    }
    async refreshMediaConn(force = false) {
        if (!force && this.cachedConn && this.clockNow() - this.cachedConn.fetchedAt < this.cachedConn.ttlSeconds * 1000) {
            return snapshotMediaConn(this.cachedConn);
        }
        const result = await this.iq.queryIq({
            to: iq_js_1.SERVER_JID,
            xmlns: 'w:m',
            type: 'set',
            child: { tag: 'media_conn', attrs: {} }
        });
        const connNode = (0, iq_js_1.childOf)(result, 'media_conn');
        const auth = (0, iq_js_1.attrOf)(connNode, 'auth');
        // HB-1021: a whitespace-only auth is an absent auth.
        // HB-1018 addendum 25: whitespace/control anywhere in the
        // auth is refused, not encoded into the upload url.
        if (!connNode || !auth || CONTROL_OR_SPACE.test(auth)) {
            throw new errors_js_1.KernelError('service/invalid-response', 'media_conn response is missing the media_conn node or its auth', {});
        }
        // HB-982 addendum 11: cap the advertised hosts before
        // mapping/retaining them in the cache snapshot.
        // HB-1004 addendum 61: each attr is read exactly once —
        // re-reading maxContentLengthBytes let a getter answer
        // one limit to the presence check and another to the
        // sanitiser.
        const hosts = (0, iq_js_1.childrenNamed)(connNode, 'host')
            .slice(0, MAX_MEDIA_HOST_SCAN)
            .map((entry) => {
            const hostname = (0, iq_js_1.attrOf)(entry, 'hostname') ?? '';
            const maxContentLengthBytes = (0, iq_js_1.attrOf)(entry, 'maxContentLengthBytes');
            return {
                hostname,
                ...(maxContentLengthBytes !== undefined
                    ? { maxContentLengthBytes: (0, iq_js_1.sanitizeInt)(maxContentLengthBytes, 0) }
                    : {})
            };
        })
            .filter((entry) => entry.hostname.length > 0)
            .slice(0, MAX_MEDIA_HOSTS);
        if (hosts.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-response', 'media_conn response carried no usable host', {});
        }
        // The ttl is a wire number, so it is sanitised into a sane
        // range at the boundary (HB-662 + addendum 1): an unbounded
        // finite ttl would overflow `ttlSeconds * 1000` to Infinity
        // and pin this cache forever, while a fractional 0<ttl<1
        // truncates to 0 and the cache would never be fresh. Clamping
        // to [60, 86400] seconds closes both facets at once.
        const info = {
            hosts,
            auth,
            ttlSeconds: (0, iq_js_1.sanitizeInt)((0, iq_js_1.attrOf)(connNode, 'ttl'), 3600, 60, 86_400),
            fetchedAt: this.clockNow()
        };
        // HB-1004 addendum 50: the cache holds its own snapshot —
        // the returned info is the caller's to mutate.
        this.cachedConn = snapshotMediaConn(info);
        return info;
    }
    /**
     * The size limit one upload host advertised for itself, when it
     * advertised a usable one. Caller-supplied hosts carry no
     * advertised limit and are never size-skipped.
     */
    uploadLimitFor(conn, hostname) {
        return advertisedLimitIn(conn.hosts, hostname);
    }
    async uploadMedia(bytes, options) {
        if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'uploadMedia requires non-empty bytes', {});
        }
        if (!options || typeof options !== 'object') {
            throw new errors_js_1.KernelError('service/invalid-request', 'uploadMedia requires upload options with a media type', {});
        }
        // Own-key lookup only, matching the download path's HKDF_INFO
        // guard: a plain record lookup would resolve prototype-inherited
        // names ('toString', 'constructor', '__proto__', ...) to truthy
        // values and bypass the unsupported rejection below (HB-592).
        // HB-1004 addenda 1 + 17: snapshot the options exactly
        // once. Re-reading mediaType for key derivation let a
        // getter validate as 'image' and derive under 'bogus'
        // (a false-success upload nothing can decrypt), and
        // re-reading the newsletter flag per attempt let a
        // mutation mid-failover stamp server_thumb_gen=1 onto a
        // regular /mms/ path.
        const mediaType = options.mediaType;
        const newsletter = options.newsletter === true;
        const suppliedMediaKey = options.mediaKey;
        const pathMap = newsletter ? exports.NEWSLETTER_MEDIA_PATH : MEDIA_PATH;
        const path = Object.prototype.hasOwnProperty.call(pathMap, mediaType) ? pathMap[mediaType] : undefined;
        if (!path) {
            throw new errors_js_1.KernelError('service/unsupported', `media type "${mediaType}" has no recorded ${newsletter ? 'newsletter ' : ''}upload path`, {
                mediaType
            });
        }
        const mediaKey = resolveUploadMediaKey(suppliedMediaKey);
        const keys = deriveMediaKeys(mediaKey, mediaType);
        const encBytes = encryptMedia(bytes, keys);
        const fileSha256 = new Uint8Array((0, node_crypto_1.createHash)('sha256').update(bytes).digest());
        const fileEncSha256 = new Uint8Array((0, node_crypto_1.createHash)('sha256').update(encBytes).digest());
        const fileEncSha256B64 = encodeForUpload(fileEncSha256);
        // A failed initial refresh falls back to the cached
        // connection when one is in hand (HB-709), the same pattern
        // the download failover path uses: stale hosts that still
        // work beat an instant failure. Only with no cache at all
        // does the refresh error surface.
        let conn;
        try {
            conn = await this.refreshMediaConn(false);
        }
        catch (error) {
            if (!this.cachedConn) {
                throw error;
            }
            conn = this.cachedConn;
        }
        let hostnames = this.uploadHostnames(conn);
        if (hostnames.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-response', 'no media host available for upload', {});
        }
        // Fail over across every advertised host instead of giving up on
        // the first: a failed attempt force-refreshes the media
        // connection (the server may advertise a fresh host set) and the
        // next untried host is attempted. The refresh may replace the
        // candidate list, so termination is NOT left to the list: the
        // attempt budget below caps the total work per call even when
        // every refresh advertises brand-new hostnames (HB-538).
        const tried = new Set();
        const skipped = new Set();
        // HB-900: real attempts are counted separately from the
        // tried set — a force-refresh under a changed connection
        // may clear `tried` to re-allow a host (below), and the
        // HB-538 budget must keep bounding the total work per
        // call even then.
        let attempts = 0;
        let lastError;
        let lastHost = '';
        let attempted = false;
        let skippedForLimit = false;
        // HB-683 addendum 2: the all-skipped force-refresh below
        // is spent at most once per call.
        let allSkippedRefreshed = false;
        for (;;) {
            if (attempts >= MAX_UPLOAD_ATTEMPTS) {
                break;
            }
            const host = hostnames.find((hostname) => !tried.has(hostname) && !skipped.has(hostname));
            if (host === undefined) {
                // HB-683 addendum 2: when every host was skipped
                // for its advertised limit, no real attempt ever
                // ran, so the refresh-after-failure in the catch
                // below never fires — the call would fail
                // 'service/media-too-large' on a cached snapshot
                // that may be up to a day stale while the server
                // now advertises a capable host. Force-refresh
                // ONCE and re-evaluate the skips against the new
                // connection (the HB-683 addendum 1 discipline)
                // before giving up. A failed refresh keeps the
                // current connection, and the too-large verdict
                // below stands.
                if (!attempted && skippedForLimit && !allSkippedRefreshed) {
                    allSkippedRefreshed = true;
                    try {
                        conn = await this.refreshMediaConn(true);
                        hostnames = this.uploadHostnames(conn);
                        if (hostnames.length === 0) {
                            break;
                        }
                        skipped.clear();
                        skippedForLimit = false;
                        continue;
                    }
                    catch {
                        break;
                    }
                }
                break;
            }
            // A host that advertised a content limit smaller than the
            // encrypted payload will certainly reject it, so skip it
            // without sending a byte — the same advertised value the
            // download side already enforces as a cap (HB-546). A skip
            // is not a failure: no refresh is spent on it, and it must
            // not consume the attempt budget either (HB-683) — the
            // budget counts real attempts only, otherwise a capable
            // host behind eight too-small ones would never be tried.
            const limit = this.uploadLimitFor(conn, host);
            if (limit !== undefined && encBytes.byteLength > limit) {
                skipped.add(host);
                skippedForLimit = true;
                continue;
            }
            tried.add(host);
            attempts += 1;
            lastHost = host;
            attempted = true;
            const url = `https://${host}${path}/${fileEncSha256B64}?auth=${encodeURIComponent(conn.auth)}&token=${fileEncSha256B64}${newsletter ? '&server_thumb_gen=1' : ''}`;
            try {
                const timed = await this.fetchWithTimeout(url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/octet-stream' },
                    body: encBytes
                });
                try {
                    const response = timed.response;
                    const responseOk = response.ok;
                    const responseStatus = response.status;
                    if (!responseOk) {
                        // HB-1010: the error body is never read.
                        discardBody(response);
                        throw new errors_js_1.KernelError('service/upload-failed', `media upload failed with HTTP ${responseStatus}`, { status: responseStatus });
                    }
                    // The response body is read through the same
                    // bounded reader as downloads (HB-638): a small
                    // cap, then JSON.parse — never an unbounded
                    // response.json(). The two phases fail
                    // differently (HB-714 add. 1): a read failure is
                    // a property of the host — structured codes
                    // (timeout, oversize) keep their verdict, and a
                    // raw rejection rethrows untouched so the outer
                    // catch treats it as a per-attempt host failure
                    // eligible for failover — while only a body that
                    // was read COMPLETELY and then fails JSON.parse
                    // is a genuinely malformed response, terminal
                    // as 'service/invalid-response'.
                    const bodyBytes = await this.readBoundedBody(response, timed.signal, MAX_UPLOAD_RESPONSE_BYTES, 'media upload response');
                    let payload;
                    try {
                        payload = JSON.parse(new TextDecoder().decode(bodyBytes));
                    }
                    catch {
                        throw new errors_js_1.KernelError('service/invalid-response', 'media upload response was not JSON', {});
                    }
                    if (!payload || typeof payload !== 'object') {
                        throw new errors_js_1.KernelError('service/invalid-response', 'media upload response was not an object', {});
                    }
                    const record = payload;
                    // HB-878 addendum 6: an empty-string locator is an
                    // absent locator — the presence check below already
                    // treats '' as absent (`!directPath && !mediaUrl`),
                    // so normalise it away at extraction instead of
                    // letting the shape validation below condemn a
                    // response whose other locator is perfectly valid
                    // as terminally malformed.
                    // HB-878 addendum 8: a whitespace-only direct_path
                    // is absent too, exactly like '' above and a blank
                    // url — it must not condemn a valid companion url.
                    const directPath = typeof record.direct_path === 'string' && record.direct_path.trim().length > 0 ? record.direct_path : undefined;
                    const mediaUrl = typeof record.url === 'string' && record.url.trim().length > 0 ? record.url : undefined;
                    if (!directPath && !mediaUrl) {
                        throw new errors_js_1.KernelError('service/invalid-response', 'media upload response carried neither direct_path nor url', {});
                    }
                    // HB-878 addendum 3: the response's locator
                    // fields are server data, and the url is what
                    // gets embedded into outgoing message protos —
                    // it is held to the same discipline the
                    // download side applies in resolveDownloadUrl,
                    // not trusted verbatim. A direct_path must be
                    // an absolute path without parent segments (a
                    // relative one would fuse onto the hostname
                    // when the url is built from it and steer the
                    // reference to a different host), and a stated
                    // url must be https on a host the media
                    // allowlist approves, the host that just
                    // served this upload, or another host the
                    // connection advertised. A violation is a
                    // property of the response, so it is terminal
                    // as 'service/invalid-response' like the other
                    // response-shape verdicts above.
                    if (directPath !== undefined &&
                        !(0, exports.isValidMediaDirectPath)(directPath)) {
                        throw new errors_js_1.KernelError('service/invalid-response', 'media upload response carried a malformed direct_path', {});
                    }
                    if (mediaUrl !== undefined) {
                        let parsedUrl;
                        try {
                            parsedUrl = new URL(mediaUrl);
                        }
                        catch {
                            parsedUrl = undefined;
                        }
                        if (
                        // HB-1018 addendum 15: a padded url is refused,
                        // not embedded verbatim (new URL trims it).
                        CONTROL_OR_SPACE.test(mediaUrl) ||
                            parsedUrl === undefined ||
                            parsedUrl.protocol !== 'https:' ||
                            // HB-878 addendum 5: an explicit
                            // non-default port is refused too —
                            // the checks here are hostname-only,
                            // so an allowlisted host on an
                            // arbitrary port used to be embedded
                            // into outgoing protos verbatim.
                            // Mirrors parseMediaHost's port
                            // refusal.
                            parsedUrl.port.length > 0 ||
                            !((0, exports.isAllowedMediaHost)(parsedUrl.hostname) || this.uploadHostnames(conn).includes(parsedUrl.hostname))) {
                            throw new errors_js_1.KernelError('service/invalid-response', 'media upload response carried a url outside the media host allowlist', {});
                        }
                    }
                    const resolvedDirectPath = directPath ?? '';
                    const resolvedUrl = mediaUrl ?? `https://${host}${resolvedDirectPath}`;
                    return { directPath: resolvedDirectPath, url: resolvedUrl, mediaKey, fileSha256, fileEncSha256 };
                }
                finally {
                    // The body is fully read (or abandoned) here, so the
                    // timeout timer may finally be released.
                    timed.finish();
                }
            }
            catch (error) {
                // An oversize upload response is a property of the
                // response, not a transient host failure — it
                // propagates immediately, the same discipline the
                // download side applies to an oversize blob (HB-552),
                // instead of being retried and finally masked as
                // 'service/upload-failed'. An invalid response (HTTP
                // 200 but not JSON, or JSON without direct_path/url)
                // is a property of the response in the same way
                // (HB-714): retrying it across hosts only masks the
                // real verdict behind the generic failure.
                if (error instanceof errors_js_1.KernelError &&
                    (error.code === 'service/media-too-large' || error.code === 'service/invalid-response')) {
                    throw error;
                }
                lastError = error;
                // No refresh once the attempt budget is spent: no further
                // attempt would consume the fresh connection.
                if (attempts < MAX_UPLOAD_ATTEMPTS) {
                    try {
                        const authBeforeRefresh = conn.auth;
                        conn = await this.refreshMediaConn(true);
                        hostnames = this.uploadHostnames(conn);
                        // HB-683 add. 1: the refresh replaced the
                        // connection, so a host skipped for the OLD
                        // connection's advertised limit must be
                        // re-evaluated against the new one — the
                        // refreshed connection may advertise the same
                        // hostname with a larger limit (or a fresh
                        // hostname set entirely). Without this the
                        // skip was permanent for the whole call.
                        skipped.clear();
                        // HB-900: the same re-evaluation for `tried`
                        // when the refresh actually changed the
                        // connection — a host that failed under the
                        // old auth (a transient 503, a stale-auth
                        // 401) may well serve under the fresh one,
                        // and with a single-host media_conn the
                        // unrevisited tried set made the refresh
                        // dead work: the call died on its one
                        // attempt while the fresh auth went unused.
                        // An unchanged auth proves nothing changed
                        // for the hosts already tried, so their
                        // verdicts stand. The attempt budget above
                        // is counted separately and still bounds
                        // the retries.
                        if (conn.auth !== authBeforeRefresh) {
                            tried.clear();
                        }
                    }
                    catch {
                        // A failed refresh keeps the current host list; the
                        // upload error above stays the one that is reported.
                    }
                }
            }
        }
        if (!attempted && skippedForLimit) {
            throw new errors_js_1.KernelError('service/media-too-large', `media upload of ${encBytes.byteLength} bytes exceeds the advertised limit of every upload host`, { size: encBytes.byteLength });
        }
        if (lastError instanceof errors_js_1.KernelError && lastError.code === 'service/media-timeout') {
            throw lastError;
        }
        throw new errors_js_1.KernelError('service/upload-failed', `media upload failed on every host (last tried: ${lastHost})`, { host: lastHost });
    }
    async downloadMedia(callerRequest) {
        if (!callerRequest || typeof callerRequest !== 'object') {
            throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia requires a download request', {});
        }
        // HB-1004 addenda 1 + 17: snapshot the request exactly
        // once — every field read a single time, byte fields
        // copied — and validate and use only the snapshot.
        // Reading the caller's object again after the fetch await
        // let a mutation (or a getter flipping between the
        // validation reads and the interpolation read) defeat
        // the checks above: a hash pair mutated to a substituted
        // blob's digest accepted the substitution, and a
        // directPath flipping to '@evil…' after validation
        // steered the fetch past the host allowlist.
        const copyBytes = (value) => (value instanceof Uint8Array ? new Uint8Array(value) : value);
        const request = {
            url: callerRequest.url,
            directPath: callerRequest.directPath,
            mediaKey: copyBytes(callerRequest.mediaKey),
            mediaType: callerRequest.mediaType,
            mediaHost: callerRequest.mediaHost,
            fileSha256: copyBytes(callerRequest.fileSha256),
            fileEncSha256: copyBytes(callerRequest.fileEncSha256)
        };
        // A non-string directPath is truthy host data that would
        // otherwise reach `startsWith` in resolveDownloadUrl and
        // escape as a raw TypeError (HB-757); reject its shape here,
        // alongside the other request fields validated below.
        if (request.directPath !== undefined && typeof request.directPath !== 'string') {
            throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia requires directPath to be a string when supplied', {
                field: 'directPath'
            });
        }
        // Hash fields are wire/caller data: when present they must be
        // real 32-byte digests before any equality verdict is trusted.
        for (const field of ['fileSha256', 'fileEncSha256']) {
            const value = request[field];
            if (value !== undefined && (!(value instanceof Uint8Array) || value.length !== 32)) {
                throw new errors_js_1.KernelError('service/invalid-request', `downloadMedia requires ${field} to be a 32-byte digest when supplied`, {
                    field
                });
            }
        }
        // HB-724: unencrypted media (enc hash == plain hash) needs no
        // media key at all; every other download still requires the
        // exact 32-byte key its decryption is derived from.
        if (!isPlaintextDownload(request) && (!(request.mediaKey instanceof Uint8Array) || request.mediaKey.length !== 32)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia requires a 32-byte media key', {});
        }
        if (!Object.prototype.hasOwnProperty.call(HKDF_INFO, request.mediaType)) {
            throw new errors_js_1.KernelError('service/invalid-request', `downloadMedia has no recorded keys for media type "${String(request.mediaType)}"`, {
                mediaType: String(request.mediaType)
            });
        }
        if (!request.directPath) {
            // A caller-supplied url names one exact location: it stays a
            // single attempt (documented boundary, run-1461 O1).
            return this.fetchDownloadSingleAttempt(request, this.resolveDownloadUrl(request));
        }
        if (request.mediaHost !== undefined) {
            // An explicitly named host is likewise a single attempt;
            // resolveDownloadUrl applies the allowlist (folding an
            // unlisted host back to the default).
            return this.fetchDownloadSingleAttempt(request, this.resolveDownloadUrl(request));
        }
        return this.downloadWithFailover(request);
    }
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
    async fetchDownloadSingleAttempt(request, url) {
        try {
            return await this.fetchDownload(request, url);
        }
        catch (error) {
            const verdictLimit = mediaTooLargeLimit(error);
            if (!(error instanceof errors_js_1.KernelError) ||
                error.code !== 'service/media-too-large' ||
                verdictLimit === undefined ||
                verdictLimit >= this.maxDownloadBytes) {
                throw error;
            }
            try {
                await this.refreshMediaConn(true);
            }
            catch {
                throw error;
            }
            return this.fetchDownload(request, url);
        }
    }
    /** One download against one resolved url, resuming a truncated body from the last received byte (D-1710-A). */
    async fetchDownload(request, url) {
        const blob = await this.fetchDownloadBytes(url);
        try {
            if (isPlaintextDownload(request)) {
                // HB-724: the blob is the plaintext itself — return
                // it without media-key decryption, but only after
                // its SHA-256 matches the plaintext hash the
                // message advertised; a mismatch is a property of
                // the blob, never partially-trusted output.
                const digest = new Uint8Array((0, node_crypto_1.createHash)('sha256').update(blob).digest());
                const expected = request.fileSha256;
                if (!(0, node_crypto_1.timingSafeEqual)(Buffer.from(digest), Buffer.from(expected))) {
                    throw new errors_js_1.KernelError('service/media-hash-mismatch', 'plaintext media hash verification failed; refusing to return it', {});
                }
                return blob;
            }
            // HB-957 addendum 1: a supplied fileEncSha256 names the
            // stored blob itself, and it was never checked against
            // the blob that arrived — the MAC binds the blob to the
            // media key, not to its advertised identity, so with a
            // reused key a substituted blob decrypted cleanly and,
            // when only the enc hash was supplied, was returned
            // silently. Hold the blob to its advertised hash before
            // decrypting, like the plaintext branch holds its blob
            // to fileSha256. (The plaintext pair never reaches here:
            // equal hashes took the branch above, where the same
            // digest is already verified.)
            if (request.fileEncSha256 !== undefined) {
                const blobDigest = new Uint8Array((0, node_crypto_1.createHash)('sha256').update(blob).digest());
                if (!(0, node_crypto_1.timingSafeEqual)(Buffer.from(blobDigest), Buffer.from(request.fileEncSha256))) {
                    throw new errors_js_1.KernelError('service/media-hash-mismatch', 'encrypted media blob hash verification failed; refusing to decrypt', {});
                }
            }
            const keys = deriveMediaKeys(new Uint8Array(request.mediaKey), request.mediaType);
            const plaintext = decryptMedia(blob, keys);
            // HB-957: the plaintext branch above verifies the
            // blob against the advertised fileSha256 (HB-724);
            // the encrypted branch returned the decrypted bytes
            // unchecked, so a MAC-valid blob whose plaintext
            // differs from the advertised hash was handed back
            // silently. When the caller supplied the plaintext
            // hash, hold the decrypted bytes to the same verdict.
            if (request.fileSha256 !== undefined) {
                const digest = new Uint8Array((0, node_crypto_1.createHash)('sha256').update(plaintext).digest());
                if (!(0, node_crypto_1.timingSafeEqual)(Buffer.from(digest), Buffer.from(request.fileSha256))) {
                    throw new errors_js_1.KernelError('service/media-hash-mismatch', 'decrypted media hash verification failed; refusing to return it', {});
                }
            }
            return plaintext;
        }
        catch (error) {
            // HB-710 add. 1: the body phase gets the same wrapping
            // discipline as the fetch phase above — a raw rejection
            // from reading the body (a plain platform Error with no
            // code) must surface as the structured
            // 'service/download-failed', on the single-attempt paths
            // as much as on the failover path. Structured errors
            // (timeout, oversize, MAC, hash) keep their own codes:
            // they are properties of the blob or the bound, not of
            // the host, and must not be masked or failed over.
            if (error instanceof errors_js_1.KernelError) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/download-failed', 'media download body failed', {});
        }
    }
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
    async fetchDownloadBytes(url) {
        // HB-876: the cap follows the host this URL actually
        // fetches from, not the first advertised host.
        let fetchHostname;
        try {
            fetchHostname = new URL(url).hostname;
        }
        catch {
            fetchHostname = undefined;
        }
        const limit = this.downloadLimitBytes(fetchHostname);
        let accumulated = new Uint8Array(0);
        let expectedTotal;
        // The total an earlier attempt established; a later ranged
        // reply must agree with it (HB-877 addendum 1).
        let knownTotal;
        for (let attempt = 1; attempt <= MAX_DOWNLOAD_RESUME_ATTEMPTS; attempt += 1) {
            const offset = accumulated.length;
            let timed;
            try {
                timed = await this.fetchWithTimeout(url, {
                    method: 'GET',
                    ...(offset > 0 ? { headers: { Range: `bytes=${offset}-` } } : {})
                });
            }
            catch (error) {
                if (error instanceof errors_js_1.KernelError) {
                    throw error;
                }
                throw new errors_js_1.KernelError('service/download-failed', 'media download fetch failed', {});
            }
            // HB-1010: until the body read starts, every throw out of
            // this attempt (HTTP error, range/total validation, the
            // segment cap) discards the response unread, so the catch
            // below cancels its body. Once reading starts,
            // readBoundedBody owns the stream and cancels its reader.
            let bodyReadStarted = false;
            try {
                const response = timed.response;
                // HB-1004 addendum 45: snapshot ok/status and both
                // length headers exactly once. Re-reading status
                // for the ranged decision let a getter pass the
                // gate as 206 and then be treated as a complete
                // 200 body, skipping content-range validation;
                // re-reading content-range for the parse let a
                // null first answer become a valid range second.
                const responseOk = response.ok;
                const responseStatus = response.status;
                // HB-1004 addendum 61: pin the headers object once —
                // re-reading response.headers per header let a getter
                // pair a range from one answer with a length from
                // another.
                const responseHeaders = response.headers;
                const rangeHeader = responseHeaders?.get('content-range');
                const lengthHeader = responseHeaders?.get('content-length');
                if (!responseOk && responseStatus !== 206) {
                    // HB-1010: the error body is never read; the
                    // catch below cancels it (bodyReadStarted is
                    // still false).
                    throw new errors_js_1.KernelError('service/download-failed', `media download failed with HTTP ${responseStatus}`, { status: responseStatus });
                }
                // A 200 reply to a ranged request means the host
                // ignored the range: this reply is the whole body
                // from byte zero, so what was accumulated is dropped.
                // HB-877 addendum 4: a 206 is a partial-content reply
                // by definition, so it is validated as one wherever
                // it lands — including as the answer to a request
                // that carried no Range at all (offset 0), where the
                // old offset gate let it pass as a complete body
                // with its content-range never even read.
                const ranged = responseStatus === 206;
                const base = ranged ? offset : 0;
                // The parsed range of a ranged reply, kept for the
                // segment-length validation after the body is read
                // (HB-877 addendum 6).
                let segmentRange;
                if (ranged) {
                    // HB-877: the segment is appended at exactly the
                    // offset already held, so the reply's
                    // content-range must start there — a 206 that
                    // answers a different range (or one whose range
                    // cannot be parsed at all) would be appended at
                    // the wrong offset and surface only downstream
                    // as a misleading hash/MAC mismatch. Refuse it
                    // here, before a byte is appended.
                    const range = parseContentRange(rangeHeader);
                    if (typeof rangeHeader === 'string' && range === undefined) {
                        throw new errors_js_1.KernelError('service/download-failed', 'media download resume reply carried an unparseable content-range', {});
                    }
                    if (range === undefined) {
                        // HB-877 addendum 2: no content-range header
                        // at all — a 206 must carry one (RFC 9110
                        // §14.4), and without it the segment's offset
                        // is the host's unverifiable claim, so the
                        // reply is refused at this gate instead of
                        // being appended blind and failing only as a
                        // downstream hash/MAC mismatch.
                        throw new errors_js_1.KernelError('service/download-failed', 'media download resume reply carried no content-range', {});
                    }
                    if (range.start !== offset) {
                        throw new errors_js_1.KernelError('service/download-failed', 'media download resume reply starts at a different offset than requested', {
                            requestedStart: offset,
                            receivedStart: range.start
                        });
                    }
                    segmentRange = range;
                }
                expectedTotal = ranged ? parseRangedTotal(rangeHeader, lengthHeader, offset) : parseContentLength(lengthHeader);
                if (expectedTotal !== undefined) {
                    // HB-877 addendum 1: a ranged total that
                    // contradicts the bytes already held, or the
                    // total an earlier attempt established, means
                    // the host is misreporting the blob — the
                    // assembled body could otherwise be returned
                    // as complete at the wrong length and fail
                    // only as a downstream MAC mismatch.
                    // HB-877 addendum 7: the held-bytes half of
                    // that check is NOT gated on the reply being
                    // ranged either — a 200 restart restates the
                    // blob's total too, and a restated total
                    // smaller than the bytes already held is the
                    // same misreport even when no earlier reply
                    // ever established a knownTotal to compare
                    // against (the first attempt reported none).
                    if (expectedTotal < offset) {
                        throw new errors_js_1.KernelError('service/download-failed', 'media download resume reply totals fewer bytes than already held', {
                            held: offset,
                            total: expectedTotal
                        });
                    }
                    // HB-877 addendum 3: the agreement check is NOT
                    // gated on the reply being ranged — a 200 that
                    // answers a ranged request by restarting the
                    // body restates the total too, and a restated
                    // total contradicting the one an earlier
                    // attempt established is the same misreport,
                    // refused here instead of overwriting
                    // knownTotal and failing downstream.
                    if (knownTotal !== undefined && expectedTotal !== knownTotal) {
                        throw new errors_js_1.KernelError('service/download-failed', 'media download resume reply changed the total length mid-download', {
                            expected: knownTotal,
                            received: expectedTotal
                        });
                    }
                    knownTotal = expectedTotal;
                    // HB-877 addendum 6: the range's END is part of
                    // the reply's claim too — an end before its own
                    // start, or at/past the total it reports, is a
                    // self-contradictory range no segment can
                    // satisfy, and it is refused here instead of
                    // being trusted when the segment is measured
                    // below. (This runs after the total checks
                    // above: a total that contradicts the held
                    // bytes or an earlier total keeps its own
                    // earlier verdict.)
                    if (segmentRange !== undefined && (segmentRange.end < segmentRange.start || segmentRange.end >= segmentRange.total)) {
                        throw new errors_js_1.KernelError('service/download-failed', 'media download resume reply carried a self-contradictory content-range', {
                            start: segmentRange.start,
                            end: segmentRange.end,
                            total: segmentRange.total
                        });
                    }
                }
                // HB-876 addendum 1: the cap follows the host that
                // actually serves this reply, not only the host the
                // URL named — a fetch that followed a redirect
                // internally reports the landing in response.url,
                // and that host's advertised limit (or the
                // configured cap, when it advertised none) is the
                // one the segment is charged against. The requested
                // host's smaller limit no longer fails a download a
                // roomier serving host would have served, and a
                // serving host's own smaller limit binds instead.
                let attemptLimit = limit;
                // HB-1004 addendum 45: charge the cap against the
                // finalUrl snapshot taken at the allowlist check,
                // never a fresh response.url read.
                const finalUrl = timed.finalUrl;
                if (typeof finalUrl === 'string' && finalUrl.length > 0) {
                    try {
                        attemptLimit = this.downloadLimitBytes(new URL(finalUrl).hostname);
                    }
                    catch {
                        attemptLimit = limit;
                    }
                }
                const segmentLimit = attemptLimit - base;
                if (segmentLimit <= 0) {
                    throw new errors_js_1.KernelError('service/media-too-large', `media download exceeded the limit of ${attemptLimit} bytes`, { limit: attemptLimit });
                }
                const partial = { bytes: new Uint8Array(0) };
                let segment;
                bodyReadStarted = true;
                try {
                    segment = await this.readBoundedBody(response, timed.signal, segmentLimit, 'media download', partial);
                }
                catch (error) {
                    if (error instanceof errors_js_1.KernelError) {
                        // HB-876 addendum 2: an oversize verdict
                        // from the body read is charged against
                        // this attempt's limit — the serving
                        // host's advertised limit, or the
                        // caller's cap when it advertised none —
                        // not against the segment's remaining
                        // allowance, which shrinks as a resumed
                        // body grows. Carry the attempt limit in
                        // the error context so the failover
                        // decision can tell a host limit from the
                        // caller cap; the message still names the
                        // segment allowance that tripped the read.
                        if (error.code === 'service/media-too-large') {
                            throw new errors_js_1.KernelError(error.code, error.message, { limit: attemptLimit });
                        }
                        throw error;
                    }
                    // The stream failed mid-read: keep the bytes
                    // that arrived and resume from them, unless
                    // the attempt budget is spent.
                    segment = partial.bytes;
                    if (segment.length === 0 && attempt >= MAX_DOWNLOAD_RESUME_ATTEMPTS) {
                        throw new errors_js_1.KernelError('service/download-failed', 'media download body failed', {});
                    }
                    accumulated = ranged || offset === 0 ? concatBytes(accumulated, segment) : segment;
                    // HB-877 addendum 9: a stream that fails AFTER
                    // delivering the final byte (a reset right at
                    // the end) already handed over the complete
                    // blob — resuming would ask for
                    // `Range: bytes=<total>-`, a correct host
                    // answers 416, and a complete download fails.
                    // The held bytes are judged by the MAC/hash
                    // checks downstream exactly like a clean read.
                    if (knownTotal !== undefined && accumulated.length === knownTotal) {
                        return accumulated;
                    }
                    if (attempt >= MAX_DOWNLOAD_RESUME_ATTEMPTS) {
                        throw new errors_js_1.KernelError('service/download-failed', 'media download body failed', {});
                    }
                    continue;
                }
                accumulated = ranged ? concatBytes(accumulated, segment) : segment;
                // HB-877 addendum 6: the segment that arrived must
                // be exactly the segment its content-range claimed
                // (end - start + 1 bytes) — a longer segment pads
                // the assembly with bytes that were never part of
                // the blob, and a shorter one leaves a hole, yet
                // either could make the accumulated length agree
                // with the advertised total and pass as complete.
                if (segmentRange !== undefined && segment.length !== segmentRange.end - segmentRange.start + 1) {
                    throw new errors_js_1.KernelError('service/download-failed', 'media download resume segment length contradicts its content-range', {
                        expected: segmentRange.end - segmentRange.start + 1,
                        received: segment.length
                    });
                }
                // HB-877 addendum 5: a continuation reply that
                // reports NO total of its own is still judged
                // against the total an earlier attempt
                // established — the completion checks below use
                // the established total when this reply restated
                // none, so a short body is treated as truncated
                // (and resumed) instead of being returned as
                // complete to fail only as a downstream hash/MAC
                // mismatch.
                const completionTotal = expectedTotal ?? knownTotal;
                if (completionTotal !== undefined && accumulated.length > completionTotal) {
                    // HB-877 addendum 1: more bytes than the
                    // advertised total is the same misreport from
                    // the other side — never a complete body.
                    throw new errors_js_1.KernelError('service/download-failed', 'media download body exceeded the total its headers advertised', {
                        expected: completionTotal,
                        received: accumulated.length
                    });
                }
                if (completionTotal !== undefined && accumulated.length < completionTotal) {
                    // The stream ended cleanly but short of the
                    // advertised length: truncated — resume.
                    if (attempt >= MAX_DOWNLOAD_RESUME_ATTEMPTS) {
                        throw new errors_js_1.KernelError('service/download-failed', 'media download body was truncated and could not be resumed to completion', {
                            received: accumulated.length,
                            expected: completionTotal
                        });
                    }
                    continue;
                }
                if (!ranged && offset > 0 && completionTotal === undefined && segment.length < offset) {
                    // HB-877 addendum 8: no attempt ever reported
                    // a total, so no total check above can judge
                    // this restart — but a 200 restart whose whole
                    // body is shorter than the prefix already held
                    // cannot be the complete blob those held bytes
                    // came from. Treat it as truncated and resume
                    // from the body that did arrive, instead of
                    // replacing the held prefix with a shorter
                    // body and returning it as complete.
                    if (attempt >= MAX_DOWNLOAD_RESUME_ATTEMPTS) {
                        throw new errors_js_1.KernelError('service/download-failed', 'media download body was truncated and could not be resumed to completion', {
                            received: accumulated.length,
                            held: offset
                        });
                    }
                    continue;
                }
                return accumulated;
            }
            catch (error) {
                if (!bodyReadStarted) {
                    discardBody(timed.response);
                }
                throw error;
            }
            finally {
                timed.finish();
            }
        }
        throw new errors_js_1.KernelError('service/download-failed', 'media download body could not be completed', {});
    }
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
    async downloadWithFailover(request) {
        const directPath = request.directPath;
        if (!directPath) {
            throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia requires a url or a directPath', {});
        }
        // Validation only: the resolved url is rebuilt per host below.
        this.resolveDownloadUrl(request);
        let conn;
        try {
            conn = await this.refreshMediaConn(false);
        }
        catch {
            // A failed refresh falls back to whatever connection is
            // already cached; with no cache the default host is tried.
            conn = this.cachedConn;
        }
        let hostnames = dedupHostnames(conn);
        if (hostnames.length === 0) {
            hostnames = [DEFAULT_MEDIA_HOST];
        }
        const tried = new Set();
        // HB-900: as on the upload side, real attempts are
        // counted separately from the tried set so a refresh
        // under a changed connection can re-allow a host
        // without unbounding the HB-538 budget.
        let attempts = 0;
        let lastError;
        let lastHost = '';
        for (;;) {
            if (attempts >= MAX_DOWNLOAD_ATTEMPTS) {
                break;
            }
            const host = hostnames.find((hostname) => !tried.has(hostname));
            if (host === undefined) {
                break;
            }
            tried.add(host);
            attempts += 1;
            lastHost = host;
            try {
                return await this.fetchDownload(request, `https://${host}${directPath}`);
            }
            catch (error) {
                // HB-876: an oversize verdict under a limit the
                // tried host advertised for itself is a property
                // of that host, not of the blob — a roomier
                // advertised host may still serve the body, so it
                // fails over like a fetch failure. An oversize
                // verdict at the caller's own configured cap
                // stays terminal: no host may exceed it.
                // HB-876 addendum 2: the verdict is charged
                // against the limit the attempt actually ran
                // under — the SERVING host's advertised limit,
                // which fetchDownloadBytes carries in the error
                // context — not the requested host's. A redirect
                // onto a smaller-limit host must fail over like
                // a direct fetch from that host; a verdict at
                // the caller cap stays terminal. An error with
                // no verdict limit falls back to the requested
                // host's advertised limit (the HB-876 discipline).
                const verdictLimit = mediaTooLargeLimit(error);
                const hostLimit = advertisedLimitIn(conn?.hosts, host);
                const failoverable = isDownloadFailoverError(error) ||
                    (error instanceof errors_js_1.KernelError &&
                        error.code === 'service/media-too-large' &&
                        (verdictLimit !== undefined
                            ? verdictLimit < this.maxDownloadBytes
                            : hostLimit !== undefined && hostLimit < this.maxDownloadBytes));
                if (!failoverable) {
                    throw error;
                }
                lastError = error;
                if (attempts < MAX_DOWNLOAD_ATTEMPTS) {
                    try {
                        const authBeforeRefresh = conn?.auth;
                        conn = await this.refreshMediaConn(true);
                        const refreshed = dedupHostnames(conn);
                        if (refreshed.length > 0) {
                            hostnames = refreshed;
                        }
                        // HB-900: a refresh that changed the
                        // connection re-opens the hosts already
                        // tried — the failure may have belonged to
                        // the old auth, not the host — under the
                        // separately counted attempt budget.
                        if (conn.auth !== authBeforeRefresh) {
                            tried.clear();
                        }
                    }
                    catch {
                        // A failed refresh keeps the current host list.
                    }
                }
            }
        }
        if (lastError instanceof errors_js_1.KernelError && (lastError.code === 'service/media-timeout' || lastError.code === 'service/media-too-large')) {
            throw lastError;
        }
        throw new errors_js_1.KernelError('service/download-failed', `media download failed on every host (last tried: ${lastHost})`, { host: lastHost });
    }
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
    resolveDownloadUrl(request) {
        if (request.directPath) {
            if (typeof request.directPath !== 'string') {
                throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia requires directPath to be a string when supplied', {
                    field: 'directPath'
                });
            }
            if (!(0, exports.isValidMediaDirectPath)(request.directPath)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'directPath must be an absolute path without parent segments', {});
            }
            let host;
            if (request.mediaHost !== undefined) {
                const parsedHost = parseMediaHost(request.mediaHost);
                host = (0, exports.isAllowedMediaHost)(parsedHost) ? parsedHost : DEFAULT_MEDIA_HOST;
            }
            else {
                host = plainHostnameOrUndefined(this.cachedConn?.hosts[0]?.hostname) ?? DEFAULT_MEDIA_HOST;
            }
            // HB-796: the placeholder host is a well-formed
            // *.whatsapp.net name, so it passes the allowlist — but
            // it never resolves, and this branch is a single attempt,
            // so fetching it verbatim failed the download outright.
            // The url branch folds the placeholder to the default
            // host (D-1698-A); this branch folds it the same way,
            // whichever source named it.
            if (host === PLACEHOLDER_MEDIA_HOST) {
                host = DEFAULT_MEDIA_HOST;
            }
            return `https://${host}${request.directPath}`;
        }
        if (request.url) {
            // HB-1018 addendum 25: new URL strips tabs/newlines and
            // trims padding, so a control-bearing url must be
            // refused before parsing, not fetched as its cleaned
            // form while the raw value rides elsewhere.
            if (typeof request.url !== 'string' || CONTROL_OR_SPACE.test(request.url)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia requires a valid download url', {});
            }
            let parsed;
            try {
                parsed = new URL(request.url);
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia requires a valid download url', {});
            }
            if (parsed.protocol !== 'https:') {
                throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia requires an https download url', {
                    scheme: parsed.protocol
                });
            }
            if (!(0, exports.isAllowedMediaHost)(parsed.hostname)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia refuses a download host outside the media allowlist', {
                    host: parsed.hostname
                });
            }
            if (parsed.hostname === PLACEHOLDER_MEDIA_HOST) {
                // D-1698-A: the placeholder host does not resolve, but
                // the path the url carries is a valid direct path, so
                // the download falls back to the default media host —
                // preferring an explicit well-formed directPath when
                // the request carries one, and otherwise keeping the
                // url's own path and query under the default host.
                if ((0, exports.isValidMediaDirectPath)(request.directPath)) {
                    return `https://${DEFAULT_MEDIA_HOST}${request.directPath}`;
                }
                parsed.hostname = DEFAULT_MEDIA_HOST;
                return parsed.toString();
            }
            return parsed.toString();
        }
        throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia requires a url or a directPath', {});
    }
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
    downloadLimitBytes(hostname) {
        const advertised = hostname === undefined ? undefined : advertisedLimitIn(this.cachedConn?.hosts, hostname);
        if (advertised !== undefined) {
            return Math.min(this.maxDownloadBytes, advertised);
        }
        return this.maxDownloadBytes;
    }
    /**
     * Read a response body without letting it grow past the cap. A
     * streaming body is consumed chunk by chunk and aborted the moment
     * the cap is crossed; without a stream the whole buffer is checked
     * after the fact (the fallback only serves fetch implementations
     * that cannot stream). Defaults serve downloads; callers with a
     * smaller body (the upload response, HB-638) pass their own limit
     * and label.
     */
    async readBoundedBody(response, signal, limit = this.downloadLimitBytes(), label = 'media download', partial) {
        const body = response.body;
        if (body && typeof body.getReader === 'function') {
            const reader = body.getReader();
            // Chunks are accumulated into ONE running buffer with
            // geometric growth, never kept as a list of per-chunk
            // objects: a hostile stream yielding 1-byte chunks would
            // otherwise amplify heap use by the per-chunk object
            // overhead (~400–500x the byte total) and OOM the process
            // long before the byte cap or the timeout could trip
            // (HB-764). Retained memory here stays within a small
            // constant factor of the bytes actually received.
            let out = new Uint8Array(8192);
            let total = 0;
            // HB-764 addendum 1: the byte cap cannot bound a stream
            // whose reads keep resolving without delivering bytes —
            // an endless run of empty chunks (or of reads resolving
            // with no value at all) never grows `total`, and because
            // every read resolves as a microtask, the abort timer
            // (a macrotask) starves and never fires either, so the
            // loop spun forever at full CPU. The deadline the timer
            // was supposed to enforce is therefore re-checked
            // against the wall clock every few reads: real time
            // advances even while the microtask queue never drains.
            // (Date.now, not the injected clock — that clock drives
            // media-conn TTL bookkeeping and may stand still; the
            // timer this backstops is a real one.) A read phase
            // that outlives the fetch timeout fails with the same
            // 'service/media-timeout' the abort would have raised.
            const readStartedAt = Date.now();
            let reads = 0;
            try {
                for (;;) {
                    // Each chunk read runs under the same timeout as
                    // the fetch itself, so a stalled stream trips
                    // 'service/media-timeout' instead of hanging.
                    const { done, value } = await this.bodyWithTimeout(signal, () => reader.read());
                    if (done) {
                        break;
                    }
                    reads += 1;
                    if (reads % 1024 === 0 && (signal.aborted || Date.now() - readStartedAt >= this.timeoutMs)) {
                        throw mediaTimeoutError(this.timeoutMs);
                    }
                    if (value) {
                        total += value.byteLength;
                        if (total > limit) {
                            throw new errors_js_1.KernelError('service/media-too-large', `${label} exceeded the limit of ${limit} bytes`, { limit });
                        }
                        if (total > out.byteLength) {
                            const grown = new Uint8Array(Math.max(out.byteLength * 2, total));
                            grown.set(out.subarray(0, total - value.byteLength));
                            out = grown;
                        }
                        out.set(value, total - value.byteLength);
                    }
                }
            }
            catch (error) {
                // D-1710-A: a caller resuming a download needs the
                // bytes that DID arrive before the stream failed, so
                // they are handed back through the partial holder
                // before the error propagates unchanged.
                if (partial !== undefined) {
                    partial.bytes = out.slice(0, total);
                }
                throw error;
            }
            finally {
                // Cancellation is fire-and-forget (HB-530 addendum,
                // facet 3): awaiting it here would let a stream whose
                // cancel() never settles swallow the timeout error
                // that was already decided above and hang the caller
                // forever. The rejection handler keeps it from ever
                // becoming an orphan rejection.
                try {
                    void Promise.resolve(reader.cancel()).catch(() => { });
                }
                catch {
                    // A synchronously throwing cancel is equally best-effort.
                }
            }
            return out.slice(0, total);
        }
        const buffered = new Uint8Array(await this.bodyWithTimeout(signal, () => response.arrayBuffer()));
        if (buffered.byteLength > limit) {
            throw new errors_js_1.KernelError('service/media-too-large', `${label} exceeded the limit of ${limit} bytes`, { limit });
        }
        return buffered;
    }
}
exports.MediaService = MediaService;
//# sourceMappingURL=media.js.map