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
exports.MediaService = exports.computeMediaEncSha256 = exports.isValidMediaDownloadUrl = exports.isValidServerIssuedDirectPath = exports.normalizeServerIssuedDirectPath = exports.isValidMediaDirectPathWithQuery = exports.isValidMediaDirectPath = exports.MAX_MEDIA_LOCATOR_LENGTH = exports.isAllowedMediaHost = exports.DEFAULT_MEDIA_HOST = exports.NEWSLETTER_MEDIA_PATH = void 0;
const node_crypto_1 = require("node:crypto");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const iq_js_1 = require("./iq.js");
/**
 * Box a body operation's result for bodyWithTimeout. A native
 * promise's fulfilment value reaches the .then handler without
 * a thenable check, so even a revoked-proxy answer rides the
 * box to the caller's shape guard; a foreign thenable goes
 * through adoptThenable so whatever its then() returns is
 * settled instead of orphaned.
 */
const boxOperationResult = (result) => {
    let native = false;
    try {
        native = result instanceof Promise;
    }
    catch {
        native = false;
    }
    if (native) {
        return result.then((value) => ({ value }));
    }
    return (0, thenable_js_1.adoptThenable)(result).then((value) => ({ value }));
};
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
    'md-msg-hist': 'History',
    // HB-1035 addendum 45: the external app-state snapshot
    // blob derives with `WhatsApp App State Keys` (wire
    // fact, recorded from the donor's media table).
    'md-app-state': 'App State',
    // HB-1088 allocation: the sticker-pack upload derives
    // with `WhatsApp Sticker Pack Keys` (and its thumbnail
    // with `WhatsApp Sticker Pack Thumbnail Keys`) — donor
    // media-table facts.
    'sticker-pack': 'Sticker Pack',
    'thumbnail-sticker-pack': 'Sticker Pack Thumbnail'
};
/** Upload path per media type (wire facts). */
const MEDIA_PATH = {
    // The history-sync blob is served from the app-state media path.
    'md-msg-hist': '/mms/md-app-state',
    'md-app-state': '/mms/md-app-state',
    image: '/mms/image',
    video: '/mms/video',
    audio: '/mms/audio',
    document: '/mms/document',
    sticker: '/mms/image',
    gif: '/mms/video',
    ptt: '/mms/audio',
    'sticker-pack': '/mms/sticker-pack',
    'thumbnail-sticker-pack': '/mms/thumbnail-sticker-pack'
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
/** The host a directPath-only locator is fetched from when no connection host is known; exported so the message parser derives the same url the downloader would fetch. */
exports.DEFAULT_MEDIA_HOST = 'mmg.whatsapp.net';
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
/** HB-975 addendum 20: ceiling for a host-configured download cap — past it the cap no longer bounds memory. */
const MAX_DOWNLOAD_BYTES_CAP = 1024 * 1024 * 1024;
/** Epoch-ms domain ceiling (2100), the tree's shared clock bound (HB-974 addendum 36). */
const MAX_EPOCH_MS = 4_102_444_800_000;
/** Default upload cap, parallel to the download default (HB-982 addendum 109). */
const DEFAULT_MAX_UPLOAD_BYTES = 256 * 1024 * 1024;
/** Ceiling for a host-configured upload cap, parallel to the download cap ceiling. */
const MAX_UPLOAD_BYTES_CAP = 1024 * 1024 * 1024;
/**
 * Hosts a media download may be fetched from. Media is served from
 * the operator's own hosts only; anything else is either rejected
 * (a caller-supplied url) or folded back to the default host (a
 * caller-supplied mediaHost paired with a directPath). The suffix
 * match is exact — 'evilwhatsapp.net' does not end in
 * '.whatsapp.net' — and the bare domains are included for completeness.
 */
const ALLOWED_MEDIA_HOST_SUFFIXES = ['.whatsapp.net', '.fbcdn.net'];
/**
 * fix2080 (HB-878 addendum 38): a hostname is labels, not just
 * a suffix — the URL parser accepts empty labels, underscores
 * and over-long labels, so '.whatsapp.net', 'a..whatsapp.net',
 * a 64-char label, '_a.whatsapp.net' and '-a.whatsapp.net'
 * all passed the allowlist and the plain-hostname gate, and a
 * download really fetched '.whatsapp.net'. Every label is
 * 1–63 chars of alphanumerics with interior hyphens only, and
 * the whole name fits the DNS maximum. Shared by both gates.
 */
const isValidHostnameLabels = (host) => host.length > 0 &&
    host.length <= 253 &&
    host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
const isAllowedMediaHost = (hostname) => {
    // HB-1004 addendum 130: a non-string hostname from a JS host
    // is simply not allowed — it used to throw a raw TypeError
    // out of this predicate.
    if (typeof hostname !== 'string') {
        return false;
    }
    // fix2057 (HB-982 addendum 235): the DNS length cap
    // parseMediaHost enforces binds this predicate too,
    // before the whole string is copied by toLowerCase —
    // a megabyte hostname was verdicted fetchable.
    if (hostname.length > 253) {
        return false;
    }
    const host = hostname.toLowerCase();
    return (isValidHostnameLabels(host) &&
        (host === 'whatsapp.net' ||
            host === 'fbcdn.net' ||
            ALLOWED_MEDIA_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))));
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
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/** HB-982 addendum 42: longest media locator (directPath/url) accepted — a 1.000.000-char locator passed the shape guards and rode into fetches and protos whole. Exported so the descriptor guards and the encoder's caller-allowed branch bind to the same cap instead of a copy that can drift. */
exports.MAX_MEDIA_LOCATOR_LENGTH = 8192;
const isValidMediaDirectPath = (value) => {
    // HB-1021: a whitespace-only remainder ('/   ') is not a locator —
    // it fetched verbatim and embedded into outgoing protos.
    // HB-1021 addendum 1: the literal-segment check was
    // bypassed by every URL-normalisation equivalent —
    // '/v/%2e%2e/secret' and '/v\..\secret' fetch as
    // '/secret', '/v/./abc' collapses, and '?oh=evil#x'
    // smuggles a query onto the allowlisted host. The path
    // must survive URL normalisation unchanged, carry no
    // backslash/query/fragment or encoded separator/dot,
    // and name at least one real segment past the root.
    if (typeof value !== 'string' ||
        value.length < 2 ||
        value.length > exports.MAX_MEDIA_LOCATOR_LENGTH ||
        !value.startsWith('/') ||
        CONTROL_OR_SPACE.test(value) ||
        value.includes('\\') ||
        value.includes('?') ||
        value.includes('#') ||
        /%(?:2e|2f|5c)/i.test(value) ||
        /%(?![0-9a-fA-F]{2})/.test(value)) {
        return false;
    }
    const segments = value.split('/').slice(1);
    if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
        return false;
    }
    try {
        return new URL(`https://media.invalid${value}`).pathname === value;
    }
    catch {
        return false;
    }
};
exports.isValidMediaDirectPath = isValidMediaDirectPath;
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
const isValidMediaDirectPathWithQuery = (value) => {
    if (typeof value !== 'string' || value.length > exports.MAX_MEDIA_LOCATOR_LENGTH || CONTROL_OR_SPACE.test(value) || value.includes('#') || value.includes('\\')) {
        return false;
    }
    const queryStart = value.indexOf('?');
    if (queryStart === -1) {
        return (0, exports.isValidMediaDirectPath)(value);
    }
    const pathname = value.slice(0, queryStart);
    const query = value.slice(queryStart + 1);
    if (!(0, exports.isValidMediaDirectPath)(pathname) || query.length === 0 || query.includes('?')) {
        return false;
    }
    if (/%(?:2e|2f|5c)/i.test(query) || /%(?![0-9a-fA-F]{2})/.test(query)) {
        return false;
    }
    return query.split('&').every((pair) => {
        const eq = pair.indexOf('=');
        if (eq <= 0) {
            return false;
        }
        const key = pair.slice(0, eq);
        const paramValue = pair.slice(eq + 1);
        return /^[A-Za-z0-9_-]+$/.test(key) && /^[A-Za-z0-9._~%+-]*$/.test(paramValue);
    });
};
exports.isValidMediaDirectPathWithQuery = isValidMediaDirectPathWithQuery;
/**
 * fix2081 (HB-878 addendum 39): the one query shape every
 * media locator takes — the server-issued directPath rule:
 * non-empty, no second '?', no encoded dot/backslash
 * smuggling, well-formed percent-escapes, and `key=value`
 * pairs whose value may carry the base64 alphabet. The
 * download url's query used to take no verdict at all while
 * the same auth query on a directPath was judged strictly.
 */
const isValidMediaQuery = (query) => {
    if (query.length === 0 || query.includes('?') || /%(?:2e|5c)/i.test(query) || /%(?![0-9a-fA-F]{2})/.test(query)) {
        return false;
    }
    return query.split('&').every((pair) => {
        const eq = pair.indexOf('=');
        if (eq <= 0) {
            return false;
        }
        const key = pair.slice(0, eq);
        const paramValue = pair.slice(eq + 1);
        return /^[A-Za-z0-9_-]+$/.test(key) && /^[A-Za-z0-9._~%+\/=-]*$/.test(paramValue);
    });
};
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
const normalizeServerIssuedDirectPath = (value) => {
    if (typeof value !== 'string' || value.length < 2 || value.length > exports.MAX_MEDIA_LOCATOR_LENGTH || CONTROL_OR_SPACE.test(value) || value.includes('#') || value.includes('\\')) {
        return undefined;
    }
    let locator = value;
    if (!locator.startsWith('/')) {
        if (!(0, exports.isValidMediaDownloadUrl)(locator)) {
            return undefined;
        }
        const parsed = new URL(locator);
        locator = `${parsed.pathname}${parsed.search}`;
    }
    const queryStart = locator.indexOf('?');
    const pathname = queryStart === -1 ? locator : locator.slice(0, queryStart);
    const query = queryStart === -1 ? '' : locator.slice(queryStart + 1);
    if (!(0, exports.isValidMediaDirectPath)(pathname)) {
        return undefined;
    }
    if (queryStart === -1) {
        return pathname;
    }
    return isValidMediaQuery(query) ? locator : undefined;
};
exports.normalizeServerIssuedDirectPath = normalizeServerIssuedDirectPath;
const isValidServerIssuedDirectPath = (value) => (0, exports.normalizeServerIssuedDirectPath)(value) !== undefined;
exports.isValidServerIssuedDirectPath = isValidServerIssuedDirectPath;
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
    if (typeof value !== 'string' || value.length === 0 || value.length > exports.MAX_MEDIA_LOCATOR_LENGTH || CONTROL_OR_SPACE.test(value)) {
        return false;
    }
    try {
        const parsed = new URL(value);
        // HB-878 addendum 12: a non-default port or embedded
        // userinfo is outside the allowlist even on an
        // allowlisted host (the URL parser normalises the
        // default https port away, so any surviving port is
        // non-default).
        // HB-1021 addendum 2: the pathname must name a blob
        // under the same locator rule the directPath branch
        // enforces — a root (or empty-segment) pathname
        // passed here, earned a ready verdict from the
        // inspector, and was fetched whole as media.
        return (parsed.protocol === 'https:' &&
            parsed.port.length === 0 &&
            parsed.username.length === 0 &&
            parsed.password.length === 0 &&
            // HB-878 addendum 35 (fix1737): a fragment is
            // refused like the port and userinfo — it rode
            // verbatim into outgoing protos and the fetch
            // while every other locator component was
            // judged.
            parsed.hash.length === 0 &&
            (0, exports.isAllowedMediaHost)(parsed.hostname) &&
            (0, exports.isValidMediaDirectPath)(parsed.pathname) &&
            // fix2081 (HB-878 addendum 39): the query takes
            // the same shape verdict as a server-issued
            // directPath's auth query — '?oh=%2e%2e%2fsecret',
            // '?x=1?y=2', '?justkey' and '?=value' all read
            // valid and fetched verbatim. Judged on the raw
            // spelling, so a trailing bare '?' refuses too.
            (value.indexOf('?') === -1 || isValidMediaQuery(value.slice(value.indexOf('?') + 1))));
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
    // HB-982 addendum 42: a hostname longer than the DNS maximum
    // (253 chars) is not a hostname — a 100.013-char "hostname"
    // was accepted and interpolated into fetch URLs whole.
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 253 || CONTROL_OR_SPACE.test(raw)) {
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
        // fix2080 (HB-878 addendum 38): the plain-hostname
        // gate judges labels too — '.evil.example' used to
        // construct cleanly as a custom upload host, so the
        // upload auth would be sent to that name.
        !isValidHostnameLabels(parsed.hostname) ||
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
const trueByteLength = (value) => {
    // HB-1004 addendum 144: the intrinsic getter throws on a
    // Proxy-wrapped view; report -1 so every exact-length gate
    // refuses it structurally instead of escaping raw.
    try {
        return typedArrayLengthGetter === undefined ? value.length : typedArrayLengthGetter.call(value);
    }
    catch {
        return -1;
    }
};
// HB-1004 addenda 212/217/234/236: the shape probes themselves
// throw on a revoked proxy — a value that cannot answer its own
// shape is simply not that shape, so the caller's structured
// verdict speaks instead of the raw TypeError.
const isBytes = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
const isKernelError = (value) => {
    try {
        return value instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
// HB-1004 addenda 218/235: typeof answers 'function' for a
// revoked callable, yet every call throws — a dead port must
// fail the construction verdict, not the first use.
const isLiveCallable = (value) => {
    try {
        Object.getPrototypeOf(value);
        return true;
    }
    catch {
        return false;
    }
};
const isArrayBufferValue = (value) => {
    try {
        return value instanceof ArrayBuffer;
    }
    catch {
        return false;
    }
};
const isErrorValue = (value) => {
    try {
        return value instanceof Error;
    }
    catch {
        return false;
    }
};
const resolveUploadMediaKey = (provided) => {
    if (provided === undefined) {
        return new Uint8Array((0, node_crypto_1.randomBytes)(32));
    }
    if (!isBytes(provided) || trueByteLength(provided) !== 32) {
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
/** HB-982 addendum 57: host entries examined per sanitise/refresh pass — the host cap counts valid unique hostnames, so empty/duplicate entries ahead of a valid one no longer spend it; this separate budget keeps the scan bounded. */
const MAX_MEDIA_HOST_EXAMINE = 8192;
const sanitizeCustomUploadHosts = (value) => {
    // HB-975 addendum 20: a present-but-non-array host list is a
    // host config mistake — it silently became "no custom hosts"
    // and uploads went to hosts the caller never configured.
    if (value === undefined) {
        return [];
    }
    // HB-1004 addendum 166: Array.isArray itself throws on a
    // revoked proxy — the shape probe is guarded like the walk.
    let valueIsArray;
    try {
        valueIsArray = Array.isArray(value);
    }
    catch {
        throw new errors_js_1.KernelError('service/invalid-request', 'customUploadHosts could not be read', {});
    }
    if (!valueIsArray) {
        throw new errors_js_1.KernelError('service/invalid-request', 'customUploadHosts must be an array of hostnames when supplied', {});
    }
    // fix2286 (HB-878 addendum 44): a host array carrying a
    // definitive refusal field states its own failure — the
    // lawful hosts beside it must not enter the upload
    // rotation, the same invalid-request verdict an
    // error-only list already earns.
    if (hasDefinitiveRefusal(value)) {
        throw new errors_js_1.KernelError('service/invalid-request', 'customUploadHosts carried a definitive refusal', {});
    }
    // HB-982 addendum 57: the cap counts entries that pass the
    // filter/dedupe — scanning only the first 256 raw entries let
    // 256 empty (or duplicate) hosts shadow a valid custom host
    // behind them.
    // HB-1004 addendum 166: the walk itself is guarded — an
    // element getter (or a lying iterator) threw raw out of
    // the MediaService constructor instead of this verdict.
    // HB-975 addendum 57: a string entry that is not a plain
    // hostname (URL metacharacters, overlong) used to be
    // dropped silently by the upload-time parse, so the
    // caller believed a host was in rotation that never
    // fetched — the same silent-config-loss the non-string
    // refusal above exists to prevent. A non-empty entry
    // must survive the plain-hostname parse here, at
    // construction; empty and duplicate entries keep their
    // established skip.
    const seen = new Set();
    const hosts = [];
    let examined = 0;
    let stoppedAtCap = false;
    try {
        // HB-676 addendum 111: the list length is pinned
        // and judged before the walk — a length trap
        // answering a non-number made the iterator read
        // the list as empty, so a bad entry rode past
        // construction unjudged and the named hosts
        // silently vanished.
        const pinnedLength = value.length;
        if (!Number.isSafeInteger(pinnedLength) || pinnedLength < 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'customUploadHosts carried an unreadable length', {});
        }
        for (const entry of value) {
            examined += 1;
            if (examined > MAX_MEDIA_HOST_EXAMINE || hosts.length >= MAX_MEDIA_HOSTS) {
                stoppedAtCap = true;
                break;
            }
            if (typeof entry !== 'string') {
                // HB-975 addendum 20: a non-string entry vanished
                // silently; the caller believed every listed host
                // was in rotation.
                throw new errors_js_1.KernelError('service/invalid-request', 'customUploadHosts entries must be hostname strings', {});
            }
            const trimmed = entry.trim();
            if (trimmed.length === 0) {
                continue;
            }
            const hostname = plainHostnameOrUndefined(trimmed);
            if (hostname === undefined) {
                throw new errors_js_1.KernelError('service/invalid-request', 'customUploadHosts entries must be plain hostname strings', {});
            }
            if (seen.has(hostname)) {
                continue;
            }
            seen.add(hostname);
            hosts.push(hostname);
        }
        // HB-676 addendum 111: a walk that ended without
        // reaching a cap must account for the pinned
        // length — an iterator yielding fewer entries
        // than the length promised dropped the rest
        // unjudged.
        if (!stoppedAtCap && examined !== pinnedLength) {
            throw new errors_js_1.KernelError('service/invalid-request', 'customUploadHosts could not be read', {});
        }
    }
    catch (error) {
        if (isKernelError(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('service/invalid-request', 'customUploadHosts could not be read', {});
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
        const parsed = plainHostnameOrUndefined(entry.hostname);
        // HB-796 addendum 1: the placeholder host folds to
        // the default host here, where the failover host
        // list is built — resolveDownloadUrl folded it
        // only for its own single-attempt url, which the
        // failover path discards, so a placeholder-only
        // connection fetched the unresolvable placeholder
        // verbatim and failed outright.
        const hostname = parsed === PLACEHOLDER_MEDIA_HOST ? exports.DEFAULT_MEDIA_HOST : parsed;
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
    // HB-796 addendum 2: the lookup follows the folded
    // name — a limit advertised by the placeholder host
    // binds the default host it folds to, on both the
    // upload and download paths.
    // HB-796 addendum 3 (fix1953): several entries can fold
    // to the same hostname (the placeholder and the default
    // it folds to are distinct advertisements) — the first
    // folded match used to shadow a later entry's limit
    // when it advertised none, so the smallest usable limit
    // among every folded entry binds.
    let advertised;
    for (const entry of hosts ?? []) {
        const parsed = plainHostnameOrUndefined(entry.hostname);
        if ((parsed === PLACEHOLDER_MEDIA_HOST ? exports.DEFAULT_MEDIA_HOST : parsed) !== hostname) {
            continue;
        }
        const limit = entry.maxContentLengthBytes;
        if (limit !== undefined && Number.isInteger(limit) && limit > 0 && (advertised === undefined || limit < advertised)) {
            advertised = limit;
        }
    }
    return advertised;
};
/**
 * Whether a failed download attempt is a property of the host (worth
 * failing over to the next one) rather than of the blob or the
 * request: an HTTP failure, a fetch-level timeout, or a raw fetch
 * rejection. Structured content errors (oversize, MAC, decrypt,
 * invalid request) never fail over.
 */
const isDownloadFailoverError = (error) => {
    if (!(isKernelError(error))) {
        return true;
    }
    return error.code === 'service/download-failed' || error.code === 'service/media-timeout';
};
const MAX_HOST_FAILURE_SUMMARIES = 8;
const summarizeHostFailure = (host, error) => {
    if (isKernelError(error)) {
        const status = error.context?.status;
        return {
            host,
            code: error.code,
            ...(typeof status === 'number' && Number.isSafeInteger(status) ? { status } : {})
        };
    }
    return { host, code: 'service/fetch-failed' };
};
const recordHostFailure = (failures, host, error) => {
    if (failures.length < MAX_HOST_FAILURE_SUMMARIES) {
        failures.push(summarizeHostFailure(host, error));
    }
};
const withHostFailures = (error, failures) => failures.length === 0 ? error : new errors_js_1.KernelError(error.code, error.message, { ...error.context, failures });
/**
 * The limit an oversize verdict was charged against, when the
 * error carries it (HB-876 addendum 2): fetchDownloadBytes
 * records the attempt's limit — the serving host's advertised
 * limit, or the caller's cap when it advertised none — in the
 * error context. A non-numeric or non-positive limit is not a
 * verdict limit; the caller falls back to the requested host.
 */
const mediaTooLargeLimit = (error) => {
    if (!(isKernelError(error)) || error.code !== 'service/media-too-large') {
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
    // HB-877 addendum 11: Number() accepted shapes no header
    // grammar allows — '' and '  ' became a total of 0 (every
    // body then "exceeded" it), '0x18' and '2.4e1' became 24.
    // Only a plain decimal digit run is a reported length.
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) {
        return undefined;
    }
    const value = Number(trimmed);
    return Number.isSafeInteger(value) ? value : undefined;
};
/** Parse a content-range header into its start/end/total triple; unreported when absent or malformed. */
const parseContentRange = (range) => {
    if (typeof range !== 'string') {
        return undefined;
    }
    const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(range.trim());
    if (!match) {
        return undefined;
    }
    // HB-877 addendum 12: the numeric domain is bound — a
    // 400-digit total parsed to Infinity and a total past
    // 2^53 lost precision, so a complete body was judged
    // truncated and resumed into a download failure. Only
    // safe integers in range order describe a range.
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) {
        return undefined;
    }
    // HB-877 addendum 16: `bytes a-b/*` is the RFC 9110
    // shape for a total the server does not know — the
    // segment stands on its own start/end exactly like
    // the out-of-domain total below, completeness is
    // the hash's to judge, and the download resumes
    // past the segment until the host answers 416.
    if (match[3] === '*') {
        return { start, end, total: end + 1, fabricatedTotal: true, starTotal: true };
    }
    const total = Number(match[3]);
    if (!Number.isSafeInteger(total)) {
        // HB-877 addendum 12: an out-of-domain total (400
        // digits, past 2^53) is no usable total, but the
        // segment bounds are — the segment stands on its
        // own start/end and the hash decides completeness,
        // instead of the whole reply reading unparseable.
        // HB-877 addendum 14: the substituted end+1 is a
        // fabrication, not a total — it is marked as one,
        // so it never establishes completeness: the blob
        // the host claimed is larger than the segment, and
        // only the hash can tell a whole blob from a
        // truncated one (see fetchDownload).
        return BigInt(match[3]) > BigInt(end) ? { start, end, total: end + 1, fabricatedTotal: true } : undefined;
    }
    // A total at or below the segment end still parses: the
    // resume gate refuses it against the bytes already held
    // with the held/total verdict (HB-877 addendum 1).
    return { start, end, total };
};
/**
 * The total blob length a ranged (206) response describes: the
 * total in its content-range header when present, else the range
 * start plus its content-length. Unreported when neither parses.
 */
const parseRangedTotal = (rangeHeader, lengthHeader, rangeStart) => {
    const range = parseContentRange(rangeHeader);
    if (range) {
        // HB-877 addendum 14: a fabricated total reports
        // no total — the segment's own bounds stand, but
        // completeness is unproven until the hash judges.
        return range.fabricatedTotal === true ? undefined : range.total;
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
    return (isBytes(plain) &&
        isBytes(enc) &&
        trueByteLength(plain) === 32 &&
        trueByteLength(enc) === 32 &&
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
/**
 * The SHA-256 of the encrypted blob a media key and type
 * deterministically produce from these plaintext bytes
 * (HB-957 addendum 4): the descriptor guards on the
 * sticker surfaces verify a port's fileEncSha256 against
 * it, so a descriptor naming another blob's encrypted
 * hash is refused before its proto (or cache entry) is
 * minted instead of failing every recipient's download.
 */
const computeMediaEncSha256 = (mediaKey, mediaType, plaintext) => {
    // HB-957 addendum 5: the exported helper takes the same
    // input gate its upload/download siblings enforce — a
    // prototype-inherited media type hashed under a garbage
    // info string, a short or string key minted a hash for a
    // blob no download could ever open, a string plaintext
    // hashed its utf8 bytes silently, and null escaped as a
    // raw TypeError with no code.
    if (!isBytes(mediaKey) || trueByteLength(mediaKey) !== 32) {
        throw new errors_js_1.KernelError('service/invalid-request', 'computeMediaEncSha256 requires a 32-byte media key', {});
    }
    if (typeof mediaType !== 'string' || !Object.prototype.hasOwnProperty.call(HKDF_INFO, mediaType)) {
        // HB-982 addendum 180: the rejected type echoes
        // capped — a 100k-char value rode whole into the
        // message and the context.
        const echoedType = (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(mediaType), 512);
        throw new errors_js_1.KernelError('service/invalid-request', `computeMediaEncSha256 has no recorded keys for media type "${echoedType}"`, {
            mediaType: echoedType
        });
    }
    if (!isBytes(plaintext) || trueByteLength(plaintext) <= 0) {
        throw new errors_js_1.KernelError('service/invalid-request', 'computeMediaEncSha256 requires non-empty plaintext bytes', {});
    }
    // fix2233 (HB-957 addendum 16): a media key or plaintext
    // carrying a definitive refusal field states its own
    // failure — no descriptor hash is minted from material
    // the caller declared failed, the same invalid-request
    // verdict an error-only input already earns.
    if (hasDefinitiveRefusal(mediaKey) || hasDefinitiveRefusal(plaintext)) {
        throw new errors_js_1.KernelError('service/invalid-request', 'computeMediaEncSha256 input carried a definitive refusal', {});
    }
    // fix2083 (HB-957 addendum 11): the plaintext length is
    // capped before the copy/encrypt/hash, at the upload
    // ceiling — this exported helper was the one media
    // surface with no byte bound, so an oversize plaintext
    // was encrypted and hashed whole in one synchronous call
    // where the upload surface refuses past its cap before
    // any work.
    if (trueByteLength(plaintext) > MAX_UPLOAD_BYTES_CAP) {
        throw new errors_js_1.KernelError('service/invalid-request', `computeMediaEncSha256 plaintext exceeds the limit of ${MAX_UPLOAD_BYTES_CAP} bytes`, {
            limit: MAX_UPLOAD_BYTES_CAP
        });
    }
    return new Uint8Array((0, node_crypto_1.createHash)('sha256').update(encryptMedia(new Uint8Array(plaintext), deriveMediaKeys(new Uint8Array(mediaKey), mediaType))).digest());
};
exports.computeMediaEncSha256 = computeMediaEncSha256;
/**
 * HB-729 addendum 18: a typo'd option key on the media
 * surfaces was silently dropped — a `maxDownloadByte`
 * cap never reached the HB-747 validator and the
 * download failed open at the 256 MiB default, a
 * `newletter` upload took the regular path. Keys outside
 * the recorded set refuse at the boundary, the
 * rejectUnknownThemeKeys discipline.
 */
const rejectUnknownMediaKeys = (record, known, what) => {
    let keys;
    try {
        keys = Object.keys(record);
    }
    catch {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} could not be read`, {});
    }
    for (const key of keys) {
        if (!known.has(key)) {
            // HB-982 addendum 180: the unrecognised key
            // echoes capped at 512 well-formed code
            // units, in the message and the context.
            const echoedKey = (0, safe_render_js_1.sliceWellFormed)(key, 512);
            throw new errors_js_1.KernelError('service/invalid-request', `${what} received an unrecognised key: ${echoedKey}`, { key: echoedKey });
        }
    }
};
const MEDIA_SERVICE_OPTION_KEYS = new Set(['fetch', 'now', 'maxDownloadBytes', 'maxUploadBytes', 'timeoutMs', 'customUploadHosts']);
// fix2056 (HB-982 addendum 234): a rejected numeric option
// echoes capped at 512 in the error context — a megabyte
// string as the option value rode whole into the context
// the host logs. A numeric value still echoes as itself.
const echoNumericOption = (value) => typeof value === 'number' ? value : (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(value), 512);
const UPLOAD_MEDIA_OPTION_KEYS = new Set(['mediaType', 'mediaKey', 'newsletter']);
const DOWNLOAD_REQUEST_KEYS = new Set(['url', 'directPath', 'mediaKey', 'mediaType', 'mediaHost', 'allowedMediaHosts', 'fileSha256', 'fileEncSha256']);
const decryptMedia = (blob, keys) => {
    // HB-1004 addendum 93: slice by the intrinsic length — a
    // shadowed claim mis-sliced the MAC boundary.
    const blobLength = trueByteLength(blob);
    if (blobLength <= MAC_LENGTH) {
        throw new errors_js_1.KernelError('service/invalid-response', 'media blob is too short to carry a MAC', {});
    }
    const ciphertext = blob.subarray(0, blobLength - MAC_LENGTH);
    const mac = blob.subarray(blobLength - MAC_LENGTH, blobLength);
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
/**
 * HB-974 addendum 18: a fetch outcome is usable only inside
 * its domain — ok a boolean, status an integer HTTP code,
 * and a true ok only on a 2xx status. An ok:true answer
 * with status 404 (or 999) used to be accepted as a
 * successful transfer of an error body. A false ok stays
 * usable at any status: the download path judges a 206 by
 * its range, not by ok.
 */
const isUsableResponseOutcome = (ok, status) => typeof ok === 'boolean' &&
    typeof status === 'number' &&
    Number.isSafeInteger(status) &&
    status >= 100 &&
    status <= 599 &&
    (ok !== true || (status >= 200 && status <= 299));
// fix2150 (HB-878 addendum 41) + fix2185 (HB-609
// addendum 164) + fix2186 (HB-974 addendum 88): a record
// carrying a definitive refusal field — acknowledged:false
// or a present, non-empty error/errors — states its own
// failure, so lawful material riding beside it (a locator,
// an auth, a host, an ok/status pair) must not be read as
// success. This is the ack judgement of fix2136/2137/2140
// applied to the media surfaces. A throwing accessor is
// unreadable, hence refused, never a raw escape.
const hasDefinitiveRefusal = (value) => {
    try {
        // fix2285 (HB-975 addendum 100): a port function is a
        // record for this judgement too — a query/emit/fetch/
        // now function carrying the field states its own
        // failure exactly as a port/bus record does.
        if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
            return false;
        }
        const record = value;
        if (record['acknowledged'] === false) {
            return true;
        }
        const error = record['error'];
        if (Boolean(error) && !(isArrayValue(error) && error.length === 0)) {
            return true;
        }
        const errors = record['errors'];
        return Boolean(errors) && !(isArrayValue(errors) && errors.length === 0);
    }
    catch {
        return true;
    }
};
// fix2238 (HB-609 addendum 165): the same judgement over a
// node's attrs record, where the auth/hostname material
// actually rides — a refusal field there states the
// reading failed however lawful the sibling attrs look.
// An unreadable attrs record is refused, never a raw
// escape.
const hasDefinitiveRefusalAttrs = (node) => {
    try {
        return hasDefinitiveRefusal(node.attrs);
    }
    catch {
        return true;
    }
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
            // HB-676 addendum 57: settle whatever then() returns
            // as well as the cancel result itself.
            (0, thenable_js_1.settleThenable)(body.cancel());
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
    maxUploadBytes;
    timeoutMs;
    customUploadHosts;
    cachedConn;
    /** HB-698 addendum 34: the dispose latch and its generation — dispose used to only clear the cache, so a post-dispose call ran in full and re-filled it. The generation tells a stale in-flight operation (started before a dispose+restart) from a live one. */
    disposed = false;
    generation = 0;
    /**
     * HB-698 addendum 46: the generation's transfer
     * abort. dispose() used to leave in-flight media
     * transfers running — the body was read to its end
     * from a disposed service. Every fetch links its
     * timeout controller to this signal, so dispose
     * aborts the exchange (and its body read) at once;
     * a revive start replaces it.
     */
    transferAbort = new AbortController();
    /** HB-1080: the in-flight media_conn refresh concurrent callers share, and the sequence guard on cache writes — an older refresh finishing late used to overwrite a fresher cache with stale auth/hosts. */
    refreshInFlight;
    refreshSequence = 0;
    refreshWrittenSequence = 0;
    constructor(port, bus, options = {}) {
        this.port = port;
        this.bus = bus;
        // The port is dereferenced by every method through the iq
        // client, so a missing or malformed port is rejected here
        // with a structured error instead of surfacing as a raw
        // TypeError on the first call (HB-777).
        // HB-975 addendum 26: an array is not a port, a bus, or an
        // options record.
        // HB-1004 addendum 152: the port/bus shape reads are
        // guarded — a Proxy port whose query getter throws (or a
        // bus whose emit getter throws) escaped raw from the
        // constructor instead of these verdicts (the options
        // reads below have been guarded since addendum 124).
        let portUsable = false;
        try {
            // HB-1004 addendum 235: the query port is judged
            // live at construction — a revoked callable
            // answered typeof 'function' here and then threw
            // raw out of the first media_conn refresh.
            const query = port ? port.query : undefined;
            // fix2285 (HB-975 addendum 100): a port record or
            // its query function carrying a definitive refusal
            // field states its own failure — lawful wiring
            // beside it must not construct, the same
            // invalid-request verdict an error-only port earns.
            portUsable =
                !!port &&
                    !isArrayValue(port) &&
                    !hasDefinitiveRefusal(port) &&
                    typeof query === 'function' &&
                    isLiveCallable(query) &&
                    !hasDefinitiveRefusal(query);
        }
        catch {
            portUsable = false;
        }
        if (!portUsable) {
            throw new errors_js_1.KernelError('service/invalid-request', 'MediaService requires a session port with a query method', {});
        }
        let busUsable = bus === undefined;
        if (!busUsable) {
            try {
                const emit = bus.emit;
                // fix2285 (HB-975 addendum 100): the bus record
                // and its emit function take the port judgement
                // above.
                busUsable =
                    typeof bus === 'object' &&
                        bus !== null &&
                        !isArrayValue(bus) &&
                        !hasDefinitiveRefusal(bus) &&
                        typeof emit === 'function' &&
                        isLiveCallable(emit) &&
                        !hasDefinitiveRefusal(emit);
            }
            catch {
                busUsable = false;
            }
        }
        if (!busUsable) {
            throw new errors_js_1.KernelError('service/invalid-request', 'MediaService bus must be an event bus with an emit() method', {});
        }
        // The default parameter only covers `undefined`: a null (or
        // otherwise non-object) options value would be dereferenced
        // below into a raw TypeError from a public constructor
        // (HB-769).
        if (options === null || typeof options !== 'object' || isArrayValue(options)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'MediaService options must be an object when supplied', {});
        }
        rejectUnknownMediaKeys(options, MEDIA_SERVICE_OPTION_KEYS, 'MediaService options');
        // HB-1004 addendum 17: snapshot every option exactly once,
        // then validate and store the snapshot. Validating
        // options.fetch and then re-reading it for the assignment
        // let a getter answer a function twice and a non-function
        // third, so construction passed and every download failed
        // as a fake host outage.
        // HB-1004 addendum 124: the snapshot reads are guarded — a
        // throwing options getter escaped raw from the constructor
        // instead of the structured invalid-request verdict.
        let fetchOption;
        let nowOption;
        let maxDownloadBytesOption;
        let maxUploadBytesOption;
        let timeoutMsOption;
        let customUploadHostsOption;
        try {
            fetchOption = options.fetch;
            nowOption = options.now;
            maxDownloadBytesOption = options.maxDownloadBytes;
            maxUploadBytesOption = options.maxUploadBytes;
            timeoutMsOption = options.timeoutMs;
            customUploadHostsOption = options.customUploadHosts;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'MediaService options could not be read', {});
        }
        this.iq = new iq_js_1.IqClient(port);
        // The injected fetch is validated like the injected clock
        // below (HB-676 addendum 12): a non-function fetch used to
        // be accepted here and then burn the whole attempt budget,
        // surfacing as misleading host-failure codes
        // ('service/download-failed' / 'service/upload-failed')
        // indistinguishable from a real outage.
        // fix2285 (HB-975 addendum 100): a fetch function
        // carrying a definitive refusal field is refused like
        // the port functions above, never bound.
        if (fetchOption !== undefined && (typeof fetchOption !== 'function' || !isLiveCallable(fetchOption) || hasDefinitiveRefusal(fetchOption))) {
            throw new errors_js_1.KernelError('service/invalid-request', 'MediaService fetch must be a function when supplied', {
                received: typeof fetchOption
            });
        }
        // HB-775 addendum 18 (fix1827): bind the host ports to
        // the options object that carried them — a method port
        // keeping state on `this` otherwise wrote onto this
        // service, where the host could never read it back.
        let boundFetch;
        try {
            boundFetch = fetchOption === undefined ? defaultFetch : fetchOption.bind(options);
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'MediaService fetch could not be bound to its options', {});
        }
        this.fetchFn = boundFetch;
        // The injected clock is validated like every other injected
        // function in this batch (HB-676 addendum 1): a non-function
        // `now` would otherwise escape refreshMediaConn/uploadMedia
        // as a raw TypeError with no code.
        // HB-1004 addendum 306: the clock takes the same live
        // verdict as fetch above — a revoked callable answered
        // typeof 'function' and only failed at first use.
        // fix2285 (HB-975 addendum 100): the clock function
        // takes the fetch judgement above.
        if (nowOption !== undefined && (typeof nowOption !== 'function' || !isLiveCallable(nowOption) || hasDefinitiveRefusal(nowOption))) {
            throw new errors_js_1.KernelError('service/invalid-request', 'MediaService now must be a function when supplied', {
                received: typeof nowOption
            });
        }
        let boundNow;
        try {
            boundNow = nowOption === undefined ? Date.now : nowOption.bind(options);
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'MediaService now could not be bound to its options', {});
        }
        this.now = boundNow;
        const configuredCap = maxDownloadBytesOption;
        // An invalid cap is a host misconfiguration of a security
        // bound: it is rejected with the same structured discipline
        // timeoutMs gets below, never silently replaced by the
        // default, which would fail open at 256 MiB (HB-747).
        if (configuredCap !== undefined && (!Number.isInteger(configuredCap) || configuredCap <= 0 || configuredCap > MAX_DOWNLOAD_BYTES_CAP)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'maxDownloadBytes must be a positive integer number of bytes within the download cap ceiling', {
                maxDownloadBytes: echoNumericOption(configuredCap)
            });
        }
        this.maxDownloadBytes = configuredCap ?? DEFAULT_MAX_DOWNLOAD_BYTES;
        // HB-982 addendum 109: the upload cap takes the
        // download cap's validation — an invalid bound is
        // a host misconfiguration of a security bound,
        // refused here, never silently defaulted.
        const configuredUploadCap = maxUploadBytesOption;
        if (configuredUploadCap !== undefined && (!Number.isInteger(configuredUploadCap) || configuredUploadCap <= 0 || configuredUploadCap > MAX_UPLOAD_BYTES_CAP)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'maxUploadBytes must be a positive integer number of bytes within the upload cap ceiling', {
                maxUploadBytes: echoNumericOption(configuredUploadCap)
            });
        }
        this.maxUploadBytes = configuredUploadCap ?? DEFAULT_MAX_UPLOAD_BYTES;
        const configuredTimeout = timeoutMsOption;
        if (configuredTimeout !== undefined && (!Number.isFinite(configuredTimeout) || configuredTimeout <= 0)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'timeoutMs must be a finite positive number of milliseconds', {
                timeoutMs: echoNumericOption(configuredTimeout)
            });
        }
        this.timeoutMs =
            configuredTimeout === undefined
                ? DEFAULT_MEDIA_TIMEOUT_MS
                : Math.max(1, Math.min(MAX_TIMER_MS, Math.round(configuredTimeout)));
        this.customUploadHosts = sanitizeCustomUploadHosts(customUploadHostsOption);
    }
    start() {
        // HB-698 addendum 40: start is idempotent on a live
        // service — a redundant start used to bump the
        // generation unconditionally and kill in-flight
        // operations with a disposed verdict from a service
        // that was never disposed. The generation rises
        // only on a revive after dispose (addendum 34).
        if (!this.disposed) {
            return;
        }
        this.disposed = false;
        this.generation += 1;
        // HB-698 addendum 46: the revived lifecycle gets a
        // fresh transfer abort — the disposed one's signal
        // stays aborted for the transfers it killed.
        this.transferAbort = new AbortController();
    }
    dispose() {
        this.disposed = true;
        this.generation += 1;
        this.cachedConn = undefined;
        this.refreshInFlight = undefined;
        // HB-698 addendum 46: abort every in-flight
        // transfer now, with the disposed verdict as the
        // abort reason so the transfer surfaces it
        // instead of the timeout verdict.
        this.transferAbort.abort(new errors_js_1.KernelError('service/disposed', 'the media service has been disposed', {}));
    }
    /** The verdict an aborted transfer surfaces: the disposed reason dispose() stamped, else the timeout verdict. */
    abortVerdict(signal) {
        const reason = signal.reason;
        return isKernelError(reason) && reason.code === 'service/disposed' ? reason : mediaTimeoutError(this.timeoutMs);
    }
    /** HB-698 addendum 34: refuse work from a disposed (or stale-generation) service with the structured disposed verdict, at entry and after every await that could have spanned a dispose. */
    assertNotDisposed(generation) {
        if (this.disposed || (generation !== undefined && generation !== this.generation)) {
            throw new errors_js_1.KernelError('service/disposed', 'the media service has been disposed', {});
        }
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
    async fetchWithTimeout(url, init, callerAllowedHosts, definitiveCode) {
        const controller = new AbortController();
        const timer = setTimeout(() => {
            controller.abort();
        }, this.timeoutMs);
        // HB-698 addendum 46: link the timeout controller
        // to the generation's transfer abort — dispose
        // aborts this exchange (headers and body alike)
        // with the disposed reason riding the signal.
        const generationSignal = this.transferAbort.signal;
        const onGenerationAbort = () => {
            controller.abort(generationSignal.reason);
        };
        if (generationSignal.aborted) {
            onGenerationAbort();
        }
        else {
            generationSignal.addEventListener('abort', onGenerationAbort, { once: true });
        }
        const finish = () => {
            clearTimeout(timer);
            generationSignal.removeEventListener('abort', onGenerationAbort);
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
                reject(this.abortVerdict(controller.signal));
            };
            if (controller.signal.aborted) {
                onAbort();
                return;
            }
            controller.signal.addEventListener('abort', onAbort, { once: true });
            // HB-676 addendum 115: the fetch call itself
            // is started under a guard — a port that
            // throws synchronously (instead of
            // rejecting) is a caller-side contract
            // breach, not a host outage, yet the raw
            // throw rode the rejection path and burned
            // the full retry/failover budget as one.
            // A synchronous throw takes the malformed-
            // response verdict at this boundary; an
            // abort keeps its timeout translation.
            let fetched;
            // fix2536/fix2537 (HB-974 addenda 90/91): the
            // response record was judged, the Promise
            // carrying it was not — a lawful response
            // inside a Promise carrying a definitive
            // refusal field read as a successful
            // transfer on both legs. The Promise is
            // judged before adoption; on settlement its
            // body is discarded unread and the leg's
            // failed-transfer verdict stands, exactly
            // as for a definitive response.
            let definitivePromise = false;
            try {
                // HB-1004 addendum 304: the fetch port
                // receives its own copy of the body on
                // every hop. The upload loop hands the
                // same hash-bound encrypted array to
                // each failover attempt (and a 307/308
                // replay re-sends it), so a port that
                // wrote into its body argument
                // corrupted every later attempt — the
                // next host stored a blob its own
                // fileEncSha256 refuted while the
                // upload still resolved as a success.
                const pending = this.fetchFn(target, {
                    ...requestInit,
                    ...(requestInit.body !== undefined ? { body: new Uint8Array(requestInit.body) } : {}),
                    signal: controller.signal
                });
                definitivePromise = hasDefinitiveRefusal(pending);
                fetched = (0, thenable_js_1.adoptThenable)(pending);
            }
            catch (error) {
                controller.signal.removeEventListener('abort', onAbort);
                reject(isKernelError(error) || (isErrorValue(error) && error.name === 'AbortError')
                    ? error
                    : new errors_js_1.KernelError('service/invalid-response', 'media fetch port threw synchronously instead of rejecting', {
                        reason: (0, errors_js_1.safeErrorMessage)(error)
                    }));
                return;
            }
            // HB-676 add. 15: adopt the return value with
            // Promise.resolve first — a fetch that returns a
            // plain (non-promise) response object used to throw
            // a raw TypeError on `.then`, which the upload and
            // download paths then reported as a host outage,
            // indistinguishable from a real network failure.
            // The ViewOnceDownloader port was hardened the same
            // way (HB-823 add. 1).
            fetched.then((value) => {
                controller.signal.removeEventListener('abort', onAbort);
                // HB-1010: a fetch that resolves after losing
                // the timeout race is discarded by the race —
                // its body must still be cancelled, or the
                // connection it holds is never released.
                // fix2536/fix2537: a definitive Promise's
                // body is discarded unread the same way,
                // once, before the verdict below.
                if (controller.signal.aborted || definitivePromise) {
                    discardBody(value);
                }
                if (definitivePromise) {
                    reject(new errors_js_1.KernelError(definitiveCode, 'media fetch Promise carried a definitive refusal', {}));
                    return;
                }
                resolve(value);
            }, (error) => {
                controller.signal.removeEventListener('abort', onAbort);
                // fix2536/fix2537: a definitive Promise
                // states its own failure however it
                // settles — the leg's verdict stands
                // over the rejection it carried.
                reject(definitivePromise
                    ? new errors_js_1.KernelError(definitiveCode, 'media fetch Promise carried a definitive refusal', {})
                    : error);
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
                // HB-676 addendum 52: a null (or non-object)
                // response from an injected fetch used to be
                // masked as a host outage downstream — the
                // upload path dereferenced it raw and the
                // download path burned resume attempts on it.
                // A malformed response is a structured refusal
                // at this one boundary instead.
                // HB-676 addendum 234 (fix2038): an array is
                // malformed here too — it used to pass this gate
                // and fail downstream as a host outage, burning
                // failover on a port answer outside its contract.
                if (response === null || typeof response !== 'object' || isArrayValue(response)) {
                    throw new errors_js_1.KernelError('service/invalid-response', 'media fetch response was malformed', {});
                }
                let redirect;
                try {
                    redirect = this.redirectTarget(response, currentUrl, currentInit, hop, callerAllowedHosts);
                    if (redirect === undefined) {
                        const finalUrl = this.assertFinalUrlAllowed(response, currentUrl, callerAllowedHosts);
                        // HB-876 addendum 4: when the fetch reports
                        // no response.url, the serving host is still
                        // known — it is the host of the last explicit
                        // hop fetched here (currentUrl, already
                        // allowlist-checked as a redirect target or
                        // as the original request). Handing that URL
                        // over as the snapshot keeps the download cap
                        // charged to the serving host instead of the
                        // first host the URL named.
                        return { response, finalUrl: finalUrl ?? currentUrl, signal: controller.signal, finish };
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
            if (controller.signal.aborted || (isErrorValue(error) && error.name === 'AbortError')) {
                throw this.abortVerdict(controller.signal);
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
    isMediaRedirectHost(hostname, callerAllowedHosts) {
        // HB-878 addendum 25: a custom upload host is a host
        // this service already fetches uploads from — its
        // redirect to itself (or between two configured
        // custom hosts) carries the same trust as the
        // initial fetch, yet it was refused and the upload
        // fell through to the media_conn hosts.
        // HB-878 addendum 36 (fix1762): a host the caller allowed
        // for this download (allowedMediaHosts) carries the same
        // trust on a redirect hop as on the first fetch — the
        // per-request set was never threaded into this judgement,
        // so a same-host (or second allowed-host) 302 was refused
        // although the fetch it redirected from was lawful.
        return ((0, exports.isAllowedMediaHost)(hostname) ||
            dedupHostnames(this.cachedConn).includes(hostname.toLowerCase()) ||
            this.customUploadHosts.includes(hostname.toLowerCase()) ||
            (callerAllowedHosts?.has(hostname.toLowerCase()) ?? false));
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
    redirectTarget(response, currentUrl, init, hop, callerAllowedHosts) {
        // HB-1004 addendum 45: snapshot the status once — re-reading
        // it for the 307/308 replay decision let a getter answer
        // 302 at the gate and 307 at the decision, replaying an
        // upload POST past the method-rewrite refusal below.
        // HB-676 addendum 48: the snapshot reads are guarded — a
        // throwing status/headers getter on an injected fetch
        // used to escape as that raw throw.
        let status;
        let location;
        try {
            const statusRaw = response.status;
            if (typeof statusRaw !== 'number' || !Number.isSafeInteger(statusRaw) || statusRaw < 100 || statusRaw > 599) {
                throw new errors_js_1.KernelError('service/download-failed', 'media fetch response carried no usable status', {});
            }
            status = statusRaw;
            if (!REDIRECT_STATUSES.has(status)) {
                return undefined;
            }
            const headers = response.headers;
            if (headers !== null && headers !== undefined) {
                const getHeader = headers.get;
                if (typeof getHeader !== 'function') {
                    throw new errors_js_1.KernelError('service/download-failed', 'media fetch response headers carry no get method', {});
                }
                location = getHeader.call(headers, 'location');
            }
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch response metadata could not be read', {});
        }
        if (typeof location !== 'string' || location.length === 0) {
            return undefined;
        }
        // HB-878 addendum 21: a redirect target is a locator
        // like any other — the 8192 cap every other locator
        // takes was never applied here, so a 100k Location
        // was fetched verbatim.
        if (location.length > exports.MAX_MEDIA_LOCATOR_LENGTH) {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch redirect location exceeded the locator cap', {});
        }
        // fix2124 (HB-878 addendum 40): a control or space in
        // the raw Location is refused before the URL parser
        // can normalise it away and fetch the rewritten
        // locator as if the server had issued it.
        if (CONTROL_OR_SPACE.test(location)) {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch redirect location carries a control or space', {});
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
        if (target.href.length > exports.MAX_MEDIA_LOCATOR_LENGTH) {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch redirect location exceeded the locator cap', {});
        }
        if (target.protocol !== 'https:' || !this.isMediaRedirectHost(target.hostname, callerAllowedHosts)) {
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
        // HB-878 addendum 12: embedded userinfo is refused
        // like the port — credentials in a redirect target
        // would ride into the follow-up fetch verbatim.
        if (target.username.length > 0 || target.password.length > 0) {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch redirect points at a URL carrying userinfo', {
                host: target.hostname
            });
        }
        // HB-878 addendum 35 (fix1737): a fragment-bearing
        // target is refused like the port and userinfo —
        // a fragment-only Location resolved to the current
        // url and was followed to the hop cap, burning the
        // download attempts on a target that names no new
        // blob.
        if (target.hash.length > 0) {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch redirect points at a URL carrying a fragment', {
                host: target.hostname
            });
        }
        // HB-1021 addendum 2: a redirect target whose
        // pathname names no blob is refused like the other
        // target facets — following it would fetch a root
        // body as the media.
        if (!(0, exports.isValidMediaDirectPath)(target.pathname)) {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch redirect points at a URL with no media locator path', {
                host: target.hostname
            });
        }
        // fix2124 (HB-878 addendum 40): the redirect query
        // takes the same judgement a server-issued
        // directPath query takes — a garbage query (encoded
        // separators, a second '?', malformed pairs) used to
        // be fetched verbatim behind a judged pathname.
        if ((0, exports.normalizeServerIssuedDirectPath)(`${target.pathname}${target.search}`) === undefined) {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch redirect points at a URL with a malformed locator query', {
                host: target.hostname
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
    assertFinalUrlAllowed(response, requestUrl, callerAllowedHosts) {
        // HB-1004 addendum 45: read response.url exactly once and
        // hand the snapshot to the caller — the download cap is
        // charged against this same value, so a getter flipping
        // the URL after this check cannot swap the serving host
        // (and its advertised limit) for another one.
        // HB-676 addendum 48: a throwing url getter is a
        // structured refusal, not that raw throw.
        let finalUrl;
        try {
            finalUrl = response.url;
        }
        catch {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch response metadata could not be read', {});
        }
        // HB-878 addendum 37 (fix2039): only an absent
        // (undefined) or empty url is no landing evidence —
        // a present non-string url is unreadable landing
        // metadata, refused like the throwing getter above
        // instead of discarded as absent, which waved an
        // internally-redirected download past the allowlist.
        if (finalUrl === undefined || finalUrl === '') {
            return undefined;
        }
        if (typeof finalUrl !== 'string') {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch response metadata could not be read', {});
        }
        // HB-878 addendum 22: a landing url is a locator like
        // the redirect targets redirectTarget caps — a 100k
        // landing on the same host was accepted whole and
        // charged against the download cap unchecked.
        if (finalUrl.length > exports.MAX_MEDIA_LOCATOR_LENGTH) {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch landed on a URL past the locator cap', {});
        }
        let parsed;
        let requested;
        try {
            parsed = new URL(finalUrl);
            requested = new URL(requestUrl);
        }
        catch {
            // HB-878 addendum 16: an unparseable landing URL
            // used to be returned as-is, so the scheme, port,
            // userinfo and host guards below never ran and the
            // download was accepted from an unjudged landing.
            // Unreadable landing metadata is a refusal, like
            // the unreadable url getter above.
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch landed on an unreadable URL', {});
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
        // HB-878 addendum 12: userinfo on the landing URL is
        // judged before the same-host return, like the port.
        if (parsed.username.length > 0 || parsed.password.length > 0) {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch landed on a URL carrying userinfo', {
                host: parsed.hostname
            });
        }
        // HB-878 addendum 35 (fix1737): a fragment on the
        // landing URL is judged before the same-host
        // return, like the port and userinfo.
        if (parsed.hash.length > 0) {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch landed on a URL carrying a fragment', {
                host: parsed.hostname
            });
        }
        // HB-1021 addendum 2: a landing pathname that names
        // no blob is refused like the other landing facets —
        // the body of a root landing is not the media the
        // locator named.
        if (!(0, exports.isValidMediaDirectPath)(parsed.pathname)) {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch landed on a URL with no media locator path', {
                host: parsed.hostname
            });
        }
        // fix2124 (HB-878 addendum 40): the landing query and
        // any raw control/space take the redirect target's
        // judgement, before the same-host return.
        if (CONTROL_OR_SPACE.test(finalUrl) || (0, exports.normalizeServerIssuedDirectPath)(`${parsed.pathname}${parsed.search}`) === undefined) {
            throw new errors_js_1.KernelError('service/download-failed', 'media fetch landed on a URL with a malformed locator query', {
                host: parsed.hostname
            });
        }
        if (parsed.hostname === requested.hostname) {
            return finalUrl;
        }
        if (!this.isMediaRedirectHost(parsed.hostname, callerAllowedHosts)) {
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
    // HB-1004 addendum 234: the result rides in a plain box all
    // the way to the caller — a promise cannot fulfil with an
    // already-revoked proxy (the resolution thenable check
    // rejects raw), so returning the bare value here would
    // reject before the caller's shape guard could judge it.
    async bodyWithTimeout(signal, operation) {
        if (signal.aborted) {
            throw this.abortVerdict(signal);
        }
        const boxed = await new Promise((resolve, reject) => {
            const onAbort = () => {
                // HB-698 addendum 46: a dispose abort stops
                // the body read here and surfaces the
                // disposed verdict, not the timeout one.
                reject(this.abortVerdict(signal));
            };
            signal.addEventListener('abort', onAbort, { once: true });
            // HB-676 addendum 19: adopt the return value with
            // Promise.resolve first, mirroring raceFetch (addendum
            // 15) — a body operation that returns a plain value
            // instead of a promise used to throw a raw TypeError on
            // `.then`, which the upload path then reported as a host
            // failure indistinguishable from a real outage and the
            // download path burned through its whole resume budget.
            // HB-1004 addendum 234: the fulfilment value rides in
            // a plain box — resolving a promise directly with a
            // revoked proxy answer rejects raw during the
            // thenable check, before the caller's shape guard can
            // judge it, and the download path read that raw
            // rejection as a mid-stream failure worth resuming.
            // A native promise fulfilment rides the box through
            // a plain .then — the handler receives even a
            // revoked-proxy value without a thenable check, so
            // the caller's shape guard judges it (addendum 234).
            // A foreign thenable is adopted instead: native
            // assimilation would discard whatever its then()
            // returns, orphaning a returned rejection
            // (HB-676 addendum 71).
            boxOperationResult(operation()).then((value) => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            }, (error) => {
                signal.removeEventListener('abort', onAbort);
                reject(signal.aborted ? this.abortVerdict(signal) : error);
            });
        });
        return boxed;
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
            const parsed = plainHostnameOrUndefined(raw);
            // HB-796 addendum 2: the placeholder host folds
            // to the default host here, as dedupHostnames
            // folds it for downloads — a placeholder-only
            // media_conn used to fail every upload attempt
            // against the unresolvable placeholder while
            // downloads on the same connection succeeded.
            const hostname = parsed === PLACEHOLDER_MEDIA_HOST ? exports.DEFAULT_MEDIA_HOST : parsed;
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
            // HB-974 addendum 36: a finite reading outside the
            // epoch-ms domain (1e21, a negative) is not a time
            // either — stamped verbatim it made the cache age
            // negative forever once the clock recovered. The
            // domain is the tree's 2100 ceiling; outside it the
            // wall clock answers, as for a non-finite reading.
            return Number.isFinite(value) && value >= 0 && value <= MAX_EPOCH_MS ? value : Date.now();
        }
        catch (error) {
            throw new errors_js_1.KernelError('service/clock-failed', 'the injected media clock threw when called', {
                reason: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
    }
    async refreshMediaConn(force = false) {
        // HB-698 addendum 34: a disposed service issues no
        // media_conn query and answers no cache.
        this.assertNotDisposed();
        const generation = this.generation;
        // HB-975 addendum 20: a truthy non-boolean force (the
        // string 'false') used to force a refresh the caller
        // meant to avoid.
        if (typeof force !== 'boolean') {
            throw new errors_js_1.KernelError('service/invalid-request', 'refreshMediaConn force must be a boolean when supplied', {});
        }
        // HB-974 addendum 36: a fetchedAt ahead of the
        // current reading (the clock stepped back inside
        // its domain) is stale, not fresh — a negative age
        // satisfied the freshness test for as long as the
        // step lasted.
        // HB-698 addendum 50: the cache is snapshotted
        // before the clock read and the generation
        // re-checked after it — the clock is host code,
        // and a dispose (or dispose+start cycle)
        // reentered from it cleared cachedConn mid-
        // expression, so the fetchedAt read escaped as a
        // raw TypeError instead of the disposed verdict.
        const cached = this.cachedConn;
        const cacheAgeMs = cached ? this.clockNow() - cached.fetchedAt : -1;
        this.assertNotDisposed(generation);
        if (!force && cached && cacheAgeMs >= 0 && cacheAgeMs < cached.ttlSeconds * 1000) {
            return snapshotMediaConn(cached);
        }
        // HB-1080: concurrent refreshes coalesce onto one
        // in-flight query — two refreshes used to issue two
        // media_conn IQs and the one finishing LAST won the
        // cache, so a refresh requested earlier (stale
        // snapshot) overwrote the fresher auth/hosts a
        // later-requested refresh had landed. Joiners share
        // the query; the sequence guard below keeps any
        // older result from writing over a newer one.
        const inFlight = this.refreshInFlight;
        if (inFlight !== undefined && inFlight.generation === generation) {
            return snapshotMediaConn(await inFlight.promise);
        }
        const sequence = ++this.refreshSequence;
        const promise = this.performRefresh(generation, sequence);
        this.refreshInFlight = { generation, sequence, promise };
        try {
            return snapshotMediaConn(await promise);
        }
        finally {
            if (this.refreshInFlight?.sequence === sequence) {
                this.refreshInFlight = undefined;
            }
        }
    }
    async performRefresh(generation, sequence) {
        // HB-676 addendum 134: the iq port's async rejection
        // is wrapped like its synchronous throw — a raw
        // rejection used to escape refreshMediaConn (and
        // uploadMedia's no-cache path) with no code. A
        // structured failure keeps its own code.
        let result;
        try {
            // HB-1043 addendum 30: the refresh await takes a
            // local bound — a host query ignoring timeoutMs
            // and never settling left the creator and every
            // joiner hanging past dispose. The query races
            // the service timeout and the generation's
            // transfer abort, so dispose settles it with
            // the disposed verdict and a stalled host with
            // the media-timeout verdict; the losing query's
            // late settlement is consumed by the race.
            const refreshSignal = this.transferAbort.signal;
            result = (await new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    // HB-698 addendum 54: the timeout settle
                    // releases the abort listener itself —
                    // deferring cleanup to the losing query's
                    // settlement left one listener on the
                    // generation signal per stalled refresh,
                    // without bound (the fetchWithTimeout
                    // finish() discipline).
                    refreshSignal.removeEventListener('abort', onAbort);
                    reject(mediaTimeoutError(this.timeoutMs));
                }, this.timeoutMs);
                const onAbort = () => {
                    clearTimeout(timer);
                    reject(this.abortVerdict(refreshSignal));
                };
                if (refreshSignal.aborted) {
                    onAbort();
                    return;
                }
                refreshSignal.addEventListener('abort', onAbort, { once: true });
                boxOperationResult(this.iq.queryIq({
                    to: iq_js_1.SERVER_JID,
                    xmlns: 'w:m',
                    type: 'set',
                    timeoutMs: this.timeoutMs,
                    child: { tag: 'media_conn', attrs: {} }
                })).then((value) => {
                    clearTimeout(timer);
                    refreshSignal.removeEventListener('abort', onAbort);
                    resolve(value);
                }, (error) => {
                    clearTimeout(timer);
                    refreshSignal.removeEventListener('abort', onAbort);
                    reject(refreshSignal.aborted ? this.abortVerdict(refreshSignal) : error);
                });
            })).value;
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            const reason = (0, errors_js_1.safeErrorMessage)(error);
            throw new errors_js_1.KernelError('iq/query-failed', reason ? `media_conn query failed: ${reason}` : 'media_conn query failed', {
                reason
            });
        }
        // HB-698 addendum 34: a dispose landing during the
        // query stops the refresh here — the cache dispose
        // cleared must not be re-filled by a dead generation.
        this.assertNotDisposed(generation);
        // fix2185 (HB-609 addendum 164): a result record (or
        // its content array) carrying a definitive refusal
        // field states the refresh failed — no candidate
        // under it may install auth/hosts into the cache.
        // fix2238 (HB-609 addendum 165): its attrs record is
        // judged the same way.
        let resultContent;
        try {
            resultContent = result.content;
        }
        catch {
            resultContent = undefined;
        }
        if (hasDefinitiveRefusal(result) || hasDefinitiveRefusal(resultContent) || hasDefinitiveRefusalAttrs(result)) {
            throw new errors_js_1.KernelError('service/invalid-response', 'media_conn response carried a definitive refusal', {});
        }
        // HB-609 addendum 55: the first media_conn child used
        // to win outright — a malformed first child (no auth,
        // no usable host) failed the refresh while a valid
        // second child sat behind it. Candidates are tried in
        // order and the first one passing auth + host wins;
        // the refusal names what no candidate supplied.
        let connNode;
        let auth;
        let hosts = [];
        let sawAuth = false;
        let candidatesExamined = 0;
        // HB-982 addendum 209 (fix1795): one examined budget for
        // the whole refresh — candidates and the hosts scanned
        // under each. Resetting the host budget per candidate
        // multiplied the scan (8192 candidates x 8192 hosts);
        // host reads now spend from this same counter.
        let examinedTotal = 0;
        for (const { tag: connTag, node: candidate } of (0, iq_js_1.iterateChildren)(result)) {
            // HB-982 addendum 101: the examined budget counts
            // every child walked, matching or not — counting
            // only media_conn children let a result padded
            // with non-matching children be scanned whole
            // before the valid candidate was reached.
            candidatesExamined += 1;
            examinedTotal += 1;
            if (candidatesExamined > MAX_MEDIA_HOST_EXAMINE || examinedTotal > MAX_MEDIA_HOST_EXAMINE) {
                break;
            }
            if (connTag !== 'media_conn') {
                continue;
            }
            // fix2185 (HB-609 addendum 164): a candidate (or
            // its content array) carrying a definitive
            // refusal field falls like a candidate with no
            // readable auth — its auth/hosts never install.
            // fix2238 (HB-609 addendum 165): its attrs record
            // (the auth's own record) is judged the same way.
            let candidateContent;
            try {
                candidateContent = candidate.content;
            }
            catch {
                candidateContent = undefined;
            }
            if (hasDefinitiveRefusal(candidate) || hasDefinitiveRefusal(candidateContent) || hasDefinitiveRefusalAttrs(candidate)) {
                continue;
            }
            const candidateAuth = (0, iq_js_1.attrOf)(candidate, 'auth');
            // HB-1021: a whitespace-only auth is an absent auth.
            // HB-1018 addendum 25: whitespace/control anywhere in the
            // auth is refused, not encoded into the upload url.
            // HB-982 addendum 42: the auth is length-capped too — a
            // 1.000.000-char auth was cached and sent on every upload.
            if (!candidateAuth || candidateAuth.length > 4096 || CONTROL_OR_SPACE.test(candidateAuth)) {
                continue;
            }
            sawAuth = true;
            // HB-982 addendum 11: cap the advertised hosts before
            // mapping/retaining them in the cache snapshot.
            // HB-1004 addendum 61: each attr is read exactly once —
            // re-reading maxContentLengthBytes let a getter answer
            // one limit to the presence check and another to the
            // sanitiser.
            // HB-982 addendum 42: the host cap counts entries that
            // pass the plain-hostname parse, deduplicated (first
            // advertisement wins, the advertisedLimitIn reading) —
            // slicing the raw scan first let 256 empty hostnames
            // shadow the one usable host behind them. A separate
            // examined budget bounds the scan.
            const candidateHosts = [];
            const seenHosts = new Map();
            for (const { tag: hostTag, node: entry } of (0, iq_js_1.iterateChildren)(candidate)) {
                // HB-982 addendum 101: every child walked
                // spends the host examined budget, as on the
                // candidate scan above.
                examinedTotal += 1;
                if (examinedTotal > MAX_MEDIA_HOST_EXAMINE || candidateHosts.length >= MAX_MEDIA_HOSTS) {
                    // HB-795 addendum 133 (fix1830): the host cap
                    // stops NEW hosts, but a duplicate already
                    // listed may still complete its limit below
                    // while budget remains.
                    if (examinedTotal > MAX_MEDIA_HOST_EXAMINE) {
                        break;
                    }
                }
                if (hostTag !== 'host') {
                    continue;
                }
                // fix2185 (HB-609 addendum 164): a host child
                // carrying a definitive refusal field falls
                // like an unreadable hostname — it never joins
                // the cached allowlist. fix2238 (HB-609
                // addendum 165): its attrs record (the
                // hostname's own record) is judged the same.
                if (hasDefinitiveRefusal(entry) || hasDefinitiveRefusalAttrs(entry)) {
                    continue;
                }
                const hostname = plainHostnameOrUndefined((0, iq_js_1.attrOf)(entry, 'hostname') ?? '');
                if (hostname === undefined) {
                    continue;
                }
                const maxContentLengthBytes = (0, iq_js_1.attrOf)(entry, 'maxContentLengthBytes');
                const advertisedLimit = maxContentLengthBytes !== undefined ? (0, iq_js_1.sanitizeInt)(maxContentLengthBytes, 0) : undefined;
                const kept = seenHosts.get(hostname);
                if (kept !== undefined) {
                    // HB-795 addendum 133 (fix1830): a duplicate
                    // advertisement completes the limit the first
                    // entry left unstated (the smallest advertised
                    // limit wins) instead of being dropped whole —
                    // the sparse first entry used to shadow the
                    // limit, so an oversize upload was fetched to
                    // a host that had advertised it would refuse.
                    if (advertisedLimit !== undefined &&
                        advertisedLimit > 0 &&
                        (kept.maxContentLengthBytes === undefined ||
                            kept.maxContentLengthBytes <= 0 ||
                            advertisedLimit < kept.maxContentLengthBytes)) {
                        kept.maxContentLengthBytes = advertisedLimit;
                    }
                    continue;
                }
                if (candidateHosts.length >= MAX_MEDIA_HOSTS) {
                    continue;
                }
                const hostEntry = {
                    hostname,
                    ...(advertisedLimit !== undefined ? { maxContentLengthBytes: advertisedLimit } : {})
                };
                seenHosts.set(hostname, hostEntry);
                candidateHosts.push(hostEntry);
            }
            if (candidateHosts.length === 0) {
                continue;
            }
            connNode = candidate;
            auth = candidateAuth;
            hosts = candidateHosts;
            break;
        }
        if (connNode === undefined || auth === undefined) {
            throw new errors_js_1.KernelError('service/invalid-response', sawAuth
                ? 'media_conn response carried no usable host'
                : 'media_conn response is missing the media_conn node or its auth', {});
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
        // HB-698 addendum 45: the tail re-checks the
        // generation before the cache write — the clock
        // read above (fetchedAt) is host code, and a
        // dispose -> start cycle reentered from it left
        // this dead generation's refresh writing its
        // auth/hosts into the new lifecycle's cache. The
        // post-query check above cannot see a cycle that
        // begins after it.
        this.assertNotDisposed(generation);
        // HB-1004 addendum 50: the cache holds its own snapshot —
        // the returned info is the caller's to mutate.
        // HB-1080: only the highest-sequence refresh writes
        // the cache — an older refresh landing late must
        // not regress it to stale auth/hosts.
        if (sequence > this.refreshWrittenSequence) {
            this.refreshWrittenSequence = sequence;
            this.cachedConn = snapshotMediaConn(info);
        }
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
        // HB-698 addendum 34: a post-dispose upload refuses
        // structurally instead of running a fresh media_conn
        // query and fetch from a dead service.
        this.assertNotDisposed();
        const generation = this.generation;
        // HB-1004 addendum 75: the intrinsic length, like the media-key
        // gate above — a shadowed claim let an empty upload through.
        if (!isBytes(bytes) || trueByteLength(bytes) <= 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'uploadMedia requires non-empty bytes', {});
        }
        // fix2231 (HB-878 addendum 42): plaintext bytes
        // carrying a definitive refusal field state their
        // own failure — the snapshot copy below would shed
        // the field and upload the blob as stored, so the
        // judgement stands on the caller's bytes at the
        // head, with the invalid-request verdict an
        // error-only input already earns.
        if (hasDefinitiveRefusal(bytes)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'uploadMedia bytes carried a definitive refusal', {});
        }
        // HB-982 addendum 109: the upload side had no
        // intrinsic byte cap — host bytes of any size were
        // copied through encryption, hashing and the
        // request body whole. The cap refuses before any
        // of that work, charged by the true length.
        if (trueByteLength(bytes) > this.maxUploadBytes) {
            throw new errors_js_1.KernelError('service/media-too-large', `media upload exceeded the limit of ${this.maxUploadBytes} bytes`, { limit: this.maxUploadBytes });
        }
        // HB-1004 addendum 373 (fix1587): snapshot the bytes
        // at the boundary, before any options getter runs —
        // the caps above judged the caller's live view, and
        // a getter resizing a resizable buffer between the
        // judgement and the encryption uploaded an empty
        // body as success or a body past the cap. The
        // encryption and both hashes below read this copy,
        // whose length must be the judged one.
        const judgedByteLength = trueByteLength(bytes);
        let uploadBytes;
        try {
            uploadBytes = new Uint8Array(bytes);
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'uploadMedia bytes could not be read', {});
        }
        if (trueByteLength(uploadBytes) !== judgedByteLength) {
            throw new errors_js_1.KernelError('service/invalid-request', 'uploadMedia bytes changed while they were read', {});
        }
        if (!options || typeof options !== 'object' || isArrayValue(options)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'uploadMedia requires upload options with a media type', {});
        }
        rejectUnknownMediaKeys(options, UPLOAD_MEDIA_OPTION_KEYS, 'uploadMedia options');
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
        // HB-1004 addendum 124: a throwing options getter is the
        // structured invalid-request verdict, never a raw escape.
        let mediaType;
        let newsletterOption;
        let suppliedMediaKey;
        try {
            mediaType = options.mediaType;
            newsletterOption = options.newsletter;
            suppliedMediaKey = options.mediaKey;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'uploadMedia options could not be read', {});
        }
        // fix2231 (HB-878 addendum 42): a supplied media key
        // carrying a definitive refusal field is judged on
        // the snapshot read, before resolveUploadMediaKey's
        // copy sheds the field and encrypts under a key the
        // caller declared failed.
        if (hasDefinitiveRefusal(suppliedMediaKey)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'uploadMedia media key carried a definitive refusal', {});
        }
        // HB-975 addendum 20: a present-but-non-boolean newsletter
        // flag (the string 'true') silently took the regular
        // upload path.
        if (newsletterOption !== undefined && typeof newsletterOption !== 'boolean') {
            throw new errors_js_1.KernelError('service/invalid-request', 'uploadMedia newsletter must be a boolean when supplied', {});
        }
        const newsletter = newsletterOption === true;
        const pathMap = newsletter ? exports.NEWSLETTER_MEDIA_PATH : MEDIA_PATH;
        // HB-1004 addendum 115: a non-string mediaType (a hostile
        // toString above all) must meet the unsupported verdict,
        // not a raw throw from the property-key coercion or the
        // message interpolation.
        const path = typeof mediaType === 'string' && Object.prototype.hasOwnProperty.call(pathMap, mediaType) ? pathMap[mediaType] : undefined;
        if (!path) {
            // HB-982 addendum 180: the rejected type
            // echoes capped, as at the encSha surface.
            const echoedType = (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(mediaType), 512);
            throw new errors_js_1.KernelError('service/unsupported', `media type "${echoedType}" has no recorded ${newsletter ? 'newsletter ' : ''}upload path`, {
                mediaType: echoedType
            });
        }
        const mediaKey = resolveUploadMediaKey(suppliedMediaKey);
        const keys = deriveMediaKeys(mediaKey, mediaType);
        const encBytes = encryptMedia(uploadBytes, keys);
        const fileSha256 = new Uint8Array((0, node_crypto_1.createHash)('sha256').update(uploadBytes).digest());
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
        // HB-698 addendum 34: the cached fallback above must
        // not revive an upload whose generation died during
        // the refresh.
        this.assertNotDisposed(generation);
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
        const failures = [];
        let attempted = false;
        let skippedForLimit = false;
        // HB-683 addendum 2: the all-skipped force-refresh below
        // is spent at most once per call.
        let allSkippedRefreshed = false;
        for (;;) {
            if (attempts >= MAX_UPLOAD_ATTEMPTS) {
                break;
            }
            // HB-698 addendum 34: no further host attempt
            // leaves from a disposed generation.
            this.assertNotDisposed(generation);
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
                        // HB-698 addendum 55: a dispose
                        // landing during the all-skipped
                        // refresh outranks the post-loop
                        // media-too-large verdict.
                        this.assertNotDisposed(generation);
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
                }, undefined, 'service/upload-failed');
                try {
                    const response = timed.response;
                    // HB-676 addendum 52: snapshot ok/status
                    // guarded like the download path — a
                    // throwing getter (or a non-boolean ok)
                    // used to escape raw and masquerade as a
                    // per-host outage.
                    let responseOk;
                    let responseStatus;
                    try {
                        const okRaw = response.ok;
                        const statusRaw = response.status;
                        if (!isUsableResponseOutcome(okRaw, statusRaw)) {
                            throw new errors_js_1.KernelError('service/upload-failed', 'media upload response carried no usable ok/status', {});
                        }
                        // fix2186 (HB-974 addendum 88): the
                        // response record itself carrying a
                        // definitive refusal field is a failed
                        // transfer however usable its ok/status
                        // read — the body is discarded unread,
                        // like an unusable outcome's.
                        if (hasDefinitiveRefusal(response)) {
                            discardBody(response);
                            throw new errors_js_1.KernelError('service/upload-failed', 'media upload response carried a definitive refusal', {});
                        }
                        responseOk = okRaw;
                        responseStatus = statusRaw;
                    }
                    catch (error) {
                        if (isKernelError(error)) {
                            throw error;
                        }
                        throw new errors_js_1.KernelError('service/upload-failed', 'media upload response metadata could not be read', {});
                    }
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
                    // fix2150 (HB-878 addendum 41): a payload
                    // carrying a definitive refusal field
                    // states the upload failed — a locator
                    // riding beside it must not resolve as a
                    // stored blob. Judged before locator
                    // extraction, with the same terminal
                    // verdict an error-only payload earns.
                    if (hasDefinitiveRefusal(record)) {
                        throw new errors_js_1.KernelError('service/invalid-response', 'media upload response carried a definitive refusal', {});
                    }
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
                    // HB-878 addendum 27: a broken non-empty
                    // locator no longer condemns a response
                    // whose companion locator is valid — the
                    // blob is already stored, so the terminal
                    // verdict only orphaned it and forced a
                    // re-upload, the same shadowing the
                    // download side closed in HB-609 addendum
                    // 86. Each locator is judged on its own;
                    // the broken one is dropped when the
                    // other stands, both broken stays
                    // terminal, and a valid pair that
                    // disagrees stays terminal (addendum 9).
                    // HB-878 addendum 34 (fix1674): direct_path is
                    // a server-issued locator — its genuine form
                    // carries the auth query, which the plain
                    // predicate refused, condemning a solo query
                    // answer terminal after the blob had stored.
                    // It judges the server-issued domain (fix1508)
                    // and the normalised form is what resolves.
                    const normalizedDirectPath = directPath !== undefined ? (0, exports.normalizeServerIssuedDirectPath)(directPath) : undefined;
                    const directPathUsable = normalizedDirectPath !== undefined;
                    let parsedUrl;
                    let urlUsable = false;
                    if (mediaUrl !== undefined) {
                        try {
                            parsedUrl = new URL(mediaUrl);
                        }
                        catch {
                            parsedUrl = undefined;
                        }
                        urlUsable =
                            // HB-1018 addendum 15: a padded url is refused,
                            // not embedded verbatim (new URL trims it).
                            !CONTROL_OR_SPACE.test(mediaUrl) &&
                                // HB-878 addendum 22: the locator cap
                                // binds the response url too — a 900k
                                // url passed every shape check here
                                // and was returned whole, to fail
                                // only at proto encode.
                                mediaUrl.length <= exports.MAX_MEDIA_LOCATOR_LENGTH &&
                                parsedUrl !== undefined &&
                                // HB-878 addendum 29 (fix1241): the
                                // url's pathname is judged here too —
                                // a root or empty-segment pathname
                                // counted usable and then condemned
                                // a valid direct_path companion at
                                // the agreement check, orphaning the
                                // stored blob the addendum 27 drop
                                // exists to save.
                                (0, exports.isValidMediaDirectPath)(parsedUrl.pathname) &&
                                parsedUrl.protocol === 'https:' &&
                                // HB-878 addendum 5: an explicit
                                // non-default port is refused too —
                                // the checks here are hostname-only,
                                // so an allowlisted host on an
                                // arbitrary port used to be embedded
                                // into outgoing protos verbatim.
                                // Mirrors parseMediaHost's port
                                // refusal.
                                parsedUrl.port.length === 0 &&
                                // HB-878 addendum 12: embedded userinfo is
                                // refused too — it would be embedded into
                                // outgoing protos verbatim.
                                parsedUrl.username.length === 0 &&
                                parsedUrl.password.length === 0 &&
                                // HB-878 addendum 35 (fix1737): a
                                // fragment is refused too — the
                                // response url rode into
                                // UploadResult.url verbatim while
                                // userinfo earned a clean
                                // reconstruction.
                                parsedUrl.hash.length === 0 &&
                                // fix2124 (HB-878 addendum 40): the
                                // response url's query takes the
                                // server-issued directPath query
                                // judgement — only its pathname was
                                // judged, so a garbage auth query
                                // rode into the result verbatim.
                                (0, exports.normalizeServerIssuedDirectPath)(`${parsedUrl.pathname}${parsedUrl.search}`) !== undefined &&
                                ((0, exports.isAllowedMediaHost)(parsedUrl.hostname) || this.uploadHostnames(conn).includes(parsedUrl.hostname));
                    }
                    if (!directPathUsable && !urlUsable) {
                        if (directPath !== undefined) {
                            throw new errors_js_1.KernelError('service/invalid-response', 'media upload response carried a malformed direct_path', {});
                        }
                        throw new errors_js_1.KernelError('service/invalid-response', 'media upload response carried a url outside the media host allowlist', {});
                    }
                    // HB-878 addendum 9: the two locators name ONE
                    // blob — a url whose pathname disagrees with
                    // the direct_path used to ride into outgoing
                    // protos beside it, steering recipients to a
                    // different blob than the downloader fetches.
                    // The pair must agree (the query string is
                    // the url's own), and a url-only answer
                    // derives its directPath from that pathname
                    // instead of returning an empty locator.
                    // HB-878 addendum 27: only a usable pair is
                    // held to the agreement — a dropped locator
                    // names nothing, so the surviving one
                    // resolves alone.
                    // HB-878 addendum 34 (fix1674): agreement reads
                    // the normalised directPath's pathname, and a
                    // url-only derivation keeps the url's search —
                    // the pathname-only derivation stripped the
                    // auth query, leaving a pair whose directPath
                    // the media host refuses.
                    let resolvedDirectPath = directPathUsable ? normalizedDirectPath : '';
                    let resolvedUrl = urlUsable ? mediaUrl : undefined;
                    if (urlUsable && parsedUrl !== undefined) {
                        const directPathname = normalizedDirectPath !== undefined && normalizedDirectPath.includes('?')
                            ? normalizedDirectPath.slice(0, normalizedDirectPath.indexOf('?'))
                            : normalizedDirectPath;
                        if (directPathUsable && parsedUrl.pathname !== directPathname) {
                            throw new errors_js_1.KernelError('service/invalid-response', 'media upload response carried a url whose path disagrees with its direct_path', {});
                        }
                        // fix2124 (HB-878 addendum 40): when
                        // both locators carry a query, the
                        // queries must agree too — two
                        // different auth tokens in one
                        // descriptor name two authorisations
                        // for what must be one blob. A query
                        // on only one locator stays that
                        // locator's own.
                        const directQuery = normalizedDirectPath !== undefined && normalizedDirectPath.includes('?')
                            ? normalizedDirectPath.slice(normalizedDirectPath.indexOf('?'))
                            : '';
                        if (directPathUsable && directQuery.length > 0 && parsedUrl.search.length > 0 && parsedUrl.search !== directQuery) {
                            throw new errors_js_1.KernelError('service/invalid-response', 'media upload response carried a url whose query disagrees with its direct_path', {});
                        }
                        if (!directPathUsable) {
                            if (!(0, exports.isValidMediaDirectPath)(parsedUrl.pathname)) {
                                throw new errors_js_1.KernelError('service/invalid-response', 'media upload response carried a url with no usable direct path', {});
                            }
                            resolvedDirectPath = (0, exports.normalizeServerIssuedDirectPath)(`${parsedUrl.pathname}${parsedUrl.search}`) ?? parsedUrl.pathname;
                        }
                    }
                    resolvedUrl ??= `https://${host}${resolvedDirectPath}`;
                    // HB-878 addendum 22: the built url takes the
                    // same cap — a direct_path at its own cap
                    // builds a url past the locator cap once the
                    // host is prefixed.
                    if (resolvedUrl.length > exports.MAX_MEDIA_LOCATOR_LENGTH) {
                        throw new errors_js_1.KernelError('service/invalid-response', 'media upload response carried a url past the locator cap', {});
                    }
                    // HB-698 addendum 34: a dispose during the
                    // fetch or body read refuses the result —
                    // the blob may sit on the host, but a dead
                    // service reports no success.
                    this.assertNotDisposed(generation);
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
                if (isKernelError(error) &&
                    (error.code === 'service/media-too-large' || error.code === 'service/invalid-response' || error.code === 'service/disposed')) {
                    throw error;
                }
                lastError = error;
                recordHostFailure(failures, host, error);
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
        if (isKernelError(lastError) && lastError.code === 'service/media-timeout') {
            throw withHostFailures(lastError, failures);
        }
        throw new errors_js_1.KernelError('service/upload-failed', `media upload failed on every host (last tried: ${lastHost})`, { host: lastHost, failures });
    }
    async downloadMedia(callerRequest) {
        // HB-698 addendum 34: a post-dispose download refuses
        // structurally — the HTTP leg needs no session, so
        // without the latch it ran in full from a dead service.
        this.assertNotDisposed();
        const generation = this.generation;
        if (!callerRequest || typeof callerRequest !== 'object' || isArrayValue(callerRequest)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia requires a download request', {});
        }
        rejectUnknownMediaKeys(callerRequest, DOWNLOAD_REQUEST_KEYS, 'downloadMedia request');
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
        // HB-982 addendum 124: the intrinsic length is
        // judged BEFORE any copy — a 128 MiB fileSha256
        // used to be copied whole ahead of its 32-byte
        // verdict. Only a measurable 32-byte field (the
        // one shape the validation below accepts) is
        // copied; anything else rides uncopied into that
        // validation, which refuses it by length.
        const copyBytes = (value) => isBytes(value) && trueByteLength(value) === 32 ? new Uint8Array(value) : value;
        // HB-1004 addendum 124: the snapshot reads are guarded — a
        // throwing request getter escaped raw instead of the
        // structured invalid-request verdict.
        let request;
        // fix2232 (HB-876 addendum 5): the credential/hash
        // bytes are judged for a definitive refusal field
        // on the raw snapshot reads — the copies below shed
        // any refusal field, so judging the snapshot alone
        // would decrypt and integrity-verify against
        // material the caller declared failed. The flag
        // rides out of the guarded read so the verdict
        // keeps its own message.
        let requestBytesDefinitive = false;
        try {
            const urlRaw = callerRequest.url;
            const directPathRaw = callerRequest.directPath;
            const mediaKeyRaw = callerRequest.mediaKey;
            const mediaTypeRaw = callerRequest.mediaType;
            const mediaHostRaw = callerRequest.mediaHost;
            const allowedMediaHostsRaw = callerRequest.allowedMediaHosts;
            const fileSha256Raw = callerRequest.fileSha256;
            const fileEncSha256Raw = callerRequest.fileEncSha256;
            requestBytesDefinitive =
                hasDefinitiveRefusal(mediaKeyRaw) || hasDefinitiveRefusal(fileSha256Raw) || hasDefinitiveRefusal(fileEncSha256Raw);
            request = {
                url: urlRaw,
                directPath: directPathRaw,
                mediaKey: copyBytes(mediaKeyRaw),
                mediaType: mediaTypeRaw,
                mediaHost: mediaHostRaw,
                allowedMediaHosts: allowedMediaHostsRaw,
                fileSha256: copyBytes(fileSha256Raw),
                fileEncSha256: copyBytes(fileEncSha256Raw)
            };
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia request could not be read', {});
        }
        if (requestBytesDefinitive) {
            throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia request bytes carried a definitive refusal', {});
        }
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
            if (value !== undefined && (!isBytes(value) || trueByteLength(value) !== 32)) {
                throw new errors_js_1.KernelError('service/invalid-request', `downloadMedia requires ${field} to be a 32-byte digest when supplied`, {
                    field
                });
            }
        }
        // HB-724: unencrypted media (enc hash == plain hash) needs no
        // media key at all; every other download still requires the
        // exact 32-byte key its decryption is derived from.
        // fix1275 (HB-724 addendum 1): a key the caller did
        // supply is judged on both paths — the plaintext
        // path ignores a sound key, not a malformed one,
        // which used to ride through unjudged and only
        // surface at the next encrypted download.
        if (request.mediaKey !== undefined && (!isBytes(request.mediaKey) || trueByteLength(request.mediaKey) !== 32)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia requires a 32-byte media key', {});
        }
        if (!isPlaintextDownload(request) && request.mediaKey === undefined) {
            throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia requires a 32-byte media key', {});
        }
        // HB-1004 addendum 152: a non-string mediaType (a hostile
        // toString above all) must meet this verdict, not a raw
        // throw from the property-key coercion — the upload path
        // has judged this way since addendum 115.
        if (typeof request.mediaType !== 'string' || !Object.prototype.hasOwnProperty.call(HKDF_INFO, request.mediaType)) {
            // HB-982 addendum 180: the rejected type
            // echoes capped, as at the encSha surface.
            const echoedType = (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(request.mediaType), 512);
            throw new errors_js_1.KernelError('service/invalid-request', `downloadMedia has no recorded keys for media type "${echoedType}"`, {
                mediaType: echoedType
            });
        }
        // HB-878 addendum 26: snapshot the caller-allowed
        // download hosts once — plain hostnames only,
        // capped like the encoder's facet — beside the
        // service's own custom upload hosts.
        // HB-1004 addendum 323: the walk takes the same
        // discipline sanitizeCustomUploadHosts applies —
        // the length is pinned and judged before the
        // walk (a length trap answering a non-number
        // read as an empty list, silently dropping the
        // caller's hosts into a misleading allowlist
        // refusal), every read is guarded (a throwing
        // length/iterator/element getter escaped raw
        // with no code), and the pinned length bounds
        // the walk (a proxy lengthening itself per read
        // made the synchronous scan unbounded). A list
        // that cannot be read earns the structured
        // invalid-request verdict.
        const allowedDownloadHosts = new Set(this.customUploadHosts);
        if (request.allowedMediaHosts !== undefined) {
            // fix2350 (HB-876 addendum 6): a host list carrying
            // a definitive refusal field states its own
            // failure — its lawful hostnames must not widen
            // the download allowlist, the invalid-request
            // verdict an error-only list already earns.
            if (!isArrayValue(request.allowedMediaHosts) || hasDefinitiveRefusal(request.allowedMediaHosts)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia allowedMediaHosts must be an array of at most 64 hostnames', {});
            }
            try {
                const pinnedLength = request.allowedMediaHosts.length;
                if (!Number.isSafeInteger(pinnedLength) || pinnedLength < 0) {
                    throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia allowedMediaHosts could not be read', {});
                }
                if (pinnedLength > MAX_MEDIA_HOSTS) {
                    throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia allowedMediaHosts must be an array of at most 64 hostnames', {});
                }
                let examined = 0;
                for (const host of request.allowedMediaHosts) {
                    examined += 1;
                    if (examined > pinnedLength) {
                        throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia allowedMediaHosts could not be read', {});
                    }
                    const parsedHost = plainHostnameOrUndefined(host);
                    if (parsedHost === undefined) {
                        throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia allowedMediaHosts must be an array of at most 64 hostnames', {});
                    }
                    allowedDownloadHosts.add(parsedHost);
                }
                if (examined !== pinnedLength) {
                    throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia allowedMediaHosts could not be read', {});
                }
            }
            catch (error) {
                if (isKernelError(error)) {
                    throw error;
                }
                throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia allowedMediaHosts could not be read', {});
            }
        }
        let downloaded;
        // HB-609 addendum 86: an unusable directPath does
        // not shadow a usable url beside it — the pair
        // routes as the url-only single attempt below
        // (resolveDownloadUrl drops the broken locator),
        // instead of refusing a download whose second
        // locator is sound.
        const directPathUsable = request.directPath !== undefined && (0, exports.isValidServerIssuedDirectPath)(request.directPath);
        // fix1416 (HB-878 addendum 31): download-side mirrors judge
        // server-issued directPaths with the query-aware predicate
        // (HB-1035 addendum 50), not the host-locator one.
        // fix1508 (HB-1035 addendum 52): the server-issued variant
        // also admits base64 query values and the full-URL form.
        if (!directPathUsable) {
            // A caller-supplied url names one exact location: it stays a
            // single attempt (documented boundary, run-1461 O1).
            downloaded = await this.fetchDownloadSingleAttempt(request, this.resolveDownloadUrl(request, allowedDownloadHosts), generation, allowedDownloadHosts);
        }
        else if (request.mediaHost !== undefined) {
            // An explicitly named host is likewise a single attempt;
            // resolveDownloadUrl applies the allowlist (folding an
            // unlisted host back to the default).
            downloaded = await this.fetchDownloadSingleAttempt(request, this.resolveDownloadUrl(request, allowedDownloadHosts), generation, allowedDownloadHosts);
        }
        else {
            downloaded = await this.downloadWithFailover(request, generation, allowedDownloadHosts);
        }
        // HB-698 addendum 34: bytes fetched across a dispose
        // are not a live service's success to report.
        this.assertNotDisposed(generation);
        return downloaded;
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
    async fetchDownloadSingleAttempt(request, url, generation, callerAllowedHosts) {
        try {
            return await this.fetchDownload(request, url, generation, callerAllowedHosts);
        }
        catch (error) {
            const verdictLimit = mediaTooLargeLimit(error);
            if (!(isKernelError(error)) ||
                error.code !== 'service/media-too-large' ||
                verdictLimit === undefined ||
                verdictLimit >= this.maxDownloadBytes) {
                throw error;
            }
            try {
                await this.refreshMediaConn(true);
            }
            catch {
                // HB-698 addendum 55: a dispose landing
                // during the rescue refresh outranks the
                // pre-refresh verdict — the disposed
                // verdict surfaces instead of the stale
                // media-too-large; an ordinary refresh
                // failure keeps the original verdict.
                this.assertNotDisposed(generation);
                throw error;
            }
            // HB-698 addendum 34: the rescue re-fetch does not
            // run from a disposed service.
            // HB-698 addendum 35: nor from a stale generation
            // revived by a restart during the first fetch.
            this.assertNotDisposed(generation);
            return this.fetchDownload(request, url, generation, callerAllowedHosts);
        }
    }
    /** One download against one resolved url, resuming a truncated body from the last received byte (D-1710-A). */
    async fetchDownload(request, url, generation, callerAllowedHosts) {
        const { bytes: blob, untrustedTotal } = await this.fetchDownloadBytes(url, generation, callerAllowedHosts);
        // HB-698 addendum 34: no decrypt-and-report from a
        // service disposed while the blob was in flight.
        // HB-698 addendum 35: the generation binds the check
        // — a dispose+restart during the fetch used to pass
        // the bare latch, run the decryption, and only then
        // earn the disposed verdict from the final gate.
        this.assertNotDisposed(generation);
        try {
            // HB-877 addendum 15: a body of impossible
            // length is the host's misreport, not a blob
            // verdict — a clean-EOF empty body used to
            // earn the terminal hash-mismatch verdict,
            // and an encrypted blob too short to carry
            // one cipher block plus its MAC earned the
            // terminal too-short verdict, so a healthy
            // second host was never tried. No media blob
            // is empty, and no encrypted blob is shorter
            // than one padded cipher block plus the MAC.
            if (blob.length === 0) {
                throw new errors_js_1.KernelError('service/download-failed', 'media download returned an empty body', {});
            }
            if (!isPlaintextDownload(request) && blob.length < MAC_LENGTH + 16) {
                throw new errors_js_1.KernelError('service/download-failed', 'media download returned a body too short to be an encrypted media blob', {
                    received: blob.length
                });
            }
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
            // HB-877 addendum 14: under a fabricated range
            // total completeness was never proven, so a
            // hash/MAC failure may be nothing but the
            // truncation the host's own claim described —
            // that is the host's misreport, and it fails
            // over like one instead of condemning the blob.
            // Addendum 20: a resumed assembly rides the
            // same flag — its segments may not belong to
            // one blob, so its integrity failure is the
            // host's inconsistency and the next host's
            // whole download gets its chance.
            if (untrustedTotal &&
                isKernelError(error) &&
                (error.code === 'service/media-hash-mismatch' || error.code === 'service/media-mac-mismatch')) {
                throw new errors_js_1.KernelError('service/download-failed', 'media download body failed integrity under an unproven assembly', {});
            }
            if (isKernelError(error)) {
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
    async fetchDownloadBytes(url, generation, callerAllowedHosts) {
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
        // HB-877 addendum 14: a reply whose total had to be
        // fabricated (out-of-domain claim) never proves the
        // assembled bytes complete — the flag rides to
        // fetchDownload, where an integrity failure under
        // it is the host's misreport, not the blob's.
        let untrustedTotal = false;
        // HB-877 addendum 20: an assembly built from more
        // than one segment can mix bytes of two different
        // blobs — a 206 segment whose total and range look
        // right may still carry another blob's bytes, and
        // the assembled MAC/hash failure then condemns a
        // blob another host holds whole. A resumed
        // assembly's integrity failure is the serving
        // host's inconsistency, so it rides the same
        // untrusted flag to fetchDownload and fails over
        // to a whole download from the next host; a
        // single-segment body keeps the terminal verdict.
        // Addendum 22 extends the flag to a restart body
        // replacing held bytes (see the restart sites).
        let resumedAssembly = false;
        // HB-877 addendum 21: a redirect that lands on a
        // different pathname than the one requested serves
        // bytes from a different locator — the blob identity
        // is unproven exactly like a resumed assembly, so an
        // integrity failure there is the serving host's
        // misdirection and fails over instead of condemning
        // the blob. A same-path redirect keeps the terminal
        // verdict.
        let redirectedPath = false;
        let requestedPathname;
        try {
            requestedPathname = new URL(url).pathname;
        }
        catch {
            requestedPathname = undefined;
        }
        for (let attempt = 1; attempt <= MAX_DOWNLOAD_RESUME_ATTEMPTS; attempt += 1) {
            // HB-698 addendum 34: no resume attempt leaves from
            // a disposed service.
            // HB-698 addendum 35: the generation binds the
            // check, so a restart during the previous attempt
            // stops the stale resume instead of reviving it.
            this.assertNotDisposed(generation);
            const offset = accumulated.length;
            let timed;
            try {
                timed = await this.fetchWithTimeout(url, {
                    method: 'GET',
                    ...(offset > 0 ? { headers: { Range: `bytes=${offset}-` } } : {})
                }, callerAllowedHosts, 'service/download-failed');
            }
            catch (error) {
                if (isKernelError(error)) {
                    throw error;
                }
                throw new errors_js_1.KernelError('service/download-failed', 'media download fetch failed', {});
            }
            // HB-877 addendum 21: judge the serving pathname of
            // this attempt against the requested one — the final
            // URL snapshot fetchWithTimeout already pinned.
            try {
                if (new URL(timed.finalUrl ?? '').pathname !== requestedPathname) {
                    redirectedPath = true;
                }
            }
            catch {
                redirectedPath = true;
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
                // HB-676 addendum 48: the snapshot reads are guarded
                // — an injected fetch whose ok/status/headers
                // getters throw (or whose headers carry no get)
                // used to escape as that raw throw with no code.
                let responseOk;
                let responseStatus;
                let rangeHeader;
                let lengthHeader;
                try {
                    const okRaw = response.ok;
                    const statusRaw = response.status;
                    if (!isUsableResponseOutcome(okRaw, statusRaw)) {
                        throw new errors_js_1.KernelError('service/download-failed', 'media download response carried no usable ok/status', {});
                    }
                    // fix2186 (HB-974 addendum 88): the
                    // response record itself carrying a
                    // definitive refusal field is a failed
                    // transfer however usable its ok/status
                    // read — the catch below discards the
                    // unread body, like an unusable
                    // outcome's.
                    if (hasDefinitiveRefusal(response)) {
                        throw new errors_js_1.KernelError('service/download-failed', 'media download response carried a definitive refusal', {});
                    }
                    responseOk = okRaw;
                    responseStatus = statusRaw;
                    // HB-1004 addendum 61: pin the headers object once —
                    // re-reading response.headers per header let a getter
                    // pair a range from one answer with a length from
                    // another.
                    const responseHeaders = response.headers;
                    if (responseHeaders !== null && responseHeaders !== undefined) {
                        const getHeader = responseHeaders.get;
                        if (typeof getHeader !== 'function') {
                            throw new errors_js_1.KernelError('service/download-failed', 'media download response headers carry no get method', {});
                        }
                        const rangeRaw = getHeader.call(responseHeaders, 'content-range');
                        const lengthRaw = getHeader.call(responseHeaders, 'content-length');
                        rangeHeader = typeof rangeRaw === 'string' ? rangeRaw : undefined;
                        lengthHeader = typeof lengthRaw === 'string' ? lengthRaw : undefined;
                    }
                }
                catch (error) {
                    if (isKernelError(error)) {
                        throw error;
                    }
                    throw new errors_js_1.KernelError('service/download-failed', 'media download response metadata could not be read', {});
                }
                if (!responseOk && responseStatus !== 206) {
                    // HB-877 addendum 13: a 416 answering a resume
                    // (offset > 0) says the range starts at or past
                    // the blob's end — the stream that failed on
                    // the final byte with no total ever reported
                    // already handed over the whole blob, and
                    // discarding the held bytes failed a complete
                    // download (addendum 9 could only rescue the
                    // case where a total was known). The held
                    // bytes are returned for the MAC/hash checks
                    // downstream to judge, exactly like a clean
                    // read: a 416 can also mean the offset
                    // overshot, so nothing here claims the blob
                    // is whole. A 416 on the first attempt holds
                    // nothing and stays an HTTP failure.
                    if (responseStatus === 416 && offset > 0) {
                        // HB-877 addendum 14: the held bytes are
                        // only worth the hash's judgement when
                        // completeness is unproven. A total an
                        // earlier attempt established that is
                        // LARGER than the held bytes proves the
                        // blob incomplete — the host's 416
                        // contradicts its own total, a fetch
                        // failure the next host may not repeat,
                        // not a terminal hash verdict on a
                        // provably partial blob.
                        if (knownTotal !== undefined && knownTotal > offset) {
                            throw new errors_js_1.KernelError('service/download-failed', 'media download resume was refused before the advertised total was reached', {
                                held: offset,
                                total: knownTotal
                            });
                        }
                        // HB-877 addendum 19: a 416 answering a
                        // resume whose total was never reported
                        // proves nothing about completeness —
                        // the held bytes may be a prefix the
                        // host truncated. The untrusted flag
                        // rides along so a hash failure here
                        // fails over instead of landing as the
                        // terminal blob verdict.
                        discardBody(response);
                        return { bytes: accumulated, untrustedTotal: untrustedTotal || resumedAssembly || redirectedPath || knownTotal === undefined };
                    }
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
                // HB-877 addendum 17: a 200 carrying a
                // Content-Range is a host misreport, not a
                // whole body — the header is only lawful on
                // 206/416 (RFC 9110 §14.4). A range starting
                // past byte zero names a segment the 200
                // claims is the whole blob; the total half
                // of the judgement runs once the body is
                // read, below. Either way the verdict is
                // the failover-able download-failed, never
                // the terminal MAC verdict the segment
                // assembly used to earn.
                let wholeRange;
                if (!ranged) {
                    wholeRange = parseContentRange(rangeHeader);
                    if (wholeRange !== undefined && wholeRange.start > 0) {
                        throw new errors_js_1.KernelError('service/download-failed', 'media download reply carried a segment content-range on a whole-body status', {
                            start: wholeRange.start,
                            total: wholeRange.total
                        });
                    }
                }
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
                    if (range.fabricatedTotal === true) {
                        untrustedTotal = true;
                    }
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
                // HB-876 addendum 4: the same charge applies when
                // the redirect was explicit and the fetch reported
                // no response.url — the snapshot then names the
                // last hop this service fetched, which is the
                // serving host it already knows.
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
                    if (isKernelError(error)) {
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
                    // HB-877 addendum 10: a partial that overshoots
                    // its own claim is judged here, on the
                    // stream-error path too — the segment-exact
                    // and over-total checks below only ran on a
                    // clean read, so a segment delivering more
                    // bytes than its content-range claimed (or
                    // than the established total) was appended
                    // whole and the next resume asked for a
                    // range past the blob's end.
                    if ((segmentRange !== undefined && segment.length > segmentRange.end - segmentRange.start + 1) ||
                        (knownTotal !== undefined && (ranged || offset === 0 ? offset + segment.length : segment.length) > knownTotal)) {
                        throw new errors_js_1.KernelError('service/download-failed', 'media download resume segment exceeded its advertised length', {
                            received: segment.length,
                            ...(segmentRange !== undefined ? { expected: segmentRange.end - segmentRange.start + 1 } : {}),
                            ...(knownTotal !== undefined ? { total: knownTotal } : {})
                        });
                    }
                    // HB-877 addendum 18: a restart replaces the
                    // held bytes only when its prefix agrees
                    // with them — a restart serving a different
                    // blob proves its own misreport through
                    // the prefix, and the verdict is the
                    // failover-able download-failed, not the
                    // terminal MAC verdict. The stream-error
                    // partial is judged the same way over the
                    // prefix it did deliver.
                    if (!ranged && offset > 0 && segment.length > 0) {
                        const compared = Math.min(offset, segment.length);
                        for (let i = 0; i < compared; i++) {
                            if (segment[i] !== accumulated[i]) {
                                throw new errors_js_1.KernelError('service/download-failed', 'media download restart body contradicts the bytes already held', {
                                    held: offset,
                                    received: segment.length
                                });
                            }
                        }
                    }
                    if (ranged && offset > 0 && segment.length > 0) {
                        resumedAssembly = true;
                    }
                    // HB-877 addendum 22: a restart body that
                    // replaces held bytes is a second serving
                    // by the same host — its prefix agreeing
                    // with the held bytes does not prove it
                    // is the same blob (shared CBC prefixes
                    // agree across blobs), so the assembly
                    // rides the untrusted flag like a ranged
                    // resume: an integrity failure after a
                    // restart is the host's inconsistency and
                    // fails over, never the terminal verdict.
                    if (!ranged && offset > 0 && segment.length > 0) {
                        resumedAssembly = true;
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
                        return { bytes: accumulated, untrustedTotal: untrustedTotal || resumedAssembly || redirectedPath };
                    }
                    if (attempt >= MAX_DOWNLOAD_RESUME_ATTEMPTS) {
                        throw new errors_js_1.KernelError('service/download-failed', 'media download body failed', {});
                    }
                    continue;
                }
                // HB-877 addendum 17 (total half): the 200's
                // own range claim must agree with the body
                // that arrived — a total (or segment span)
                // the body does not satisfy means the reply
                // was a segment wearing a whole-body
                // status.
                if (wholeRange !== undefined &&
                    (wholeRange.total !== segment.length || wholeRange.end - wholeRange.start + 1 !== segment.length)) {
                    throw new errors_js_1.KernelError('service/download-failed', 'media download reply content-range contradicts its body length', {
                        total: wholeRange.total,
                        received: segment.length
                    });
                }
                // HB-877 addendum 18: the restart prefix
                // judgement on the clean read — the held
                // bytes are compared before they are
                // replaced.
                if (!ranged && offset > 0) {
                    const compared = Math.min(offset, segment.length);
                    for (let i = 0; i < compared; i++) {
                        if (segment[i] !== accumulated[i]) {
                            throw new errors_js_1.KernelError('service/download-failed', 'media download restart body contradicts the bytes already held', {
                                held: offset,
                                received: segment.length
                            });
                        }
                    }
                }
                if (ranged && offset > 0 && segment.length > 0) {
                    resumedAssembly = true;
                }
                // HB-877 addendum 22: the clean-read restart
                // takes the same untrusted flag as the
                // stream-error restart above — a whole-body
                // replacement of held bytes whose prefix
                // agrees may still be another blob, so its
                // integrity failure fails over instead of
                // condemning the blob.
                if (!ranged && offset > 0 && segment.length > 0) {
                    resumedAssembly = true;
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
                // HB-877 addendum 16: under a `*` total the
                // host itself does not know the blob's
                // length, so no total proves the segment
                // closed it — resume past it: a further
                // 206 appends, a 416 returns the held
                // bytes for the hash to judge (the 416
                // path above). Only a spent resume budget
                // hands the held bytes over unproven,
                // still under the untrusted flag. An
                // out-of-domain numeric total keeps the
                // addendum 12/14 discipline instead: the
                // segment stands and the hash judges,
                // with a hash failure failing over under
                // the untrusted flag.
                if (segmentRange?.starTotal === true && completionTotal === undefined && attempt < MAX_DOWNLOAD_RESUME_ATTEMPTS) {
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
                // HB-877 addendum 19: completeness is proven
                // only by a total the host actually reported
                // (the completion total, or a non-fabricated
                // whole-body range the body satisfied). A
                // clean-EOF body no total ever vouched for
                // may be a truncation, so its hash failure
                // fails over under the untrusted flag
                // instead of condemning the blob.
                const completenessProven = completionTotal !== undefined || (wholeRange !== undefined && wholeRange.fabricatedTotal !== true);
                return { bytes: accumulated, untrustedTotal: untrustedTotal || resumedAssembly || redirectedPath || !completenessProven };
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
    async downloadWithFailover(request, generation, allowedHosts) {
        // fix1508 (HB-1035 addendum 52): rebuild per host from the
        // normalized server-issued form, so a full-URL locator
        // fails over as pathname+search like a path locator.
        const directPath = (0, exports.normalizeServerIssuedDirectPath)(request.directPath) ?? request.directPath;
        if (!directPath) {
            throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia requires a url or a directPath', {});
        }
        // Validation only: the resolved url is rebuilt per host below.
        this.resolveDownloadUrl(request, allowedHosts);
        // HB-878 addendum 29 (fix1243): the failover
        // candidates include the caller-allowed hosts
        // (custom upload hosts first, the upload order)
        // and the host a valid, directPath-agreeing url
        // names — the natural UploadResult round-trip
        // used to fail over only across media_conn hosts
        // while the blob sat on the custom host this
        // service uploaded it to. The url host is judged
        // like the url branch (https, allowlist or
        // caller-allowed, no port/userinfo, pathname in
        // agreement); an unjudged url names no candidate.
        // HB-982 addendum 205 (fix1764): only the configured
        // custom upload hosts keep the front-of-queue candidacy
        // addendum 29 gave them. A pure caller-allowed host is a
        // fetch permission for a named url, not a statement the
        // blob lives there — queueing the whole allowed set
        // ahead of the media_conn hosts let eight dead allowed
        // hosts spend the entire attempt budget before the
        // server-advertised host holding the blob was tried.
        // Pure allowed hosts stay candidates, behind the
        // media_conn hosts (mergeHosts below).
        const extraHosts = [];
        const callerAllowedHosts = [];
        for (const host of allowedHosts) {
            const folded = host === PLACEHOLDER_MEDIA_HOST ? exports.DEFAULT_MEDIA_HOST : host;
            if (this.customUploadHosts.includes(host)) {
                extraHosts.push(folded);
            }
            else {
                callerAllowedHosts.push(folded);
            }
        }
        if (typeof request.url === 'string' && request.url.length <= exports.MAX_MEDIA_LOCATOR_LENGTH && !CONTROL_OR_SPACE.test(request.url)) {
            let parsedUrl;
            try {
                parsedUrl = new URL(request.url);
            }
            catch {
                parsedUrl = undefined;
            }
            if (parsedUrl !== undefined &&
                parsedUrl.protocol === 'https:' &&
                parsedUrl.port.length === 0 &&
                parsedUrl.username.length === 0 &&
                parsedUrl.password.length === 0 &&
                // HB-878 addendum 35 (fix1737): judged
                // like the url branch — fragment included.
                parsedUrl.hash.length === 0 &&
                parsedUrl.pathname === (directPath.includes('?') ? directPath.slice(0, directPath.indexOf('?')) : directPath) &&
                ((0, exports.isAllowedMediaHost)(parsedUrl.hostname) || allowedHosts.has(parsedUrl.hostname.toLowerCase()))) {
                extraHosts.push(parsedUrl.hostname === PLACEHOLDER_MEDIA_HOST ? exports.DEFAULT_MEDIA_HOST : parsedUrl.hostname);
            }
        }
        const mergeHosts = (connHosts) => [...new Set([...extraHosts, ...connHosts, ...callerAllowedHosts])];
        let conn;
        try {
            conn = await this.refreshMediaConn(false);
        }
        catch {
            // A failed refresh falls back to whatever connection is
            // already cached; with no cache the default host is tried.
            conn = this.cachedConn;
        }
        // HB-698 addendum 34: the cache fallback must not
        // revive a download across a dispose.
        // HB-698 addendum 35: the generation binds the check
        // across a dispose+restart during the refresh.
        this.assertNotDisposed(generation);
        let hostnames = mergeHosts(dedupHostnames(conn));
        if (hostnames.length === 0) {
            hostnames = [exports.DEFAULT_MEDIA_HOST];
        }
        const tried = new Set();
        // HB-900: as on the upload side, real attempts are
        // counted separately from the tried set so a refresh
        // under a changed connection can re-allow a host
        // without unbounding the HB-538 budget.
        let attempts = 0;
        let lastError;
        let lastHost = '';
        const failures = [];
        for (;;) {
            if (attempts >= MAX_DOWNLOAD_ATTEMPTS) {
                break;
            }
            // HB-698 addendum 34: no further host attempt
            // leaves from a disposed service.
            // HB-698 addendum 35: the generation binds the
            // check, so a restart during the previous attempt
            // stops the stale failover instead of reviving it.
            this.assertNotDisposed(generation);
            const host = hostnames.find((hostname) => !tried.has(hostname));
            if (host === undefined) {
                break;
            }
            tried.add(host);
            attempts += 1;
            lastHost = host;
            try {
                return await this.fetchDownload(request, `https://${host}${directPath}`, generation, allowedHosts);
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
                    (isKernelError(error) &&
                        error.code === 'service/media-too-large' &&
                        (verdictLimit !== undefined
                            ? verdictLimit < this.maxDownloadBytes
                            : hostLimit !== undefined && hostLimit < this.maxDownloadBytes));
                if (!failoverable) {
                    throw error;
                }
                lastError = error;
                recordHostFailure(failures, host, error);
                if (attempts < MAX_DOWNLOAD_ATTEMPTS) {
                    try {
                        const authBeforeRefresh = conn?.auth;
                        conn = await this.refreshMediaConn(true);
                        const refreshed = dedupHostnames(conn);
                        if (refreshed.length > 0) {
                            hostnames = mergeHosts(refreshed);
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
        if (isKernelError(lastError) && (lastError.code === 'service/media-timeout' || lastError.code === 'service/media-too-large')) {
            throw withHostFailures(lastError, failures);
        }
        throw new errors_js_1.KernelError('service/download-failed', `media download failed on every host (last tried: ${lastHost})`, { host: lastHost, failures });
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
    resolveDownloadUrl(request, allowedHosts = new Set()) {
        if (request.directPath) {
            if (typeof request.directPath !== 'string') {
                throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia requires directPath to be a string when supplied', {
                    field: 'directPath'
                });
            }
            if (!(0, exports.isValidServerIssuedDirectPath)(request.directPath)) {
                // HB-609 addendum 86: a broken directPath is
                // dropped when a url rides beside it — the
                // url branch below judges (and may still
                // refuse) that locator on its own merits.
                // Without a url the refusal stands.
                if (!request.url) {
                    throw new errors_js_1.KernelError('service/invalid-request', 'directPath must be an absolute path without parent segments', {});
                }
            }
            else {
                // fix1508 (HB-1035 addendum 52): a full-URL
                // server-issued locator fetches as its
                // normalized pathname+search on the chosen
                // host, never concatenated verbatim.
                const normalizedDirectPath = (0, exports.normalizeServerIssuedDirectPath)(request.directPath) ?? request.directPath;
                // fix1274 (HB-878 addendum 30): a valid url
                // naming a different blob than the
                // directPath is a contradictory pair —
                // every sibling boundary judges it (the
                // encoder refuses, the parser and
                // inspector drop the url), so the download
                // boundary refuses it too instead of
                // silently fetching the directPath blob
                // under the url's name. A url that names
                // no fetchable blob stays dropped.
                // The refusal binds the truly ambiguous
                // pair: a directPath carrying the server
                // locator shape (a digit-bearing segment,
                // the domain server-issued paths live in)
                // is the authoritative locator, so a
                // disagreeing url beside it takes the
                // inspector's verdict — dropped, the
                // directPath fetched — instead of refusing
                // a download whose locator stands.
                const directPathPathname = normalizedDirectPath.slice(0, normalizedDirectPath.indexOf('?') === -1 ? undefined : normalizedDirectPath.indexOf('?'));
                const directPathAuthoritative = directPathPathname.split('/').some((segment) => /[0-9]/.test(segment));
                if (!directPathAuthoritative && typeof request.url === 'string' && request.url.length <= exports.MAX_MEDIA_LOCATOR_LENGTH && !CONTROL_OR_SPACE.test(request.url)) {
                    let parsedUrl;
                    try {
                        parsedUrl = new URL(request.url);
                    }
                    catch {
                        parsedUrl = undefined;
                    }
                    if (parsedUrl !== undefined &&
                        parsedUrl.protocol === 'https:' &&
                        parsedUrl.port.length === 0 &&
                        parsedUrl.username.length === 0 &&
                        parsedUrl.password.length === 0 &&
                        (0, exports.isValidMediaDirectPath)(parsedUrl.pathname) &&
                        ((0, exports.isAllowedMediaHost)(parsedUrl.hostname) || allowedHosts.has(parsedUrl.hostname.toLowerCase())) &&
                        parsedUrl.pathname !== directPathPathname) {
                        throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia url and directPath name different media blobs', {});
                    }
                }
                let host;
                if (request.mediaHost !== undefined) {
                    const parsedHost = parseMediaHost(request.mediaHost);
                    host = (0, exports.isAllowedMediaHost)(parsedHost) || allowedHosts.has(parsedHost) ? parsedHost : exports.DEFAULT_MEDIA_HOST;
                }
                else {
                    host = plainHostnameOrUndefined(this.cachedConn?.hosts[0]?.hostname) ?? exports.DEFAULT_MEDIA_HOST;
                }
                // HB-796: the placeholder host is a well-formed
                // *.whatsapp.net name, so it passes the allowlist — but
                // it never resolves, and this branch is a single attempt,
                // so fetching it verbatim failed the download outright.
                // The url branch folds the placeholder to the default
                // host (D-1698-A); this branch folds it the same way,
                // whichever source named it.
                if (host === PLACEHOLDER_MEDIA_HOST) {
                    host = exports.DEFAULT_MEDIA_HOST;
                }
                return `https://${host}${normalizedDirectPath}`;
            }
        }
        if (request.url) {
            // HB-1018 addendum 25: new URL strips tabs/newlines and
            // trims padding, so a control-bearing url must be
            // refused before parsing, not fetched as its cleaned
            // form while the raw value rides elsewhere.
            // HB-982 addendum 74: the locator length cap binds
            // here too — the predicate refuses past
            // MAX_MEDIA_LOCATOR_LENGTH, but this fetch branch
            // fetched a 100.025-char url verbatim.
            if (typeof request.url !== 'string' || request.url.length > exports.MAX_MEDIA_LOCATOR_LENGTH || CONTROL_OR_SPACE.test(request.url)) {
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
            if (!(0, exports.isAllowedMediaHost)(parsed.hostname) && !allowedHosts.has(parsed.hostname.toLowerCase())) {
                throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia refuses a download host outside the media allowlist', {
                    host: parsed.hostname
                });
            }
            // HB-878 addendum 15: same port refusal as the
            // predicate — a non-default port on an allowlisted
            // host was fetched verbatim (and survived the
            // placeholder fold below).
            if (parsed.port !== '') {
                throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia refuses a download url with a non-default port', {
                    host: parsed.hostname,
                    port: parsed.port
                });
            }
            // HB-878 addendum 12: a non-default port or
            // embedded userinfo on an allowlisted host is
            // refused before any fetch — the fetch used to go
            // out to `https://user:pass@host:8443/...` verbatim.
            if (parsed.port.length > 0 || parsed.username.length > 0 || parsed.password.length > 0) {
                throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia refuses a download url carrying a non-default port or userinfo', {
                    host: parsed.hostname
                });
            }
            // HB-878 addendum 35 (fix1737): a fragment on
            // an allowlisted host is refused before any
            // fetch, like the port and userinfo — the
            // fragment rode into the fetch verbatim.
            if (parsed.hash.length > 0) {
                throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia refuses a download url carrying a fragment', {
                    host: parsed.hostname
                });
            }
            // HB-1021 addendum 2: the url branch demands a
            // locator pathname like the directPath branch —
            // a root pathname named no blob yet was fetched
            // whole and returned as the media.
            if (!(0, exports.isValidMediaDirectPath)(parsed.pathname)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia refuses a download url with no media locator path', {
                    host: parsed.hostname
                });
            }
            // fix2081 (HB-878 addendum 39): the query takes
            // the server-issued directPath query verdict
            // before any fetch, like the predicate — it was
            // the one locator component fetched unjudged.
            if (request.url.indexOf('?') !== -1 && !isValidMediaQuery(request.url.slice(request.url.indexOf('?') + 1))) {
                throw new errors_js_1.KernelError('service/invalid-request', 'downloadMedia refuses a download url with a malformed query', {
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
                    return `https://${exports.DEFAULT_MEDIA_HOST}${request.directPath}`;
                }
                parsed.hostname = exports.DEFAULT_MEDIA_HOST;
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
        // HB-676 addendum 48: acquiring the body/reader is
        // guarded like the metadata reads — a throwing body or
        // getReader getter on an injected fetch is a structured
        // refusal, not that raw throw.
        let body;
        let reader;
        let readerAcquired = false;
        try {
            body = response.body;
            if (body && typeof body.getReader === 'function') {
                reader = body.getReader();
                readerAcquired = true;
            }
        }
        catch {
            throw new errors_js_1.KernelError(label.includes('upload') ? 'service/invalid-response' : 'service/download-failed', `${label} response body could not be read`, {});
        }
        // HB-676 addendum 89: the shape of what getReader
        // answered is validated before the read loop — a null
        // reader, a reader without a read method, or a read
        // accessor that throws used to reach the loop as a raw
        // throw, which the download path read as a mid-stream
        // failure (burning the whole resume budget) and the
        // upload path masked as a host outage. A malformed
        // reader is a property of the response, refused at
        // once as invalid-response; only a body with no
        // getReader at all keeps the arrayBuffer fallback.
        let readMethod;
        if (readerAcquired) {
            const readerShape = reader;
            let readRaw;
            try {
                readRaw = readerShape?.read;
            }
            catch {
                readRaw = undefined;
            }
            if (readerShape === null ||
                (typeof readerShape !== 'object' && typeof readerShape !== 'function') ||
                typeof readRaw !== 'function') {
                discardBody(response);
                throw new errors_js_1.KernelError('service/invalid-response', `${label} stream reader was malformed`, {});
            }
            readMethod = readRaw;
        }
        if (reader !== undefined) {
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
            // against a monotonic clock every few reads: real time
            // advances even while the microtask queue never drains.
            // (performance.now, not the injected clock — that clock drives
            // media-conn TTL bookkeeping and may stand still; the
            // timer this backstops is a real one.) A read phase
            // that outlives the fetch timeout fails with the same
            // 'service/media-timeout' the abort would have raised.
            // fix1328 (HB-764 addendum 3): the backstop
            // deadline is monotonic — a wall-clock jump
            // forward used to kill a healthy stream and a
            // jump backward stretched the bound past the
            // fetch timeout it backstops.
            const readStartedAt = performance.now();
            let reads = 0;
            try {
                for (;;) {
                    // Each chunk read runs under the same timeout as
                    // the fetch itself, so a stalled stream trips
                    // 'service/media-timeout' instead of hanging.
                    // HB-676 addendum 89: the snapshotted read method
                    // is invoked under a guard — a real reader never
                    // throws synchronously (its failures reject), so
                    // a synchronous throw is the malformed-reader
                    // shape above, refused at once instead of
                    // resuming against it. An asynchronously
                    // rejecting read keeps the resume discipline.
                    const readResult = (await this.bodyWithTimeout(signal, () => {
                        let pending;
                        try {
                            pending = readMethod.call(reader);
                        }
                        catch {
                            throw new errors_js_1.KernelError('service/invalid-response', `${label} stream reader read threw synchronously`, {});
                        }
                        // fix2538 (HB-676 addendum 280): the read
                        // result was judged, the Promise
                        // carrying it was not — a lawful chunk
                        // inside a Promise carrying a
                        // definitive refusal field was accepted
                        // as the body. The Promise is judged
                        // before adoption and settled first so
                        // its rejection cannot orphan; the
                        // refusal takes this leg's verdict.
                        if (hasDefinitiveRefusal(pending)) {
                            (0, thenable_js_1.settleThenable)(pending);
                            return Promise.reject(new errors_js_1.KernelError(label.includes('upload') ? 'service/invalid-response' : 'service/download-failed', `${label} stream read Promise carried a definitive refusal`, {}));
                        }
                        return pending;
                    })).value;
                    // HB-676 addendum 52: a null read result used
                    // to throw a raw TypeError on the destructure
                    // and burn the whole download resume budget
                    // on a malformed stream. A read that answers
                    // no result object is a structured refusal.
                    if (readResult === null || typeof readResult !== 'object') {
                        throw new errors_js_1.KernelError(label.includes('upload') ? 'service/invalid-response' : 'service/download-failed', `${label} stream read answered no result`, {});
                    }
                    // HB-676 addendum 78: the done/value reads are
                    // guarded — a throwing done getter escaped raw
                    // into the resume loop, which read it as a
                    // mid-stream failure and burned the whole
                    // resume budget (8 fetches) on a malformed
                    // stream. An unreadable result is the same
                    // structured refusal as no result, at once.
                    let done;
                    let value;
                    try {
                        done = readResult.done;
                        value = readResult.value;
                    }
                    catch {
                        throw new errors_js_1.KernelError(label.includes('upload') ? 'service/invalid-response' : 'service/download-failed', `${label} stream read result could not be read`, {});
                    }
                    // HB-676 addendum 96: done is a boolean in
                    // the reader contract — a truthy
                    // non-boolean ('yes') used to end the
                    // read and discard the chunk riding with
                    // it, surfacing as a downstream hash
                    // mismatch. A malformed result is the
                    // structured refusal the unreadable-result
                    // case already takes, at once.
                    if (done === true) {
                        // HB-676 addendum 102: the reader contract
                        // answers no value with done:true — a chunk
                        // riding along was discarded silently, the
                        // short body read as truncated, and the
                        // resume loop burned its whole budget on a
                        // malformed result. Refuse it at once like
                        // the other malformed results above.
                        if (value !== undefined) {
                            throw new errors_js_1.KernelError(label.includes('upload') ? 'service/invalid-response' : 'service/download-failed', `${label} stream read result carried a value with done`, {});
                        }
                        break;
                    }
                    if (done !== false) {
                        throw new errors_js_1.KernelError(label.includes('upload') ? 'service/invalid-response' : 'service/download-failed', `${label} stream read result carried a non-boolean done`, {});
                    }
                    reads += 1;
                    if (reads % 1024 === 0) {
                        // fix1329 (HB-698 addendum 49): an abort
                        // landing exactly on the periodic check
                        // takes the abort's own verdict — a
                        // dispose read as a failoverable
                        // media-timeout here, while the same
                        // dispose one read earlier or later
                        // answered the terminal disposed.
                        if (signal.aborted) {
                            throw this.abortVerdict(signal);
                        }
                        if (performance.now() - readStartedAt >= this.timeoutMs) {
                            throw mediaTimeoutError(this.timeoutMs);
                        }
                    }
                    // HB-676 addendum 135: every presented chunk
                    // is judged, falsy or not — gating on
                    // truthiness skipped false/''/0 chunks
                    // silently while a truthy string took the
                    // non-binary verdict, so the same malformed
                    // shape was judged by its truthiness. Only
                    // an absent value (done:false with no
                    // chunk) is skipped.
                    if (value !== undefined) {
                        // HB-676 addendum 48: a stream chunk is byte
                        // material or it is a malformed body — a
                        // string chunk used to be copied as zero
                        // bytes and surface only as a misleading
                        // hash mismatch downstream.
                        if (!isBytes(value)) {
                            throw new errors_js_1.KernelError(label.includes('upload') ? 'service/invalid-response' : 'service/download-failed', `${label} stream yielded a non-binary chunk`, {});
                        }
                        // HB-1004 addendum 86: charge the cap and
                        // the offsets by the chunk's TRUE byte
                        // length — a shadowed byteLength claiming
                        // 3 for 100,000 bytes burned the resume
                        // budget into a generic failure, and one
                        // claiming 999,999 for 3 bytes drew a
                        // false too-large verdict.
                        const chunkLength = trueByteLength(value);
                        if (chunkLength < 0) {
                            throw new errors_js_1.KernelError(label.includes('upload') ? 'service/invalid-response' : 'service/download-failed', `${label} stream yielded an unmeasurable chunk`, {});
                        }
                        // HB-676 addendum 150: a chunk over a detached
                        // buffer answers an intrinsic length of 0, so
                        // the gate above passed it and out.set threw
                        // a raw TypeError the resume loop read as a
                        // mid-stream failure, burning the whole
                        // resume budget. A detached chunk is the
                        // malformed-stream refusal the non-binary
                        // chunk takes, at once.
                        let chunkDetached = false;
                        try {
                            chunkDetached = value.buffer.detached === true;
                        }
                        catch {
                            chunkDetached = true;
                        }
                        if (chunkDetached) {
                            throw new errors_js_1.KernelError(label.includes('upload') ? 'service/invalid-response' : 'service/download-failed', `${label} stream yielded a detached chunk`, {});
                        }
                        total += chunkLength;
                        if (total > limit) {
                            throw new errors_js_1.KernelError('service/media-too-large', `${label} exceeded the limit of ${limit} bytes`, { limit });
                        }
                        if (total > out.byteLength) {
                            const grown = new Uint8Array(Math.max(out.byteLength * 2, total));
                            grown.set(out.subarray(0, total - chunkLength));
                            out = grown;
                        }
                        try {
                            out.set(value, total - chunkLength);
                        }
                        catch {
                            throw new errors_js_1.KernelError(label.includes('upload') ? 'service/invalid-response' : 'service/download-failed', `${label} stream yielded an unreadable chunk`, {});
                        }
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
                    // HB-676 addendum 57: settle whatever then()
                    // returns as well as the cancel result itself.
                    (0, thenable_js_1.settleThenable)(reader.cancel());
                }
                catch {
                    // A synchronously throwing cancel is equally best-effort.
                }
            }
            return out.slice(0, total);
        }
        // HB-676 addendum 48: arrayBuffer() must answer an
        // ArrayBuffer — a numeric answer used to allocate a
        // Uint8Array of that size before the cap was consulted,
        // and a missing method threw a raw TypeError.
        // HB-676 addendum 87: the method read itself is guarded
        // like the body/getReader reads above — a throwing
        // arrayBuffer getter escaped raw, and the download
        // resume loop read that raw throw as a mid-stream
        // failure and burned its whole resume budget on a
        // malformed response. An unreadable method is the
        // same structured refusal as no method, at once.
        let arrayBufferMethod;
        try {
            arrayBufferMethod = response.arrayBuffer;
        }
        catch {
            throw new errors_js_1.KernelError(label.includes('upload') ? 'service/invalid-response' : 'service/download-failed', `${label} response arrayBuffer could not be read`, {});
        }
        if (typeof arrayBufferMethod !== 'function') {
            throw new errors_js_1.KernelError(label.includes('upload') ? 'service/invalid-response' : 'service/download-failed', `${label} response carried no arrayBuffer method`, {});
        }
        // HB-676 addendum 100: the arrayBuffer() invocation
        // is guarded like the reader read (addendum 89) —
        // a real arrayBuffer() never throws synchronously
        // (its failures reject), so a synchronous throw is
        // a malformed response, refused at once instead of
        // burning the download resume budget (or masquerading
        // as a per-host upload failure). An asynchronously
        // rejecting call keeps the resume discipline.
        const rawBuffered = (await this.bodyWithTimeout(signal, () => {
            let pending;
            try {
                pending = arrayBufferMethod.call(response);
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-response', `${label} response arrayBuffer threw synchronously`, {});
            }
            // fix2539 (HB-676 addendum 281): the buffer was
            // judged, the Promise carrying it was not — a
            // lawful ArrayBuffer inside a Promise carrying a
            // definitive refusal field was accepted as the
            // body. The Promise is judged before adoption
            // and settled first so its rejection cannot
            // orphan; the refusal takes this leg's verdict.
            if (hasDefinitiveRefusal(pending)) {
                (0, thenable_js_1.settleThenable)(pending);
                return Promise.reject(new errors_js_1.KernelError(label.includes('upload') ? 'service/invalid-response' : 'service/download-failed', `${label} response arrayBuffer Promise carried a definitive refusal`, {}));
            }
            return pending;
        })).value;
        if (!isArrayBufferValue(rawBuffered)) {
            throw new errors_js_1.KernelError(label.includes('upload') ? 'service/invalid-response' : 'service/download-failed', `${label} response arrayBuffer did not answer an ArrayBuffer`, {});
        }
        // HB-676 addendum 96: a detached ArrayBuffer still
        // passes instanceof, and viewing it throws a raw
        // TypeError the resume loop read as a mid-stream
        // failure, burning the whole budget. An unreadable
        // buffer is the same structured refusal as no
        // buffer, at once.
        let buffered;
        try {
            const detached = rawBuffered.detached === true;
            if (detached) {
                throw new Error('detached');
            }
            buffered = new Uint8Array(rawBuffered);
        }
        catch {
            throw new errors_js_1.KernelError(label.includes('upload') ? 'service/invalid-response' : 'service/download-failed', `${label} response arrayBuffer answered an unreadable buffer`, {});
        }
        if (trueByteLength(buffered) > limit) {
            throw new errors_js_1.KernelError('service/media-too-large', `${label} exceeded the limit of ${limit} bytes`, { limit });
        }
        // HB-1004 addendum 205: the fallback returns a copy,
        // never a view over the fetch's own ArrayBuffer —
        // the stream and encrypted paths already hand back
        // owned bytes, but this view let a caller's mutation
        // of a plaintext download rewrite the buffer a
        // later fetch answering the same ArrayBuffer would
        // be judged against.
        return buffered.slice();
    }
}
exports.MediaService = MediaService;
//# sourceMappingURL=media.js.map