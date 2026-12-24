"use strict";
// Media download readiness classifier (D-1475-B).
//
// A pure inspection helper: given a message in either of the shapes
// this tree already uses — the wire-shaped message object (media
// under `imageMessage` / `videoMessage` / …, wrappers under
// `viewOnceMessage` / `ephemeralMessage` / …) or the parsed shape
// produced by the message reader (content under `content`, media
// fields directly on the content entry) — it unwraps the wrapper
// chain and reports whether a media download can actually be
// attempted: a media node is present, it carries a media key, and it
// carries a location to fetch from (a direct path or a url). A
// location message needs no download and is ready on its own.
//
// The classifier performs no I/O, never throws on malformed input,
// and bounds its work: at most 16 wrapper layers are unwrapped and a
// visited set stops wrapper cycles, so hostile or corrupt message
// graphs terminate with an 'unavailable' verdict instead of hanging.
Object.defineProperty(exports, "__esModule", { value: true });
exports.computeMediaMetadata = exports.sniffMediaContainer = exports.gifImageDimensions = exports.pngImageDimensions = exports.jpegFrameDimensions = exports.computeVideoMetadata = exports.computeAudioDurationSeconds = exports.inspectMediaDownload = exports.getMediaType = void 0;
const safe_render_js_1 = require("../kernel/safe-render.js");
const media_js_1 = require("./media.js");
const ogg_opus_js_1 = require("./ogg-opus.js");
const MAX_UNWRAP_DEPTH = 16;
/** Largest fileLength the verdict carries: the downloader's 1 GiB ceiling (HB-974 addendum 29). */
const MAX_FILE_LENGTH = 1024 * 1024 * 1024;
/** Envelope view-once version marks this tree's parser emits (HB-687 addendum 1) — the same set the downloader recognises. */
const VIEW_ONCE_VERSIONS = new Set(['v1', 'v2', 'v2ext']);
const WRAPPER_KEYS = [
    'deviceSentMessage',
    'ephemeralMessage',
    'documentWithCaptionMessage',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
    'editedMessage',
    'associatedChildMessage',
    // Recorded envelope keys the classifier previously did not know
    // (F1): each wraps an inner message under the same `message`
    // slot as the envelopes above, so descent is identical — without
    // them the wrapped media was reported 'missing-media'.
    'lottieStickerMessage',
    'audioStickerMessage',
    'groupMentionedMessage',
    'spoilerMessage'
];
const VIEW_ONCE_WRAPPERS = new Set(['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension']);
/** Envelopes whose very presence marks the wrapped content as spoiler-hidden (F1). */
const SPOILER_WRAPPERS = new Set(['spoilerMessage']);
const MEDIA_KEYS = [
    ['imageMessage', 'image'],
    ['videoMessage', 'video'],
    ['audioMessage', 'audio'],
    ['documentMessage', 'document'],
    ['stickerMessage', 'sticker'],
    // HB-984 addendum 11 (fix1931): a sticker pack carries the
    // same key/location/hash download material as any media
    // record — without these candidates a complete pack
    // reported missing-media and no media type.
    ['stickerPackMessage', 'sticker-pack'],
    ['stickerPack', 'sticker-pack'],
    ['image', 'image'],
    ['video', 'video'],
    ['audio', 'audio'],
    ['document', 'document'],
    ['sticker', 'sticker']
];
const LOCATION_KEYS = ['locationMessage', 'liveLocationMessage', 'location'];
const VIEW_ONCE_STUB_PATTERN = /view[_ -]?once[_ -]?unavailable/i;
const ABSENT_STUB_PATTERN = /message absent from node/i;
// HB-1004 addendum 217: the byte probe is judged per field —
// a revoked-proxy media key used to throw inside the guarded
// outer catch and degrade the whole inspection to a generic
// absent verdict, discarding the specific missing-key reason
// and the media type the readable fields already proved.
const isBytes = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
const isRecord = (value) => {
    // HB-1004 addendum 182: the shape probe itself is guarded —
    // Array.isArray / instanceof on a revoked proxy throws, and
    // an unprobeable value names no record.
    try {
        return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array);
    }
    catch {
        return false;
    }
};
/** One guarded field read: an unreadable field reads as absent (HB-1004 addendum 182). */
const readField = (node, key) => {
    try {
        return node[key];
    }
    catch {
        return undefined;
    }
};
// fix2190 (HB-984 addendum 12): a record or bytes value
// carrying a definitive refusal field — acknowledged:false
// or a present, non-empty error/errors — states its own
// failure, so lawful media riding beside it must not
// inspect as ready or classify as a media type. An
// unreadable refusal field reads as absent, like every
// other field on this surface (HB-1004 addendum 217): a
// revoked-proxy media key keeps its specific
// missing-media-key verdict instead of degrading the
// whole inspection to missing-media.
const hasDefinitiveRefusal = (value) => {
    try {
        if (value === null || typeof value !== 'object') {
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
        return false;
    }
};
// HB-1018 addendum 15: a whitespace-only mimetype names no type
// and is dropped from the verdict, like the empty string.
// Addendum 25: a C0/DEL-bearing mimetype names no type either —
// controls are not whitespace, so the trim check alone let them
// ride into the verdict verbatim.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const nonEmptyString = (value) => 
// HB-982 addendum 42: an overlong mimetype names no type
// either — a 1.000.000-char mimetype rode into the verdict
// verbatim.
typeof value === 'string' && value.length <= 256 && value.trim().length > 0 && !CONTROL.test(value) ? value : undefined;
// HB-1004 addendum 68: an own 'length'/'byteLength' property
// shadows the typed-array accessors, so a 1-byte key could claim
// 32 and earn a 'ready' verdict its copy cannot fulfil (and a
// real 32-byte key claiming 1 was refused). The prototype
// getter reports the view's real length.
const typedArrayLengthGetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'length')?.get;
const trueByteLength = (value) => {
    // HB-1004 addendum 144: the intrinsic getter throws on a
    // Proxy-wrapped view; report -1 so the key/hash gates
    // classify it as missing instead of degrading the whole
    // inspection to a generic absent verdict.
    try {
        return typedArrayLengthGetter === undefined ? value.length : typedArrayLengthGetter.call(value);
    }
    catch {
        return -1;
    }
};
const finiteNumber = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
/** Stub parameters scanned for an unavailable reason (HB-982 addendum 18): the recorded stubs name their reason in the first entries, so the scan stops at this bound instead of spreading a peer-sized array whole. */
const MAX_STUB_PARAMETERS_SCANNED = 64;
/** HB-982 addendum 57: raw stub entries examined per node — the scanned cap counts string parameters actually tested, so non-string entries ahead of a real stub no longer spend it; this separate budget keeps the scan bounded. */
const MAX_STUB_PARAMETERS_EXAMINED = 8192;
// HB-1004 addendum 343: `Array.isArray` runs a revoked
// proxy's getPrototypeOf trap and throws — the memo probes
// below sat outside the stub walk's guard, so the raw throw
// degraded the whole inspection to message-absent. A value
// that cannot answer its own shape is not an array here.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
/** The unavailable-stub reason a node declares through its stub parameters, when it declares one. fix1273 (HB-982 addendum 167): a descent probe passes its shared budget so the entries this scan examines are charged to it — uncharged, the per-node stub cap multiplied by the descent node cap into tens of millions of iterations inside one inspection. */
const stubReason = (node, budget) => {
    // HB-1004 addendum 182: the stub read is guarded per field —
    // a throwing messageStubParameters getter (or a proxy array
    // whose iteration throws) used to discard the whole
    // inspection; an unreadable stub declares no reason.
    const raw = readField(node, 'messageStubParameters');
    // fix1273: one inspection scans a shared stub array
    // once — the memo is keyed on the array itself, so
    // nodes sharing it share the verdict.
    if (budget !== undefined && isArrayValue(raw) && budget.stubMemo.has(raw)) {
        return budget.stubMemo.get(raw);
    }
    const params = [];
    try {
        if (Array.isArray(raw)) {
            // HB-982 addendum 57: collect up to the scanned cap of
            // STRING parameters — taking the first 64 raw entries let
            // 64 non-strings shadow the stub reason behind them.
            let examined = 0;
            for (const entry of raw) {
                examined += 1;
                if (budget !== undefined) {
                    if (budget.examined >= MAX_DESCENT_EXAMINED) {
                        break;
                    }
                    budget.examined += 1;
                }
                if (examined > MAX_STUB_PARAMETERS_EXAMINED || params.length >= MAX_STUB_PARAMETERS_SCANNED) {
                    break;
                }
                if (typeof entry === 'string') {
                    params.push(entry);
                }
            }
        }
        else if (typeof raw === 'string') {
            params.push(raw);
        }
    }
    catch {
        return undefined;
    }
    let reason;
    for (const param of params) {
        if (typeof param !== 'string') {
            continue;
        }
        // HB-982 addendum 57: a stub reason is a short phrase; an
        // overlong parameter is not pattern-scanned whole.
        if (param.length > 1024) {
            continue;
        }
        if (VIEW_ONCE_STUB_PATTERN.test(param)) {
            reason = 'view-once-unavailable';
            break;
        }
        if (ABSENT_STUB_PATTERN.test(param)) {
            reason = 'message-absent';
            break;
        }
    }
    if (budget !== undefined && isArrayValue(raw)) {
        budget.stubMemo.set(raw, reason);
    }
    return reason;
};
/** The recorded context spoiler flag of one node (D-1506-A), shape-guarded. */
const spoilerOf = (node) => {
    // HB-1004 addendum 182: both reads are guarded — a throwing
    // contextInfo (or isSpoiler) getter used to degrade the
    // whole inspection to message-absent; unreadable is unspoiled.
    // HB-687 addendum 2: the content shape carries the mark on
    // the media record itself (`spoiler: true`, the form
    // mediaSpoilerOf reads) — judging only the wire context
    // flag reported such media unspoiled, and host blur policy
    // keyed on this verdict showed it bare.
    if (readField(node, 'spoiler') === true) {
        return true;
    }
    const context = readField(node, 'contextInfo');
    return isRecord(context) && readField(context, 'isSpoiler') === true;
};
const findMedia = (node) => {
    // fix2190 (HB-984 addendum 12): a node carrying a
    // definitive refusal field names no media, whatever
    // slots ride beside the refusal.
    if (hasDefinitiveRefusal(node)) {
        return undefined;
    }
    // HB-984 addendum 2: candidates are collected in the
    // established order and the first COMPLETE one wins — a
    // first record missing its key or location used to shadow
    // a complete sibling and report the message unavailable.
    // Completeness is the stickerAudio/product discipline
    // below: a usable key (or the plaintext hash pair) plus a
    // location. When no candidate is complete, the first one
    // is reported so the unavailable verdict names the same
    // record it always did.
    const candidates = [];
    // Instant media keys (D-1506-B, recorded classification): an
    // instant image classifies as image; an instant video classifies
    // as gif when its gifPlayback flag is set, as video otherwise.
    // HB-1004 addendum 182: every slot read is guarded — an
    // unreadable slot is no candidate, never a discarded verdict.
    const instantImage = readField(node, 'instantImageMessage');
    if (isRecord(instantImage)) {
        candidates.push({ mediaType: 'image', record: instantImage });
    }
    const instantVideo = readField(node, 'instantVideoMessage');
    if (isRecord(instantVideo)) {
        candidates.push({ mediaType: readField(instantVideo, 'gifPlayback') === true ? 'gif' : 'video', record: instantVideo });
    }
    // Sticker envelopes carrying their media fields directly instead
    // of an inner `message` (F1): a lottie sticker classifies as a
    // sticker, and so does the sticker half of an audio sticker. A
    // record without media fields is not classified here — the
    // wrapper descent below handles its inner message instead.
    for (const key of ['lottieStickerMessage', 'audioStickerMessage']) {
        const value = readField(node, key);
        if (isRecord(value) &&
            (readField(value, 'mediaKey') !== undefined || readField(value, 'url') !== undefined || readField(value, 'directPath') !== undefined)) {
            candidates.push({ mediaType: 'sticker', record: value });
        }
    }
    for (const [key, mediaType] of MEDIA_KEYS) {
        const value = readField(node, key);
        if (isRecord(value)) {
            // HB-984 addendum 9: a regular gif is a
            // videoMessage carrying gifPlayback and a
            // voice note an audioMessage carrying
            // ptt — the flag read the instant path
            // above already takes. Without it the
            // classifier answered 'video'/'audio'
            // for the two shapes whose host policy
            // (autoplay, voice-note UI) keys on the
            // distinction, and 'ptt' was unreachable.
            const flaggedType = mediaType === 'video' && readField(value, 'gifPlayback') === true
                ? 'gif'
                : mediaType === 'audio' && readField(value, 'ptt') === true
                    ? 'ptt'
                    : mediaType;
            candidates.push({ mediaType: flaggedType, record: value });
        }
    }
    // HB-1004 addendum 17: the completeness extraction is the
    // ONE read of the record's fields — returning it with the
    // candidate keeps the caller from re-reading flipping
    // getters and judging a different record than the one
    // that proved complete.
    let first;
    for (const candidate of candidates) {
        const extracted = extractMedia(candidate.record, candidate.mediaType);
        // fix2190 (HB-984 addendum 12): a definitive
        // candidate falls outright — it neither wins nor
        // names the pending verdict, so a clean sibling
        // (or the missing-media verdict) stands instead.
        if (extracted.definitive) {
            continue;
        }
        first ??= { ...candidate, extracted };
        if ((extracted.hasKey || isPlaintextMedia(extracted.media)) && extracted.hasLocation && extracted.hasHash) {
            return { ...candidate, extracted };
        }
    }
    // HB-984 addendum 8: an incomplete main candidate no
    // longer shadows the nested slots below — returning it
    // here reported missing-media-key for a node whose
    // stickerAudio/product half was complete. The nested
    // blocks judge first; the incomplete candidate stands
    // only when no nested half is complete either.
    // Sound stickers (HB-984): the parsed shape nests the two media
    // halves under `stickerAudio` instead of a top-level media key,
    // so the walk above never classified them and a fully keyed,
    // located sound sticker reported 'missing-media'. Report the
    // first COMPLETE half, sticker before audio: a half counts only
    // when it carries what a download needs — a usable key (or the
    // plaintext hash pair, the HB-633 addendum 4 exception) plus a
    // location — so an incomplete sticker never shadows a complete
    // audio half, and when neither half is complete the message
    // stays 'missing-media' as before.
    const stickerAudio = readField(node, 'stickerAudio');
    if (isRecord(stickerAudio) && !hasDefinitiveRefusal(stickerAudio)) {
        for (const [slot, mediaType] of [['sticker', 'sticker'], ['audio', 'audio']]) {
            const half = readField(stickerAudio, slot);
            if (!isRecord(half)) {
                continue;
            }
            // HB-1004 addendum 166: the completeness extraction
            // rides with the candidate exactly as on the main
            // path above — returning only the record let the
            // caller re-extract and judge a second, possibly
            // flipped, read of the half that just proved complete.
            const extracted = extractMedia(half, mediaType);
            if ((extracted.hasKey || isPlaintextMedia(extracted.media)) && extracted.hasLocation && extracted.hasHash) {
                return { mediaType, record: half, extracted };
            }
        }
    }
    // Product image (HB-984 addendum 1): the parsed shape nests the
    // product's media under `product.image`, another slot the walk
    // above never classified, so a fully keyed, located product
    // image reported 'missing-media' and getMediaType returned
    // undefined even though 'product' is a recorded media type.
    // The stickerAudio completeness discipline applies: the image
    // counts only when it carries what a download needs — a usable
    // key (or the plaintext hash pair) plus a location the
    // downloader accepts — so a product without a complete image
    // stays 'missing-media' as before.
    const product = readField(node, 'product');
    const productImage = isRecord(product) && !hasDefinitiveRefusal(product) ? readField(product, 'image') : undefined;
    if (isRecord(productImage)) {
        const image = productImage;
        // HB-1004 addendum 166: same single-read discipline as
        // the stickerAudio branch — the extraction that proved
        // completeness is the one the caller judges.
        const extracted = extractMedia(image, 'product');
        if ((extracted.hasKey || isPlaintextMedia(extracted.media)) && extracted.hasLocation && extracted.hasHash) {
            return { mediaType: 'product', record: image, extracted };
        }
    }
    if (first !== undefined) {
        return first;
    }
    return undefined;
};
/**
 * The media type of a message-shaped value (D-1506-B): the same
 * wrapper descent and key classification the download inspection
 * uses, reporting only the type. Unclassifiable or malformed input
 * yields undefined; the walk is bounded and cycle-guarded exactly
 * like the inspection's.
 */
const getMediaType = (input) => {
    const visited = new Set();
    let current = input;
    // HB-1004 addendum 124: the walk never throws — a throwing
    // getter anywhere in the graph (an imageMessage accessor
    // above all) degrades to "unclassifiable", not a raw escape.
    try {
        return getMediaTypeWalk(visited, current);
    }
    catch {
        return undefined;
    }
};
exports.getMediaType = getMediaType;
/**
 * One descent step's candidates in the established order
 * (wrapper fields, then `content`, then `message`), each slot
 * snapshotted exactly once (HB-1004 addendum 26).
 */
const descentCandidates = (node) => {
    // HB-1004 addendum 182: the slot reads are guarded like
    // findMedia's — an unreadable descent slot is no candidate.
    const candidates = [];
    for (const key of WRAPPER_KEYS) {
        const value = readField(node, key);
        if (isRecord(value)) {
            // fix2190 (HB-984 addendum 12): a wrapper
            // carrying a definitive refusal field is not
            // descended into — its inner media does not
            // inspect as ready under a refused envelope.
            if (hasDefinitiveRefusal(value)) {
                continue;
            }
            const inner = readField(value, 'message');
            const next = isRecord(inner) ? inner : value;
            if (!hasDefinitiveRefusal(next)) {
                candidates.push({ next, wrapper: key });
            }
        }
    }
    const content = readField(node, 'content');
    if (isRecord(content) && !hasDefinitiveRefusal(content)) {
        candidates.push({ next: content });
    }
    const message = readField(node, 'message');
    if (isRecord(message) && !hasDefinitiveRefusal(message)) {
        candidates.push({ next: message });
    }
    return candidates;
};
/** True when the found candidate can actually be downloaded (usable key or plaintext pair, plus a location). */
const isCompleteFound = (found) => {
    const extracted = found.extracted ?? extractMedia(found.record, found.mediaType);
    return (extracted.hasKey || isPlaintextMedia(extracted.media)) && extracted.hasLocation && extracted.hasHash;
};
/**
 * HB-984 addendum 4: verdict tiers for the descent choice. A
 * complete verdict (downloadable media, or a location for the
 * inspection) outranks an incomplete one (media missing its key
 * or location, or a stub): counting an incomplete candidate as
 * verdict-reaching let its branch win the descent over a sibling
 * branch carrying complete media. For the media-type walk a
 * location names no type, so only media tiers count there.
 */
const nodeVerdictTier = (node, forMediaType, budget) => {
    // fix2190 (HB-984 addendum 12): a definitive node
    // reaches no verdict tier, stub included.
    if (hasDefinitiveRefusal(node)) {
        return 0;
    }
    const found = findMedia(node);
    if (found !== undefined && isCompleteFound(found)) {
        return 2;
    }
    if (!forMediaType && findLocation(node) !== undefined) {
        return 2;
    }
    if (found !== undefined) {
        return 1;
    }
    if (!forMediaType && stubReason(node, budget) !== undefined) {
        return 1;
    }
    return 0;
};
// HB-982 addendum 117: one examined budget shared by
// every descent probe of an inspection — the per-probe
// memo alone let the two tiers × every candidate ×
// every level re-examine the same nodes without bound
// (a 37-node DAG paid 17k field reads). Past the budget
// the probe answers "no verdict this way" and the walk
// falls back to its first candidate, still bounded by
// the depth and cycle guards.
const MAX_DESCENT_EXAMINED = 8192;
const leadsToVerdictTier = (node, budget, memo, minTier, forMediaType, descentBudget) => {
    if (budget < 0) {
        return false;
    }
    const seenBudget = memo.get(node);
    if (seenBudget !== undefined && seenBudget >= budget) {
        return false;
    }
    memo.set(node, budget);
    if (descentBudget.examined >= MAX_DESCENT_EXAMINED) {
        return false;
    }
    descentBudget.examined += 1;
    // fix2190 (HB-984 addendum 12): the probe does not
    // descend through a definitive node either.
    if (hasDefinitiveRefusal(node)) {
        return false;
    }
    if (nodeVerdictTier(node, forMediaType, descentBudget) >= minTier) {
        return true;
    }
    if (budget === 0) {
        return false;
    }
    return descentCandidates(node).some((candidate) => leadsToVerdictTier(candidate.next, budget - 1, memo, minTier, forMediaType, descentBudget));
};
/** The descent candidate to follow: the first reaching a complete verdict within the remaining descents, else the first reaching any verdict, else the first (so depth/cycle verdicts land as before). */
const pickDescent = (node, remainingDescents, forMediaType, visited, descentBudget) => {
    const candidates = descentCandidates(node);
    for (const minTier of [2, 1]) {
        // HB-984 addendum 7: the probe memo is seeded with
        // the walk's visited set — a branch leading back
        // to an ancestor was judged by what that ancestor
        // could reach through a sibling the walk never
        // took, outranking a directly complete branch
        // and landing the walk on its own cycle verdict.
        // A visited node reaches no verdict for the probe:
        // the walk itself stops there.
        const memo = new Map([[node, remainingDescents]]);
        for (const seen of visited) {
            memo.set(seen, remainingDescents);
        }
        for (const candidate of candidates) {
            if (leadsToVerdictTier(candidate.next, remainingDescents - 1, memo, minTier, forMediaType, descentBudget)) {
                return candidate;
            }
        }
    }
    return candidates[0];
};
const getMediaTypeWalk = (visited, start) => {
    let current = start;
    // HB-984 addendum 4: an incomplete candidate no longer ends
    // the walk — its type is remembered as the fallback while
    // the descent looks for a complete candidate, exactly as
    // the inspection keeps its incomplete verdict pending.
    let incompleteType;
    const descentBudget = { examined: 0, stubMemo: new Map() };
    for (let depth = 0; depth <= MAX_UNWRAP_DEPTH; depth++) {
        if (!isRecord(current) || visited.has(current)) {
            return incompleteType;
        }
        // fix2190 (HB-984 addendum 12): a definitive node
        // classifies nothing below it.
        if (hasDefinitiveRefusal(current)) {
            return incompleteType;
        }
        visited.add(current);
        const found = findMedia(current);
        if (found !== undefined) {
            if (isCompleteFound(found)) {
                return found.mediaType;
            }
            incompleteType ??= found.mediaType;
        }
        const descent = pickDescent(current, MAX_UNWRAP_DEPTH - depth, true, visited, descentBudget);
        if (descent === undefined) {
            return incompleteType;
        }
        current = descent.next;
    }
    return incompleteType;
};
const findLocation = (node) => {
    // fix2190 (HB-984 addendum 12): a node carrying a
    // definitive refusal field names no location either.
    if (hasDefinitiveRefusal(node)) {
        return undefined;
    }
    for (const key of LOCATION_KEYS) {
        // HB-1004 addendum 182: guarded reads — an unreadable
        // location slot or coordinate names no location.
        const value = readField(node, key);
        if (!isRecord(value) || hasDefinitiveRefusal(value)) {
            continue;
        }
        // HB-609 addendum 59: judge each spelling on its own —
        // `a ?? b` fell through only on null/undefined, so a
        // corrupt degreesLatitude ('bad') shadowed a valid
        // latitude fallback and a sound location reported
        // missing-media.
        // HB-609 addendum 73: the per-spelling judgement covers
        // the coordinate domain too — a finite but out-of-range
        // degreesLatitude (999) won the fallback choice and
        // then failed the range gate below, discarding the
        // valid latitude spelling beside it. An out-of-range
        // spelling reads as absent for the fallback.
        const inRange = (coordinate, bound) => coordinate !== undefined && coordinate >= -bound && coordinate <= bound ? coordinate : undefined;
        const latitude = inRange(finiteNumber(readField(value, 'degreesLatitude')), 90) ?? inRange(finiteNumber(readField(value, 'latitude')), 90);
        const longitude = inRange(finiteNumber(readField(value, 'degreesLongitude')), 180) ?? inRange(finiteNumber(readField(value, 'longitude')), 180);
        // HB-633 addendum 6: coordinates are bound to their
        // domains (the encoder refuses out-of-range values) —
        // an impossible latitude/longitude used to report
        // ready, and shadow a valid live location behind it.
        if (latitude !== undefined &&
            longitude !== undefined &&
            latitude >= -90 &&
            latitude <= 90 &&
            longitude >= -180 &&
            longitude <= 180) {
            return { degreesLatitude: latitude, degreesLongitude: longitude };
        }
    }
    return undefined;
};
// HB-633 addendum 7: a mimetype names a type domain, and the
// verdict's mediaType is the domain it must agree with — an
// image carrying text/html (or a sticker carrying a traversal
// string) used to report ready with that mimetype verbatim.
// The base type (before any parameter list, lowercased) must
// be a well-formed type/subtype token pair inside the media
// type's domain; a document names no single domain, so any
// well-formed pair stands. A mimetype outside its domain is
// dropped from the verdict, like the wrong-length hashes.
const MIMETYPE_BASE_SHAPE = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
const MIMETYPE_PARAMETER_SHAPE = /^[a-z0-9!#$&^_.+-]+=[a-z0-9!#$&^_.+-]+$/i;
const MIMETYPE_CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const MIMETYPE_DOMAINS = {
    image: 'image/',
    video: 'video/',
    audio: 'audio/',
    sticker: 'image/',
    gif: 'video/',
    ptt: 'audio/',
    product: 'image/',
    'thumbnail-image': 'image/',
    'thumbnail-video': 'video/',
    // fix2084 (HB-633 addendum 12): a sticker pack's blob is a
    // zip archive (its plain default below), so its domain is
    // the exact zip type — without an entry it fell through
    // the undefined-domain arm like a document and a complete
    // pack carrying text/html or image/png reported ready
    // with that mimetype verbatim.
    'sticker-pack': 'application/zip',
    // fix2084 (HB-633 addendum 12): the pack thumbnail is an
    // image (its plain default below is image/jpeg) and takes
    // the image domain like every other thumbnail type.
    'thumbnail-sticker-pack': 'image/'
};
// HB-974 addendum 54: the plain default per media type,
// mirroring the proto parse's substitution — a ready
// verdict must carry a mimetype the relay encoder
// accepts, and an absent or out-of-domain one used to
// leave the verdict mimetype-less (or verbatim-broken)
// for the encoder to refuse.
const MIMETYPE_DEFAULTS = {
    image: 'image/jpeg',
    video: 'video/mp4',
    audio: 'audio/ogg',
    document: 'application/octet-stream',
    sticker: 'image/webp',
    gif: 'video/mp4',
    ptt: 'audio/ogg',
    product: 'image/jpeg',
    'thumbnail-image': 'image/jpeg',
    'thumbnail-video': 'video/mp4',
    'group-history': 'application/octet-stream',
    'md-msg-hist': 'application/octet-stream',
    'md-app-state': 'application/octet-stream',
    'sticker-pack': 'application/zip',
    'thumbnail-sticker-pack': 'image/jpeg'
};
// HB-974 addendum 54: the full encoder domain, not the
// base type alone — trim-equality, the length cap, no
// control or lone-surrogate characters, and parameters
// in token=value shape. A padded or parameter-broken
// mimetype used to fit here and fail the relay encode
// the ready verdict promised.
const mimetypeFitsMediaType = (mimetype, mediaType) => {
    const segments = mimetype.split(';');
    const base = segments[0].trim().toLowerCase();
    if (mimetype.length === 0 ||
        mimetype.length > 256 ||
        mimetype !== mimetype.trim() ||
        MIMETYPE_CONTROL.test(mimetype) ||
        !MIMETYPE_BASE_SHAPE.test(base) ||
        segments.slice(1).some((segment) => !MIMETYPE_PARAMETER_SHAPE.test(segment.trim()))) {
        return false;
    }
    const domain = MIMETYPE_DOMAINS[mediaType];
    // fix2084 (HB-633 addendum 12): a domain ending in '/'
    // names a type family (prefix); a domain without it
    // names one exact type, so application/zipx does not
    // fit the sticker-pack zip domain by prefix alone.
    return domain === undefined || (domain.endsWith('/') ? base.startsWith(domain) : base === domain);
};
const extractMedia = (record, mediaType) => {
    const media = {};
    // HB-1004 addenda 8 + 17: snapshot every field exactly
    // once and copy byte fields into the result. Re-reading a
    // hash for the assignment let a getter validate as a
    // 32-byte digest and assign a plain object, breaking the
    // never-throws contract downstream; aliasing the input
    // buffers let later mutation rewrite the verdict.
    // HB-1004 addendum 182: the snapshot reads are guarded — an
    // unreadable field reads as absent, so the key/location
    // verdicts below judge it instead of discarding the verdict.
    const key = readField(record, 'mediaKey');
    const directPathInput = readField(record, 'directPath');
    const urlInput = readField(record, 'url');
    const mimetypeInput = readField(record, 'mimetype');
    const fileSha256Input = readField(record, 'fileSha256');
    const fileEncSha256Input = readField(record, 'fileEncSha256');
    const fileLengthInput = readField(record, 'fileLength');
    // Only a non-empty byte key is usable by a download: a string key
    // cannot be handed to the downloader as-is, so counting it as
    // present would report a 'ready' verdict whose media carries no
    // key at all (HB-633). A string key classifies as missing, like
    // the empty string already did.
    // The key must be exactly 32 bytes (HB-633 addendum 2): the
    // downloader rejects any other length and the upload path is
    // equally strict, so a shorter or longer byte key classifies as
    // missing instead of earning a 'ready' verdict it cannot fulfil.
    const hasKey = isBytes(key) && trueByteLength(key) === 32;
    if (hasKey) {
        media.mediaKey = new Uint8Array(key);
    }
    // HB-633 addendum 5: a locator counts only when the downloader
    // would accept its shape — a relative or parent-segment
    // directPath, and an http or off-allowlist url, are refused by
    // resolveDownloadUrl before any fetch, so counting them as a
    // location earned a 'ready' verdict the returned media could
    // not fulfil. An invalid locator is dropped from the returned
    // media (the addendum 3 discipline for hashes), so a valid
    // companion locator is what a host hands the downloader —
    // the downloader gives directPath absolute priority, and an
    // invalid one riding along would shadow a valid url.
    // HB-878 addendum 32 (fix1672): the mirror judges the
    // server-issued domain the download gate widened to in
    // fix1508 — the WithQuery predicate refused the genuine
    // base64-query and full-URL locators, so media the
    // downloader accepts read as missing-media-location. The
    // normalised form is what the verdict carries.
    const directPath = (0, media_js_1.normalizeServerIssuedDirectPath)(directPathInput);
    if (directPath !== undefined) {
        media.directPath = directPath;
    }
    let url = (0, media_js_1.isValidMediaDownloadUrl)(urlInput) ? urlInput : undefined;
    // HB-878 addendum 11: the two locators name ONE blob — a
    // url whose pathname disagrees with the directPath used
    // to report ready beside it, so a host handing both to
    // the downloader (or a proto) carried two different
    // blobs' addresses. The directPath is the locator the
    // downloader prefers, so the disagreeing url is dropped.
    // HB-878 addendum 32 (fix1672): agreement compares the
    // normalised directPath's pathname — the raw comparison
    // could never match a query-carrying directPath against
    // a url pathname, so every agreeing query pair lost
    // its url.
    if (url !== undefined && directPath !== undefined) {
        let pathname;
        try {
            pathname = new URL(url).pathname;
        }
        catch {
            pathname = undefined;
        }
        const directPathname = directPath.includes('?') ? directPath.slice(0, directPath.indexOf('?')) : directPath;
        if (pathname !== directPathname) {
            url = undefined;
        }
    }
    if (url !== undefined) {
        media.url = url;
    }
    const mimetype = nonEmptyString(mimetypeInput);
    // HB-974 addendum 54: an absent or out-of-domain
    // mimetype substitutes the media type's plain
    // default (the proto parse's discipline) — the
    // verdict's media is what the host relays, and the
    // encoder refuses both the missing and the broken
    // forms this used to surface.
    media.mimetype = mimetype !== undefined && mimetypeFitsMediaType(mimetype, mediaType) ? mimetype : MIMETYPE_DEFAULTS[mediaType];
    // The hashes must be exactly 32 bytes too (HB-633 addendum 3):
    // the downloader rejects any other length, so returning a
    // shorter or longer digest would earn a 'ready' verdict the
    // returned media cannot fulfil — a wrong-length hash is not
    // returned, like the string key in HB-633 proper.
    if (isBytes(fileSha256Input) && trueByteLength(fileSha256Input) === 32) {
        media.fileSha256 = new Uint8Array(fileSha256Input);
    }
    if (isBytes(fileEncSha256Input) && trueByteLength(fileEncSha256Input) === 32) {
        media.fileEncSha256 = new Uint8Array(fileEncSha256Input);
    }
    // HB-974 addendum 18: a file length is a byte count —
    // a fractional value used to be truncated silently
    // (1.9 reported as 1) and an astronomical one (1e21)
    // reported verbatim under a ready verdict. Outside
    // the safe-integer domain the length is omitted, like
    // a wrong-length hash.
    // HB-974 addendum 29: the range carries the downloader's
    // own ceiling — a length past the 1 GiB download cap
    // names no blob this tree would fetch, so it is omitted
    // the same way instead of riding into a ready verdict.
    // HB-974 addendum 51: the floor matches the encoder
    // domain too — 0 is outside 1..1 GiB, and carrying it
    // verbatim earned a ready verdict whose relay encode
    // refused the very media the inspector cleared.
    const fileLength = finiteNumber(fileLengthInput);
    if (fileLength !== undefined && Number.isSafeInteger(fileLength) && fileLength >= 1 && fileLength <= MAX_FILE_LENGTH) {
        media.fileLength = fileLength;
    }
    // HB-982 addendum 107: the plaintext digest is part of a
    // complete media description — a record whose fileSha256
    // is absent or wrong-length downloads on MAC alone but
    // cannot be relayed or verified against its advertised
    // digest, so it surfaces incomplete (missing-media-hash)
    // instead of earning a plain ready verdict.
    // fix2190 (HB-984 addendum 12): the slot record and
    // its credential bytes are judged on the raw reads —
    // the copies above shed any refusal field attached to
    // them.
    const definitive = hasDefinitiveRefusal(record) ||
        hasDefinitiveRefusal(key) ||
        hasDefinitiveRefusal(fileSha256Input) ||
        hasDefinitiveRefusal(fileEncSha256Input);
    return {
        media,
        hasKey: hasKey && !definitive,
        hasLocation: !definitive && (directPath !== undefined || url !== undefined),
        hasHash: !definitive && media.fileSha256 !== undefined,
        definitive
    };
};
/**
 * Whether the extracted media describes a plaintext blob (HB-633
 * addendum 4, mirroring the downloader's HB-724 rule in media.ts):
 * the encrypted-blob hash equalling the plaintext hash means the
 * blob was stored unencrypted, so the downloader fetches it
 * without a media key — the inspector must not demand one either.
 * Both hashes reach this helper only when extractMedia found
 * them to be exactly 32 bytes.
 */
const isPlaintextMedia = (media) => {
    const plain = media.fileSha256;
    const enc = media.fileEncSha256;
    if (plain === undefined || enc === undefined || plain.byteLength !== enc.byteLength) {
        return false;
    }
    return plain.every((byte, index) => byte === enc[index]);
};
const inspectMediaDownload = (input) => {
    const wrappers = [];
    let viewOnce = false;
    let spoiler = false;
    // HB-982 addendum 43: EVERY descent counts toward the depth
    // cap — the wrapper-only count let a 200.000-deep
    // content/message chain walk whole (the visited set only
    // stops cycles). getMediaType already counts all descents.
    let descents = 0;
    const visited = new Set();
    const descentBudget = { examined: 0, stubMemo: new Map() };
    let current = input;
    const unavailable = (reason, mediaType) => {
        const result = { status: 'unavailable', reason, viewOnce, spoiler, wrappers: [...wrappers] };
        if (mediaType !== undefined) {
            result.mediaType = mediaType;
        }
        return result;
    };
    // HB-1004 addendum 124: the inspection never throws (its
    // documented contract) — a throwing getter anywhere in the
    // walk (a viewOnce accessor above all) degrades to the
    // unavailable verdict with whatever wrappers/flags were
    // already established, never a raw escape.
    // HB-984 addendum 3: an incomplete candidate's verdict is
    // held pending while the walk continues to the location and
    // the descent — it stands only when nothing complete is
    // reachable. The first incomplete candidate met names it.
    // HB-984 addendum 6: a stub verdict is pending in the
    // same slot — the first tier-1 verdict met (stub or
    // incomplete media) names the fallback, and a complete
    // media or location found later in the walk outranks
    // it, exactly as the descent tiers rank them.
    let pending;
    const pendingVerdict = () => pending !== undefined ? unavailable(pending.reason, pending.mediaType) : unavailable('message-absent');
    try {
        for (;;) {
            if (!isRecord(current)) {
                return pending !== undefined ? pendingVerdict() : unavailable('message-absent');
            }
            if (visited.has(current)) {
                return pending !== undefined ? pendingVerdict() : unavailable('wrapper-cycle');
            }
            visited.add(current);
            // Only a genuinely truthy marker counts (HB-687): falsy wire
            // values such as 0, null or '' mean the flag is unset, so
            // treating mere presence as a mark would condemn ordinary
            // messages as view-once. The recorded truthy forms are the
            // boolean true and the numeric 1.
            // HB-687 addendum 1: the envelope version strings this
            // tree's own parser emits ('v1' | 'v2' | 'v2ext') are
            // marks too — the downloader has always recognised them,
            // and an inspector flag of false on such a message
            // misled host policy keyed on it. The media-level
            // numeric reading below keeps its recorded form.
            const viewOnceFlag = readField(current, 'viewOnce');
            if (viewOnceFlag === true || viewOnceFlag === 1 || (typeof viewOnceFlag === 'string' && VIEW_ONCE_VERSIONS.has(viewOnceFlag))) {
                viewOnce = true;
            }
            if (spoilerOf(current)) {
                spoiler = true;
            }
            // fix2190 (HB-984 addendum 12): a definitive node
            // ends the walk unavailable — media below a refused
            // record does not inspect as ready, and an earlier
            // pending verdict still names the fallback.
            if (hasDefinitiveRefusal(current)) {
                return pending !== undefined ? pendingVerdict() : unavailable(viewOnce ? 'view-once-unavailable' : 'missing-media');
            }
            // HB-984 addendum 6: the stub no longer closes
            // the walk — a wrapper node carrying a stub AND
            // complete media below it answered the stub
            // verdict without descending. The stub stands
            // only when nothing complete is reachable.
            // HB-984 addendum 5: the same discipline holds
            // within one node — complete media or a location
            // on the stub's own node outranks the stub
            // verdict below instead of being discarded by it.
            const stub = stubReason(current, descentBudget);
            if (stub !== undefined) {
                pending ??= { reason: stub };
            }
            const found = findMedia(current);
            if (found !== undefined) {
                const mediaViewOnceFlag = readField(found.record, 'viewOnce');
                if (mediaViewOnceFlag === true || mediaViewOnceFlag === 1) {
                    viewOnce = true;
                }
                if (spoilerOf(found.record)) {
                    spoiler = true;
                }
                const { media, hasKey, hasLocation, hasHash } = found.extracted ?? extractMedia(found.record, found.mediaType);
                // The plaintext exception (HB-633 addendum 4): a blob
                // whose hashes prove it was stored unencrypted downloads
                // fine with NO media key (MediaService.downloadMedia),
                // so reporting it 'missing-media-key' here contradicted
                // the downloader and made hosts skip media that would
                // have downloaded.
                // HB-982 addendum 107: a keyed, located record whose
                // plaintext digest is absent or wrong-length is
                // incomplete the same way — it cannot be verified
                // or relayed, so it does not earn a plain ready.
                if ((hasKey || isPlaintextMedia(media)) && hasLocation && hasHash) {
                    return { status: 'ready', reason: 'ready', viewOnce, spoiler, wrappers: [...wrappers], mediaType: found.mediaType, media };
                }
                pending ??= {
                    reason: !hasKey && !isPlaintextMedia(media) ? 'missing-media-key' : !hasLocation ? 'missing-media-location' : 'missing-media-hash',
                    mediaType: found.mediaType
                };
            }
            const location = findLocation(current);
            if (location !== undefined) {
                return { status: 'ready', reason: 'ready', viewOnce, spoiler, wrappers: [...wrappers], location };
            }
            // Descend one layer: a wrapper field, the parsed `content`
            // entry, or a bare `message` envelope, in that order.
            // HB-1004 addendum 26: snapshot each descent slot
            // exactly once, as in getMediaType above.
            // HB-633 addendum 8: an empty first wrapper no longer
            // shadows a later wrapper carrying complete media —
            // the first candidate that can reach a verdict wins.
            const descent = pickDescent(current, MAX_UNWRAP_DEPTH - descents, false, visited, descentBudget);
            if (descent === undefined) {
                break;
            }
            const next = descent.next;
            const wrapper = descent.wrapper;
            if (wrapper !== undefined) {
                if (wrappers.length >= MAX_UNWRAP_DEPTH) {
                    return pending !== undefined ? pendingVerdict() : unavailable('wrapper-too-deep');
                }
                wrappers.push(wrapper);
                if (VIEW_ONCE_WRAPPERS.has(wrapper)) {
                    viewOnce = true;
                }
                if (SPOILER_WRAPPERS.has(wrapper)) {
                    spoiler = true;
                }
            }
            descents += 1;
            if (descents > MAX_UNWRAP_DEPTH) {
                return pending !== undefined ? pendingVerdict() : unavailable('wrapper-too-deep');
            }
            current = next;
        }
    }
    catch {
        return pending !== undefined ? pendingVerdict() : unavailable('message-absent');
    }
    if (pending !== undefined) {
        return pendingVerdict();
    }
    return unavailable(viewOnce ? 'view-once-unavailable' : 'missing-media');
};
exports.inspectMediaDownload = inspectMediaDownload;
// ---- in-library media metadata computation (HB-1073) -----------------------------------
//
// Pure-JS metadata computation for media this tree sends:
// an audio duration parser (MP3 frame walk, AMR-NB/WB
// frame sizes, MP4 mvhd, Ogg/Opus granules) and MP4
// video metadata (mvhd duration + tkhd dimensions).
// Builders stamp seconds/width/height from these
// computations instead of trusting caller claims for
// bytes they can measure themselves. Every walk is
// bounded (input cap, box/frame examined budgets) and
// judges one intrinsic copy; malformed input computes
// nothing (undefined), never a throw.
/** Largest media input the metadata computation examines (the donor's 64 MiB stream cap class). */
const MAX_METADATA_INPUT_BYTES = 64 * 1024 * 1024;
const MAX_MP4_BOXES_EXAMINED = 4096;
const MAX_MP3_FRAMES_EXAMINED = 1_000_000;
const MAX_MP3_RESYNC_BYTES = 64 * 1024;
const metadataBytes = (input) => {
    if (!isBytes(input)) {
        return undefined;
    }
    // fix2234 (HB-1073 addendum 31): bytes carrying a
    // definitive refusal field state their own failure —
    // no dimension or container verdict is computed from
    // them, the undefined an error-only input already
    // earns. This shared gate covers every compute*
    // surface; the copy below would shed the field.
    if (hasDefinitiveRefusal(input)) {
        return undefined;
    }
    const length = (0, safe_render_js_1.intrinsicByteLength)(input);
    if (length <= 0 || length > MAX_METADATA_INPUT_BYTES) {
        return undefined;
    }
    const copy = (0, safe_render_js_1.copyIntrinsicBytes)(input);
    return copy.length === length ? copy : undefined;
};
const readU32BE = (bytes, offset) => (((bytes[offset] ?? 0) << 24) | ((bytes[offset + 1] ?? 0) << 16) | ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0)) >>> 0;
const readU64BE = (bytes, offset) => (BigInt(readU32BE(bytes, offset)) << 32n) | BigInt(readU32BE(bytes, offset + 4));
const fourCCBE = (bytes, offset) => String.fromCharCode(bytes[offset] ?? 0, bytes[offset + 1] ?? 0, bytes[offset + 2] ?? 0, bytes[offset + 3] ?? 0);
/** One MP4 box header at `offset`, bounded by `limit`; undefined when malformed. */
const mp4BoxAt = (bytes, offset, limit) => {
    if (offset + 8 > limit) {
        return undefined;
    }
    const size32 = readU32BE(bytes, offset);
    const type = fourCCBE(bytes, offset + 4);
    let headerLength = 8;
    let size;
    if (size32 === 1) {
        // 64-bit largesize form.
        if (offset + 16 > limit) {
            return undefined;
        }
        const large = readU64BE(bytes, offset + 8);
        if (large > BigInt(Number.MAX_SAFE_INTEGER)) {
            return undefined;
        }
        size = Number(large);
        headerLength = 16;
    }
    else if (size32 === 0) {
        // The box extends to the limit (only legal for the last box).
        size = limit - offset;
    }
    else {
        size = size32;
    }
    if (size < headerLength || offset + size > limit) {
        return undefined;
    }
    return { type, start: offset + headerLength, end: offset + size };
};
const readI32BE = (bytes, offset) => readU32BE(bytes, offset) | 0;
/**
 * The a/b/c/d entries of the 36-byte matrix at `offset`
 * (HB-1073 addendum 25). Undefined when the box ends
 * before the matrix does — a truncated matrix claims
 * nothing about display orientation.
 */
const mp4MatrixAt = (bytes, offset, box) => {
    if (offset + 36 > box.end) {
        return undefined;
    }
    return {
        a: readI32BE(bytes, offset),
        b: readI32BE(bytes, offset + 4),
        c: readI32BE(bytes, offset + 12),
        d: readI32BE(bytes, offset + 16)
    };
};
const MP4_IDENTITY_MATRIX = { a: 65536, b: 0, c: 0, d: 65536 };
/**
 * Whether movie∘track is an exact axis quarter-turn
 * (HB-1073 addendum 25): the composition transposes the
 * display dimensions exactly when its linear part is
 * (a, d) = (0, 0) with |b| = |c| = 1. The product is
 * judged in 32.32 fixed point with exact integer
 * arithmetic, so a near-quarter-turn (a scaled or skewed
 * matrix) claims no transpose. Any other composition —
 * identity, 180 degrees, a non-axis matrix — leaves the
 * coded dimensions standing.
 */
const mp4CompositionTransposes = (movie, track) => {
    const ma = BigInt(movie.a);
    const mb = BigInt(movie.b);
    const mc = BigInt(movie.c);
    const md = BigInt(movie.d);
    const ta = BigInt(track.a);
    const tb = BigInt(track.b);
    const tc = BigInt(track.c);
    const td = BigInt(track.d);
    const unit = 4294967296n;
    const a = ma * ta + mb * tc;
    const b = ma * tb + mb * td;
    const c = mc * ta + md * tc;
    const d = mc * tb + md * td;
    return a === 0n && d === 0n && (b === unit || b === -unit) && (c === unit || c === -unit);
};
/**
 * What an mvhd payload proves: its timescale, its
 * duration in seconds when the duration field proves
 * one (a fragmented file lawfully carries 0 here,
 * HB-1073 addendum 24), and its movie matrix when the
 * payload reaches it. Undefined when the payload's
 * version or length names no readable mvhd.
 */
const mp4MvhdFacts = (bytes, box) => {
    const version = bytes[box.start] ?? 0;
    let timescale;
    let duration;
    let matrixOffset;
    if (version === 1) {
        if (box.start + 32 > box.end) {
            return undefined;
        }
        timescale = readU32BE(bytes, box.start + 20);
        duration = readU64BE(bytes, box.start + 24);
        matrixOffset = box.start + 48;
    }
    else if (version === 0) {
        if (box.start + 20 > box.end) {
            return undefined;
        }
        timescale = readU32BE(bytes, box.start + 12);
        duration = BigInt(readU32BE(bytes, box.start + 16));
        matrixOffset = box.start + 36;
    }
    else {
        return undefined;
    }
    if (timescale <= 0) {
        return undefined;
    }
    const matrix = mp4MatrixAt(bytes, matrixOffset, box);
    if (duration <= 0n) {
        return { timescale, ...(matrix !== undefined ? { matrix } : {}) };
    }
    const seconds = Number(duration) / timescale;
    return {
        timescale,
        ...(Number.isFinite(seconds) && seconds > 0 ? { durationSeconds: seconds } : {}),
        ...(matrix !== undefined ? { matrix } : {})
    };
};
/**
 * The fragment duration an mehd payload proves, in mvhd
 * timescale units (HB-1073 addendum 24): version 0
 * carries a 32-bit field, version 1 a 64-bit one.
 * Undefined when the payload is too short, names an
 * unread version, or proves no positive duration.
 */
const mp4MehdFragmentDuration = (bytes, box) => {
    const version = bytes[box.start] ?? 0;
    let duration;
    if (version === 1) {
        if (box.start + 12 > box.end) {
            return undefined;
        }
        duration = readU64BE(bytes, box.start + 4);
    }
    else if (version === 0) {
        if (box.start + 8 > box.end) {
            return undefined;
        }
        duration = BigInt(readU32BE(bytes, box.start + 4));
    }
    else {
        return undefined;
    }
    return duration > 0n ? duration : undefined;
};
/**
 * Track dimensions from a tkhd payload (16.16 fixed
 * point). HB-1073 addendum 3: the payload's structure
 * is judged first — a version byte outside {0, 1} or
 * a payload shorter than that version's fixed layout
 * (84 bytes v0, 96 v1) names no dimensions, however
 * plausible its last 8 bytes look. Width/height sit
 * at the version's fixed offsets. HB-1073 addendum
 * 10: the offsets are the standard layout's — the
 * earlier 84/96 pair sat 8 bytes past the width slot
 * (past the payload's end on a standard box), so a
 * standard MP4 never yielded dimensions at all.
 */
const mp4TkhdDimensions = (bytes, box) => {
    const payloadLength = box.end - box.start;
    const version = bytes[box.start] ?? 0;
    let widthOffset;
    let matrixOffset;
    if (version === 0) {
        if (payloadLength < 84) {
            return undefined;
        }
        widthOffset = box.start + 76;
        matrixOffset = box.start + 40;
    }
    else if (version === 1) {
        if (payloadLength < 96) {
            return undefined;
        }
        widthOffset = box.start + 88;
        matrixOffset = box.start + 52;
    }
    else {
        return undefined;
    }
    // HB-1073 addendum 17: the tkhd flags (payload bytes
    // 1..3) were never judged — a track with
    // track_enabled=0 is presented by no player, yet its
    // dimensions won the first-complete slot over an
    // enabled track's, and a file whose only video track
    // was disabled still stamped full video metadata. A
    // disabled track contributes no dimensions.
    const flags = ((bytes[box.start + 1] ?? 0) << 16) | ((bytes[box.start + 2] ?? 0) << 8) | (bytes[box.start + 3] ?? 0);
    if ((flags & 0x000001) === 0) {
        return undefined;
    }
    const width = readU32BE(bytes, widthOffset) >>> 16;
    const height = readU32BE(bytes, widthOffset + 4) >>> 16;
    if (width <= 0 || height <= 0) {
        return undefined;
    }
    // HB-1073 addendum 25: the track matrix rides with the
    // coded dimensions — the display dimensions are the
    // movie∘track composition's verdict, judged where the
    // movie matrix is known. The judged payload length
    // already reaches the matrix, so it is always readable
    // here; the identity fallback only names that fact.
    const matrix = mp4MatrixAt(bytes, matrixOffset, box) ?? MP4_IDENTITY_MATRIX;
    return { width, height, matrix };
};
/**
 * What an mdia's hdlr names (HB-1073 addendum 13):
 * 'video' for a vide handler, 'explicit-other' when
 * an hdlr is present but names something else (or is
 * too short to read its handler type), 'absent' when
 * the walk completed and found no hdlr at all, and
 * 'unknown' when the judgement never decided (budget
 * exhausted or a malformed box before any hdlr,
 * addendum 16). The states matter because the
 * dimension fallback exists for tracks no handler
 * names — a handler that explicitly names soun/hint
 * is a naming, not an absence, and an undecided
 * judgement is not an absence either.
 */
const mp4TrackHandler = (bytes, mdia, budget) => {
    let offset = mdia.start;
    while (offset + 8 <= mdia.end) {
        budget.examined += 1;
        if (budget.examined > MAX_MP4_BOXES_EXAMINED) {
            // HB-1073 addendum 16: an undecided judgement
            // is not an absence — budget exhaustion
            // before the hdlr is reached used to answer
            // 'absent', opening the dimension fallback
            // to a soun track whose handler hid behind
            // the budget (the addendum 13 failure
            // through the budget path). 'unknown' keeps
            // the fallback shut; only a walk that
            // completes without an hdlr answers 'absent'.
            return 'unknown';
        }
        const box = mp4BoxAt(bytes, offset, mdia.end);
        if (box === undefined) {
            // HB-1073 addendum 16: a malformed box before
            // the hdlr is likewise undecided, not absent.
            return 'unknown';
        }
        if (box.type === 'hdlr') {
            // version/flags (4) + pre_defined (4) + handler_type.
            return box.start + 12 <= box.end && fourCCBE(bytes, box.start + 8) === 'vide' ? 'video' : 'explicit-other';
        }
        offset = box.end;
    }
    return 'absent';
};
/**
 * MP4 (ISO-BMFF) metadata from the moov box: duration
 * from mvhd (the mvex/mehd fragment duration when no
 * mvhd proves one, HB-1073 addendum 24), display
 * dimensions from the video track's tkhd under the
 * movie∘track matrix composition (addendum 25; the
 * first track with dimensions when no hdlr names one).
 * Undefined when the bytes carry no usable moov.
 */
const computeMp4Metadata = (bytes) => {
    const budget = { examined: 0 };
    let moov;
    let offset = 0;
    while (offset + 8 <= bytes.length) {
        budget.examined += 1;
        if (budget.examined > MAX_MP4_BOXES_EXAMINED) {
            return undefined;
        }
        const box = mp4BoxAt(bytes, offset, bytes.length);
        if (box === undefined) {
            return undefined;
        }
        if (box.type === 'moov') {
            moov = box;
            break;
        }
        offset = box.end;
    }
    if (moov === undefined) {
        return undefined;
    }
    let durationSeconds;
    let mvhdTimescale;
    let fragmentDuration;
    let movieMatrix;
    let fallbackDimensions;
    let videoDimensions;
    offset = moov.start;
    while (offset + 8 <= moov.end) {
        budget.examined += 1;
        if (budget.examined > MAX_MP4_BOXES_EXAMINED) {
            // HB-1073 addendum 6: the budget stops the
            // walk, it does not erase what the walk
            // already proved — the trak loop below has
            // always broken this way. The tail of this
            // function still answers undefined when
            // nothing was gathered.
            break;
        }
        const box = mp4BoxAt(bytes, offset, moov.end);
        if (box === undefined) {
            // HB-1073 addendum 6: a malformed box later
            // in the moov (a truncated free box from a
            // streaming write) discarded the duration
            // and dimensions earlier boxes proved.
            break;
        }
        if (box.type === 'mvhd') {
            // HB-1073 addendum 5: first complete wins — a
            // later mvhd this walk cannot read (a version
            // outside {0, 1}) must not erase the duration
            // an earlier readable mvhd already proved.
            const facts = mp4MvhdFacts(bytes, box);
            if (facts !== undefined) {
                mvhdTimescale ??= facts.timescale;
                movieMatrix ??= facts.matrix;
                if (facts.durationSeconds !== undefined && durationSeconds === undefined) {
                    durationSeconds = facts.durationSeconds;
                }
            }
        }
        else if (box.type === 'mvex') {
            // HB-1073 addendum 24: the mehd walk shares the
            // moov box budget, and a malformed box inside
            // the mvex stops this walk without erasing
            // what the moov already proved (addendum 6).
            // First complete wins: the first mehd proving
            // a positive fragment duration stands.
            let mvexOffset = box.start;
            while (mvexOffset + 8 <= box.end) {
                budget.examined += 1;
                if (budget.examined > MAX_MP4_BOXES_EXAMINED) {
                    break;
                }
                const child = mp4BoxAt(bytes, mvexOffset, box.end);
                if (child === undefined) {
                    break;
                }
                if (child.type === 'mehd' && fragmentDuration === undefined) {
                    fragmentDuration = mp4MehdFragmentDuration(bytes, child);
                }
                mvexOffset = child.end;
            }
        }
        else if (box.type === 'trak') {
            let dimensions;
            // HB-1073 addendum 19: the handler judgement
            // starts undecided, not 'absent' — a walk
            // the budget or a malformed box breaks
            // before any mdia is read never judged the
            // handler, and the initial 'absent' opened
            // the dimension fallback to a soun track
            // hiding behind the break (the addendum
            // 13 failure through this loop). 'absent'
            // now requires the trak walk to complete
            // without an mdia naming a handler; a
            // judgement an mdia already proved stands
            // through a later break (addendum 6).
            // HB-1073 addendum 20: a second mdia in one
            // trak leaves the judgement undecided
            // instead of letting the last handler
            // overwrite the first — one trak carries
            // one mdia, so the double-mdia verdict
            // must not depend on box order.
            let handler = 'unknown';
            let mdiaSeen = false;
            let walkInterrupted = false;
            let trackOffset = box.start;
            while (trackOffset + 8 <= box.end) {
                budget.examined += 1;
                if (budget.examined > MAX_MP4_BOXES_EXAMINED) {
                    // HB-1073 addendum 6: the same discipline
                    // as the moov loop — stop this track's
                    // walk and keep what it proved.
                    walkInterrupted = true;
                    break;
                }
                const child = mp4BoxAt(bytes, trackOffset, box.end);
                if (child === undefined) {
                    walkInterrupted = true;
                    break;
                }
                if (child.type === 'tkhd') {
                    // HB-1073 addendum 5: first complete
                    // wins per track — a later truncated
                    // tkhd must not erase dimensions an
                    // earlier readable tkhd proved.
                    const foundDimensions = mp4TkhdDimensions(bytes, child);
                    if (foundDimensions !== undefined && dimensions === undefined) {
                        dimensions = foundDimensions;
                    }
                }
                else if (child.type === 'mdia') {
                    if (mdiaSeen) {
                        handler = 'unknown';
                    }
                    else {
                        mdiaSeen = true;
                        handler = mp4TrackHandler(bytes, child, budget);
                    }
                }
                trackOffset = child.end;
            }
            if (!mdiaSeen && !walkInterrupted) {
                handler = 'absent';
            }
            if (dimensions !== undefined) {
                // HB-1073 addendum 13: the fallback serves
                // only a track no hdlr names — a track
                // whose handler explicitly names a
                // non-video kind contributes no video
                // dimensions, however dimensioned its
                // tkhd is.
                if (handler === 'video') {
                    videoDimensions ??= dimensions;
                }
                else if (handler === 'absent') {
                    fallbackDimensions ??= dimensions;
                }
            }
        }
        offset = box.end;
    }
    // HB-1073 addendum 24: mehd answers only when no mvhd
    // proved a duration — a fragmented file's mvhd
    // duration 0 used to swallow the total its mehd
    // proves. The fragment duration is denominated in
    // the mvhd timescale, so without a readable mvhd
    // timescale it converts to nothing; the result takes
    // the same stampable domain every mvhd duration
    // takes at the exported surface.
    if (durationSeconds === undefined && fragmentDuration !== undefined && mvhdTimescale !== undefined) {
        const seconds = Number(fragmentDuration) / mvhdTimescale;
        if (Number.isFinite(seconds) && seconds > 0) {
            durationSeconds = seconds;
        }
    }
    const dimensions = videoDimensions ?? fallbackDimensions;
    if (durationSeconds === undefined && dimensions === undefined) {
        return undefined;
    }
    // HB-1073 addendum 25: the stamped dimensions are the
    // display dimensions — under an exact axis
    // quarter-turn of movie∘track the coded width/height
    // transpose. An unreadable movie matrix claims
    // nothing (identity), so the track verdict stands on
    // its own.
    const transposed = dimensions !== undefined && mp4CompositionTransposes(movieMatrix ?? MP4_IDENTITY_MATRIX, dimensions.matrix);
    return {
        ...(durationSeconds !== undefined ? { durationSeconds } : {}),
        ...(dimensions !== undefined
            ? transposed
                ? { width: dimensions.height, height: dimensions.width }
                : { width: dimensions.width, height: dimensions.height }
            : {})
    };
};
// MP3 frame tables (MPEG audio): bitrates in kbps by
// version/layer, sample rates by version.
const MP3_BITRATES_MPEG1 = [
    [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0],
    [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0],
    [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
];
const MP3_BITRATES_MPEG2 = [
    [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0],
    [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
    [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
];
const MP3_SAMPLE_RATES = {
    3: [44100, 48000, 32000, 0],
    2: [22050, 24000, 16000, 0],
    0: [11025, 12000, 8000, 0]
};
/**
 * The MP3 frame header judgement at `offset`, without the
 * body-bounds verdict: a header that judges (sync,
 * version, layer, bitrate, sample rate) answers its frame
 * shape even when the body runs past EOF. HB-1073
 * addendum 15: the walk must tell that truncated frame
 * from an invalid header — the bounds check folded both
 * into undefined, so a final frame truncated at the
 * frame boundary was resynced over as junk and the
 * prefix duration stamped as the file's.
 */
const mp3FrameHeaderAt = (bytes, offset) => {
    if (offset + 4 > bytes.length) {
        return undefined;
    }
    const header = readU32BE(bytes, offset);
    if ((header >>> 21) !== 0x7ff) {
        return undefined;
    }
    const versionBits = (header >>> 19) & 0x03;
    const layerBits = (header >>> 17) & 0x03;
    const bitrateIndex = (header >>> 12) & 0x0f;
    const sampleRateIndex = (header >>> 10) & 0x03;
    const padding = (header >>> 9) & 0x01;
    if (versionBits === 1 || layerBits === 0 || bitrateIndex === 0 || bitrateIndex === 15 || sampleRateIndex === 3) {
        return undefined;
    }
    const layer = 4 - layerBits; // 1, 2, or 3
    const sampleRates = MP3_SAMPLE_RATES[versionBits];
    const sampleRate = sampleRates[sampleRateIndex];
    const bitrates = (versionBits === 3 ? MP3_BITRATES_MPEG1 : MP3_BITRATES_MPEG2)[layer - 1];
    const bitrate = bitrates[bitrateIndex] * 1000;
    if (sampleRate <= 0 || bitrate <= 0) {
        return undefined;
    }
    let length;
    let samples;
    if (layer === 1) {
        length = (Math.floor((12 * bitrate) / sampleRate) + padding) * 4;
        samples = 384;
    }
    else if (layer === 2) {
        length = Math.floor((144 * bitrate) / sampleRate) + padding;
        samples = 1152;
    }
    else {
        const coefficient = versionBits === 3 ? 144 : 72;
        length = Math.floor((coefficient * bitrate) / sampleRate) + padding;
        samples = versionBits === 3 ? 1152 : 576;
    }
    if (length < 4) {
        return undefined;
    }
    // HB-1073 addendum 26 (fix1696): the Xing/Info magic
    // sits after the header, the optional CRC-16 (the
    // protection bit clear) and the side information —
    // 32 bytes for MPEG-1 stereo, 17 for MPEG-1 mono or
    // MPEG-2/2.5 stereo, 9 for MPEG-2/2.5 mono. The
    // channel mode is header bits 7-6 (3 = mono).
    const channelMode = (header >>> 6) & 0x03;
    const sideInfoBytes = versionBits === 3 ? (channelMode === 3 ? 17 : 32) : channelMode === 3 ? 9 : 17;
    const xingOffset = 4 + (((header >>> 16) & 0x01) === 0 ? 2 : 0) + sideInfoBytes;
    return { length, samples, sampleRate, xingOffset };
};
/** One complete MP3 frame at `offset`; undefined when the header does not judge or the body runs past EOF. */
const mp3FrameAt = (bytes, offset) => {
    const frame = mp3FrameHeaderAt(bytes, offset);
    return frame !== undefined && offset + frame.length <= bytes.length ? frame : undefined;
};
/**
 * HB-1073 addendum 26 (fix1696): the VBR header judgement
 * on the first confirmed frame. A Xing/Info frame (or a
 * VBRI frame, magic at the fixed offset 36) carries the
 * seek table and encoder facts, not audio samples — the
 * walk counted its 1152 samples as audio, overstating
 * the duration by one frame and pushing the whole-second
 * stamp a second high at the boundary, which then
 * refused the caller's true explicit seconds. The frame
 * still confirms the chain; only its samples are
 * excluded. A LAME tag behind the Xing fields also
 * states the encoder delay and end padding in samples —
 * silent samples the frame walk cannot see — so they
 * leave the duration too when the tag reads whole
 * inside the frame.
 */
const mp3VbrHeaderAt = (bytes, offset, frame) => {
    const magicAt = (at, magic) => {
        if (at + 4 > offset + frame.length || at + 4 > bytes.length) {
            return false;
        }
        for (let i = 0; i < 4; i += 1) {
            if (bytes[at + i] !== magic.charCodeAt(i)) {
                return false;
            }
        }
        return true;
    };
    if (magicAt(offset + 36, 'VBRI')) {
        return { headerFrame: true, silentSamples: 0 };
    }
    const xingAt = offset + frame.xingOffset;
    if (!magicAt(xingAt, 'Xing') && !magicAt(xingAt, 'Info')) {
        return { headerFrame: false, silentSamples: 0 };
    }
    let silentSamples = 0;
    // Xing fields: flags, then the flagged frames/bytes
    // counts, the 100-byte seek table and the quality
    // indicator; the LAME tag follows, its delay/padding
    // packed at tag bytes 21-23 (12 bits each).
    if (xingAt + 8 <= offset + frame.length) {
        const flags = readU32BE(bytes, xingAt + 4);
        let lameAt = xingAt + 8;
        if ((flags & 0x01) !== 0) {
            lameAt += 4;
        }
        if ((flags & 0x02) !== 0) {
            lameAt += 4;
        }
        if ((flags & 0x04) !== 0) {
            lameAt += 100;
        }
        if ((flags & 0x08) !== 0) {
            lameAt += 4;
        }
        if (magicAt(lameAt, 'LAME') && lameAt + 24 <= offset + frame.length) {
            const delay = (bytes[lameAt + 21] << 4) | (bytes[lameAt + 22] >> 4);
            const padding = ((bytes[lameAt + 22] & 0x0f) << 8) | bytes[lameAt + 23];
            silentSamples = delay + padding;
        }
    }
    return { headerFrame: true, silentSamples };
};
/** A judged MP3 header at `offset` whose body is truncated by EOF (HB-1073 addendum 15). */
const mp3TruncatedFrameAt = (bytes, offset) => {
    const frame = mp3FrameHeaderAt(bytes, offset);
    return frame !== undefined && offset + frame.length > bytes.length;
};
/** MP3 duration by frame walk (ID3v2 skipped, bounded resync between frames). */
const computeMp3DurationSeconds = (bytes) => {
    let offset = 0;
    // ID3v2: 'ID3' + version(2) + flags(1) + synchsafe size(4).
    if (bytes.length >= 10 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
        // HB-1073 addendum 7: each size byte is masked to
        // its synchsafe 7 bits — the unmasked OR
        // composition let a set MSB (a malformed or
        // plain-integer size) shift the frame walk past
        // the first frame or past EOF, understating or
        // erasing a duration the masked size proves.
        const size = (((bytes[6] ?? 0) & 0x7f) << 21) | (((bytes[7] ?? 0) & 0x7f) << 14) | (((bytes[8] ?? 0) & 0x7f) << 7) | ((bytes[9] ?? 0) & 0x7f);
        offset = 10 + size + (((bytes[5] ?? 0) & 0x10) !== 0 ? 10 : 0);
        if (offset > bytes.length) {
            return undefined;
        }
    }
    // Find the first frame within the resync budget.
    // HB-1073 addendum 9: the first frame must be
    // confirmed by a frame at its exact end before it
    // counts — a valid-looking header whose end lands
    // on junk used to be counted once the mid-stream
    // resync found real frames behind the junk, so a
    // false first sync inflated the duration by a
    // frame. An unconfirmed candidate is stepped over
    // and the scan continues within the same budget.
    let first = mp3FrameAt(bytes, offset);
    let scanned = 0;
    while (offset + 4 <= bytes.length) {
        if (first !== undefined && mp3FrameAt(bytes, offset + first.length) !== undefined) {
            break;
        }
        if (scanned >= MAX_MP3_RESYNC_BYTES) {
            first = undefined;
            break;
        }
        offset += 1;
        scanned += 1;
        first = mp3FrameAt(bytes, offset);
    }
    if (first === undefined || mp3FrameAt(bytes, offset + first.length) === undefined) {
        return undefined;
    }
    let durationSeconds = 0;
    let frames = 0;
    let cursor = offset;
    // HB-1073 addendum 26 (fix1696): the VBR header
    // judgement applies to the first confirmed frame
    // alone — a Xing-shaped payload deeper in the
    // stream is audio the encoder wrote, not a header.
    const vbrHeader = mp3VbrHeaderAt(bytes, cursor, first);
    while (cursor + 4 <= bytes.length) {
        const frame = mp3FrameAt(bytes, cursor);
        if (frame === undefined) {
            // HB-1073 addendum 15: a judged header exactly
            // at the frame boundary whose body EOF
            // truncates proves the stream ends mid-frame
            // — the resync below stepped over that
            // header as junk, reached EOF inside its
            // budget, and stamped the prefix duration as
            // the file's. A truncated final frame
            // answers undefined, like the truncated
            // second frame and the truncated AMR tail;
            // a non-header junk tail (an ID3v1 tag)
            // still keeps the proven prefix.
            if (mp3TruncatedFrameAt(bytes, cursor)) {
                return undefined;
            }
            // HB-1073 addendum 4: the bounded resync runs
            // between frames too, as this walk's contract
            // promises — junk spliced mid-stream (a
            // concatenated ID3v2 tag, padding) used to
            // end the walk and stamp the prefix duration
            // as the file's. A resync candidate must be
            // confirmed by the frame at its exact end
            // (the addendum 2 discipline), or end the
            // stream exactly, before the walk resumes.
            let resumed = false;
            let scanned = 0;
            while (cursor + 4 <= bytes.length && scanned < MAX_MP3_RESYNC_BYTES) {
                cursor += 1;
                scanned += 1;
                const candidate = mp3FrameAt(bytes, cursor);
                if (candidate !== undefined &&
                    (cursor + candidate.length === bytes.length || mp3FrameAt(bytes, cursor + candidate.length) !== undefined)) {
                    resumed = true;
                    break;
                }
            }
            if (!resumed) {
                // HB-1073 addendum 11: a resync that spent its
                // budget with frame-sized bytes still
                // unexamined cannot tell a genuine stream end
                // from frames hiding behind the junk — the
                // prefix duration must not stamp as the
                // file's. Junk examined all the way to EOF
                // inside the budget keeps the proven prefix.
                if (scanned >= MAX_MP3_RESYNC_BYTES && cursor + 4 <= bytes.length) {
                    return undefined;
                }
                break;
            }
            continue;
        }
        frames += 1;
        if (frames > MAX_MP3_FRAMES_EXAMINED) {
            return undefined;
        }
        // HB-1073 addendum 26 (fix1696): the VBR header
        // frame confirms the chain but contributes no
        // audio samples; its LAME delay/padding samples
        // are silent and leave the total at the end.
        if (!(frames === 1 && vbrHeader.headerFrame)) {
            durationSeconds += frame.samples / frame.sampleRate;
        }
        cursor += frame.length;
    }
    if (vbrHeader.silentSamples > 0) {
        durationSeconds -= vbrHeader.silentSamples / first.sampleRate;
    }
    // HB-1073 addendum 2: one frame is not a duration —
    // a lone valid-looking header inside non-MP3 bytes
    // (or an MP4 free box) used to mint a 0.026 s
    // duration and shadow the container's real one.
    // The second frame must confirm at the first
    // frame's exact end before any duration is
    // reported.
    return frames >= 2 && durationSeconds > 0 ? durationSeconds : undefined;
};
// AMR frame sizes in bytes (header included) by frame
// type; every frame carries 20 ms.
const AMR_NB_FRAME_SIZES = [13, 14, 16, 18, 20, 21, 27, 32, 6, 6, 6, 6, 1, 1, 1, 1];
const AMR_WB_FRAME_SIZES = [18, 24, 33, 37, 41, 47, 51, 59, 61, 6, 1, 1, 1, 1, 1, 1];
const computeAmrDurationSeconds = (bytes) => {
    let sizes;
    let offset;
    // HB-1073 addendum 18: the frame types RFC 4867
    // reserves (NB 12-14, WB 10-13) have no defined
    // size — the tables' 1-byte entries let the walk
    // mint 20 ms per reserved byte and land exactly
    // at EOF, so the addendum 12 landing judgement
    // could not catch them. The header padding bits
    // (bit 7 and bits 1-0) are always zero in a real
    // frame. Either fact leaves the duration
    // unproven; FT15 no-data and the Q bit keep
    // their recorded slot disposition.
    let reservedFrom;
    let reservedThrough;
    if (bytes.length >= 9 && fourCCBE(bytes, 0) === '#!AM' && bytes[4] === 0x52 && bytes[5] === 0x2d && bytes[6] === 0x57 && bytes[7] === 0x42 && bytes[8] === 0x0a) {
        sizes = AMR_WB_FRAME_SIZES;
        offset = 9;
        reservedFrom = 10;
        reservedThrough = 13;
    }
    else if (bytes.length >= 6 && fourCCBE(bytes, 0) === '#!AM' && bytes[4] === 0x52 && bytes[5] === 0x0a) {
        sizes = AMR_NB_FRAME_SIZES;
        offset = 6;
        reservedFrom = 12;
        reservedThrough = 14;
    }
    else {
        return undefined;
    }
    let frames = 0;
    while (offset < bytes.length) {
        const header = bytes[offset] ?? 0;
        if ((header & 0x83) !== 0) {
            return undefined;
        }
        const frameType = (header >> 3) & 0x0f;
        if (frameType >= reservedFrom && frameType <= reservedThrough) {
            return undefined;
        }
        const size = sizes[frameType];
        if (offset + size > bytes.length) {
            break;
        }
        frames += 1;
        offset += size;
    }
    // HB-1073 addendum 12: AMR frames carry no sync or
    // checksum, so the one fact this walk can judge is
    // its landing — a duration stamps only when the
    // walk ends exactly at EOF. A truncated final frame
    // used to vanish silently and tail junk was counted
    // as frames, stamping a duration the bytes refute.
    return frames > 0 && offset === bytes.length ? frames * 0.02 : undefined;
};
/**
 * HB-1073 addendum 1: the encoder's seconds fields
 * are uint32 — a computed duration whose whole-second
 * stamp would leave that domain is omitted, never
 * clamped (a truncated duration is a false claim).
 */
const MAX_STAMPABLE_SECONDS = 4294967295;
const stampableSeconds = (durationSeconds) => {
    const seconds = Math.ceil(durationSeconds);
    return seconds >= 1 && seconds <= MAX_STAMPABLE_SECONDS ? seconds : undefined;
};
/**
 * The duration of an audio buffer in seconds, computed
 * in-library (HB-1073): MP3 by frame walk, AMR-NB/WB
 * by frame sizes, MP4/M4A by mvhd, Ogg/Opus by its
 * granule-agreed sample count. Undefined when the
 * bytes carry no computable duration, or when the
 * duration's whole-second stamp leaves the encoder's
 * uint32 domain (HB-1073 addendum 1).
 */
const computeAudioDurationSeconds = (input) => {
    try {
        const bytes = metadataBytes(input);
        if (bytes === undefined) {
            return undefined;
        }
        const oggSamples = (0, ogg_opus_js_1.oggOpusDurationSamples)(bytes);
        // HB-1073 addendum 9: the container probes in
        // the same order computeMediaMetadata uses —
        // MP4 before MP3. An MP4 carrying valid MP3
        // frames in a free box answered this API with
        // the frames' duration and computeMediaMetadata
        // with the mvhd duration: two exported answers
        // for the same bytes.
        const durationSeconds = oggSamples !== undefined
            ? oggSamples / 48000
            : (computeMp4Metadata(bytes)?.durationSeconds ?? computeMp3DurationSeconds(bytes) ?? computeAmrDurationSeconds(bytes));
        if (durationSeconds === undefined || stampableSeconds(durationSeconds) === undefined) {
            return undefined;
        }
        return durationSeconds;
    }
    catch {
        return undefined;
    }
};
exports.computeAudioDurationSeconds = computeAudioDurationSeconds;
/**
 * MP4 video metadata computed in-library (HB-1073):
 * the mvhd duration and the video track's tkhd
 * dimensions — the facts a video builder stamps as
 * seconds/width/height. Undefined when the bytes
 * carry no usable moov or no dimensioned track.
 * HB-1073 addendum 14: a duration that is absent or
 * leaves the uint32 stamp domain is omitted (the
 * addendum 1 discipline), never a reason to discard
 * dimensions the same bytes prove — the two
 * exported metadata answers must agree.
 */
const computeVideoMetadata = (input) => {
    try {
        const bytes = metadataBytes(input);
        if (bytes === undefined) {
            return undefined;
        }
        const metadata = computeMp4Metadata(bytes);
        if (metadata?.width === undefined || metadata.height === undefined) {
            return undefined;
        }
        const seconds = metadata.durationSeconds !== undefined ? stampableSeconds(metadata.durationSeconds) : undefined;
        return {
            ...(seconds !== undefined ? { seconds, durationSeconds: metadata.durationSeconds } : {}),
            width: metadata.width,
            height: metadata.height
        };
    }
    catch {
        return undefined;
    }
};
exports.computeVideoMetadata = computeVideoMetadata;
/**
 * Whatever media metadata the bytes prove (HB-1073):
 * duration for audio shapes, duration + dimensions
 * for MP4 video. Empty when nothing computes.
 */
/**
 * HB-1073 addendum 27 (fix1698): the dimensions a JPEG
 * start-of-frame segment proves — SOI, then
 * length-prefixed marker segments until a start-of-frame
 * segment names the frame size (precision, height,
 * width). The image builder judged only the WebP canvas
 * on the premise that the tree computed no JPEG
 * dimensions; the sticker-pack thumbnail probe had
 * already landed this SOF walk in-tree, so a JPEG claim
 * the held bytes refuted stamped verbatim. Bytes
 * proving no readable frame header answer undefined
 * and leave caller claims standing. The segment walk
 * is bounded by the segment count and by each
 * segment's own length, so a hostile marker chain
 * terminates.
 */
/**
 * HB-1073 addendum 28 (fix1930): the EXIF Orientation tag
 * (0x0112) of one APP1 segment, when it carries a readable
 * Exif header — orientations 5-8 display transposed
 * against the coded frame, so a portrait camera JPEG
 * (coded 640x480, orientation 6) displays 480x640. A
 * malformed or unreadable header answers undefined and
 * the coded dimensions stand. Every offset is bounded by
 * the segment end.
 */
const exifOrientationOf = (bytes, segmentStart, segmentEnd) => {
    // "Exif\0\0" then the TIFF header.
    if (segmentEnd - segmentStart < 14 ||
        bytes[segmentStart] !== 0x45 ||
        bytes[segmentStart + 1] !== 0x78 ||
        bytes[segmentStart + 2] !== 0x69 ||
        bytes[segmentStart + 3] !== 0x66 ||
        bytes[segmentStart + 4] !== 0 ||
        bytes[segmentStart + 5] !== 0) {
        return undefined;
    }
    const tiff = segmentStart + 6;
    const littleEndian = bytes[tiff] === 0x49 && bytes[tiff + 1] === 0x49;
    const bigEndian = bytes[tiff] === 0x4d && bytes[tiff + 1] === 0x4d;
    if (!littleEndian && !bigEndian) {
        return undefined;
    }
    const u16 = (at) => littleEndian ? bytes[at] | (bytes[at + 1] << 8) : (bytes[at] << 8) | bytes[at + 1];
    const u32 = (at) => littleEndian
        ? (bytes[at] |
            (bytes[at + 1] << 8) |
            (bytes[at + 2] << 16) |
            (bytes[at + 3] << 24)) >>>
            0
        : ((bytes[at] << 24) |
            (bytes[at + 1] << 16) |
            (bytes[at + 2] << 8) |
            bytes[at + 3]) >>>
            0;
    if (u16(tiff + 2) !== 42) {
        return undefined;
    }
    const ifd = tiff + u32(tiff + 4);
    if (ifd + 2 > segmentEnd || ifd < tiff) {
        return undefined;
    }
    const entries = Math.min(u16(ifd), 512);
    for (let index = 0; index < entries; index += 1) {
        const entry = ifd + 2 + index * 12;
        if (entry + 12 > segmentEnd) {
            return undefined;
        }
        // Orientation: tag 0x0112, SHORT, at least one value;
        // the value sits in the first two bytes of the field.
        if (u16(entry) === 0x0112 && u16(entry + 2) === 3 && u32(entry + 4) >= 1) {
            const orientation = u16(entry + 8);
            return orientation >= 1 && orientation <= 8 ? orientation : undefined;
        }
    }
    return undefined;
};
const jpegFrameDimensions = (input) => {
    try {
        const bytes = metadataBytes(input);
        if (bytes === undefined || bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
            return undefined;
        }
        let at = 2;
        let segments = 0;
        let frame;
        let orientation;
        const judged = () => frame === undefined
            ? undefined
            : orientation !== undefined && orientation >= 5
                ? { width: frame.height, height: frame.width }
                : frame;
        while (at + 1 < bytes.length) {
            segments += 1;
            if (segments > 1024 || bytes[at] !== 0xff) {
                return judged();
            }
            let markerAt = at + 1;
            while (markerAt < bytes.length && bytes[markerAt] === 0xff) {
                markerAt += 1;
            }
            if (markerAt >= bytes.length) {
                return judged();
            }
            const marker = bytes[markerAt];
            // EOI or start-of-scan: no further header segments
            // are readable (scan data is not length-prefixed).
            if (marker === 0xd9 || marker === 0xda) {
                return judged();
            }
            // Standalone markers carry no length.
            if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
                at = markerAt + 1;
                continue;
            }
            if (markerAt + 2 >= bytes.length) {
                return judged();
            }
            const segmentLength = (bytes[markerAt + 1] << 8) | bytes[markerAt + 2];
            if (segmentLength < 2 || markerAt + 1 + segmentLength > bytes.length) {
                return judged();
            }
            // fix1930: APP1 Exif orientation, read in the same
            // walk whether it precedes or follows the frame.
            if (marker === 0xe1 && orientation === undefined) {
                orientation = exifOrientationOf(bytes, markerAt + 3, markerAt + 1 + segmentLength);
            }
            // Start-of-frame markers (all but DHT, JPG, DAC).
            if (frame === undefined && marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
                if (segmentLength < 7) {
                    return undefined;
                }
                const height = (bytes[markerAt + 4] << 8) | bytes[markerAt + 5];
                const width = (bytes[markerAt + 6] << 8) | bytes[markerAt + 7];
                if (height <= 0 || width <= 0) {
                    return undefined;
                }
                frame = { width, height };
                if (orientation !== undefined) {
                    return judged();
                }
            }
            at = markerAt + 1 + segmentLength;
        }
        return judged();
    }
    catch {
        return undefined;
    }
};
exports.jpegFrameDimensions = jpegFrameDimensions;
/**
 * fix2119 (HB-1073 addendum 29): the dimensions a PNG IHDR
 * chunk proves — the 8-byte signature, then the first chunk
 * must be a 13-byte IHDR whose width/height are u32BE. PNG
 * was sniffed and its mimetype judged, but the IHDR was
 * never read, so absent dimensions stamped nothing and a
 * claim the bytes refuted stamped verbatim. Width/height
 * must be positive and within the PNG domain (at most
 * 2^31-1, inside the uint32 stamp domain the JPEG/WebP
 * judgements share); anything else proves nothing and
 * leaves caller claims standing, like a frame-less JPEG.
 */
const pngImageDimensions = (input) => {
    try {
        const bytes = metadataBytes(input);
        if (bytes === undefined || bytes.length < 8 + 4 + 4 + 13) {
            return undefined;
        }
        const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        if (!signature.every((byte, index) => bytes[index] === byte)) {
            return undefined;
        }
        // First chunk: length 13, type IHDR, then width/height.
        if (readU32BE(bytes, 8) !== 13 || fourCCBE(bytes, 12) !== 'IHDR') {
            return undefined;
        }
        const width = readU32BE(bytes, 16);
        const height = readU32BE(bytes, 20);
        if (width <= 0 || height <= 0 || width > 0x7f_ff_ff_ff || height > 0x7f_ff_ff_ff) {
            return undefined;
        }
        return { width, height };
    }
    catch {
        return undefined;
    }
};
exports.pngImageDimensions = pngImageDimensions;
/**
 * fix2120 (HB-1073 addendum 30): the dimensions a GIF
 * logical screen descriptor proves — the GIF87a/GIF89a
 * header, then canvas width/height as u16LE. GIF bytes
 * were not sniffed at all, so neither a wrong mimetype
 * claim nor a refuted dimension claim was ever judged.
 * A zero canvas dimension proves nothing.
 */
const gifImageDimensions = (input) => {
    try {
        const bytes = metadataBytes(input);
        if (bytes === undefined || bytes.length < 13) {
            return undefined;
        }
        const header = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5]);
        if (header !== 'GIF87a' && header !== 'GIF89a') {
            return undefined;
        }
        const width = bytes[6] | (bytes[7] << 8);
        const height = bytes[8] | (bytes[9] << 8);
        if (width <= 0 || height <= 0) {
            return undefined;
        }
        return { width, height };
    }
    catch {
        return undefined;
    }
};
exports.gifImageDimensions = gifImageDimensions;
/**
 * HB-957 addendum 8 (fix1699): the container the held
 * bytes prove, with the base mimetypes that name it.
 * Only proof-grade signatures answer — the image
 * magics and the JPEG frame walk, the MP4 ftyp box,
 * the Ogg capture pattern, the AMR headers, and an
 * MP3 stream whose frame walk computes a duration.
 * Bytes proving no container answer undefined and
 * leave the caller's mimetype claim standing, exactly
 * as uncomputable dimensions do.
 */
const sniffMediaContainer = (input) => {
    try {
        const bytes = metadataBytes(input);
        if (bytes === undefined) {
            return undefined;
        }
        const startsWith = (magic, offset = 0) => bytes.length >= offset + magic.length && magic.every((byte, index) => bytes[offset + index] === byte);
        if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
            return { container: 'png', mimetypes: ['image/png'] };
        }
        if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)) {
            return { container: 'webp', mimetypes: ['image/webp'] };
        }
        if ((0, exports.jpegFrameDimensions)(bytes) !== undefined) {
            return { container: 'jpeg', mimetypes: ['image/jpeg'] };
        }
        // fix2120 (HB-1073 addendum 30): the GIF header +
        // logical screen descriptor prove the container —
        // without this branch a GIF claimed as image/png
        // was never refuted.
        if ((0, exports.gifImageDimensions)(bytes) !== undefined) {
            return { container: 'gif', mimetypes: ['image/gif'] };
        }
        if (startsWith([0x23, 0x21, 0x41, 0x4d, 0x52, 0x2d, 0x57, 0x42, 0x0a])) {
            return { container: 'amr-wb', mimetypes: ['audio/amr-wb'] };
        }
        if (startsWith([0x23, 0x21, 0x41, 0x4d, 0x52, 0x0a])) {
            return { container: 'amr', mimetypes: ['audio/amr'] };
        }
        if (startsWith([0x4f, 0x67, 0x67, 0x53])) {
            return { container: 'ogg', mimetypes: ['audio/ogg'] };
        }
        // MP4/M4A: a well-formed ftyp box at the head;
        // the M4A brands name the audio form.
        if (bytes.length >= 16 && fourCCBE(bytes, 4) === 'ftyp') {
            const boxSize = readU32BE(bytes, 0);
            if (boxSize >= 16 && boxSize <= bytes.length) {
                const brand = fourCCBE(bytes, 8);
                // HB-957 addendum 10 (fix1932): the QuickTime
                // brand names its own container — answering mp4
                // refused an honest video/quicktime claim and
                // stamped video/mp4 on a non-MP4 container.
                if (brand === 'qt  ') {
                    return { container: 'quicktime', mimetypes: ['video/quicktime'] };
                }
                // fix2121 (HB-957 addendum 12): the brand table
                // names the non-MP4 families an ftyp box can
                // carry — audio (M4B/M4P beside M4A), still
                // images (heic/heix/mif1/mif2, avif/avis) and
                // 3GPP video (3gp*/3g2*) all answered mp4, so
                // an honest claim refused invalid-mimetype
                // and a video/mp4 claim stamped a non-MP4
                // container. An unknown brand keeps the mp4
                // fallback (batch decision): the ftyp box is
                // still an ISO-BMFF container, and answering
                // undefined would leave every claim standing.
                if (brand.startsWith('M4A') || brand.startsWith('M4B') || brand.startsWith('M4P')) {
                    const family = brand.slice(0, 3).toLowerCase();
                    return { container: family, mimetypes: ['audio/mp4', `audio/x-${family}`] };
                }
                if (brand === 'heic' || brand === 'heix' || brand === 'mif1' || brand === 'mif2') {
                    return { container: 'heic', mimetypes: ['image/heic', 'image/heif'] };
                }
                if (brand === 'avif' || brand === 'avis') {
                    return { container: 'avif', mimetypes: ['image/avif'] };
                }
                if (brand.startsWith('3gp')) {
                    return { container: '3gpp', mimetypes: ['video/3gpp'] };
                }
                if (brand.startsWith('3g2')) {
                    return { container: '3gpp2', mimetypes: ['video/3gpp2'] };
                }
                return { container: 'mp4', mimetypes: ['video/mp4'] };
            }
        }
        if (computeMp3DurationSeconds(bytes) !== undefined) {
            return { container: 'mp3', mimetypes: ['audio/mpeg', 'audio/mp3'] };
        }
        return undefined;
    }
    catch {
        return undefined;
    }
};
exports.sniffMediaContainer = sniffMediaContainer;
const computeMediaMetadata = (input) => {
    try {
        const bytes = metadataBytes(input);
        if (bytes === undefined) {
            return {};
        }
        const mp4 = computeMp4Metadata(bytes);
        if (mp4 !== undefined && (mp4.durationSeconds !== undefined || mp4.width !== undefined)) {
            // HB-1073 addendum 1: an out-of-domain duration
            // is omitted; the dimensions it rode with still
            // stand.
            const seconds = mp4.durationSeconds !== undefined ? stampableSeconds(mp4.durationSeconds) : undefined;
            return {
                ...(seconds !== undefined ? { seconds, durationSeconds: mp4.durationSeconds } : {}),
                ...(mp4.width !== undefined ? { width: mp4.width } : {}),
                ...(mp4.height !== undefined ? { height: mp4.height } : {})
            };
        }
        const durationSeconds = (0, exports.computeAudioDurationSeconds)(bytes);
        if (durationSeconds === undefined) {
            return {};
        }
        const seconds = stampableSeconds(durationSeconds);
        return seconds === undefined ? {} : { seconds, durationSeconds };
    }
    catch {
        return {};
    }
};
exports.computeMediaMetadata = computeMediaMetadata;
//# sourceMappingURL=media-inspect.js.map