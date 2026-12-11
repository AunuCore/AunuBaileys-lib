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
exports.inspectMediaDownload = exports.getMediaType = void 0;
const media_js_1 = require("./media.js");
const MAX_UNWRAP_DEPTH = 16;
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
    ['image', 'image'],
    ['video', 'video'],
    ['audio', 'audio'],
    ['document', 'document'],
    ['sticker', 'sticker']
];
const LOCATION_KEYS = ['locationMessage', 'liveLocationMessage', 'location'];
const VIEW_ONCE_STUB_PATTERN = /view[_ -]?once[_ -]?unavailable/i;
const ABSENT_STUB_PATTERN = /message absent from node/i;
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array);
// HB-1018 addendum 15: a whitespace-only mimetype names no type
// and is dropped from the verdict, like the empty string.
// Addendum 25: a C0/DEL-bearing mimetype names no type either —
// controls are not whitespace, so the trim check alone let them
// ride into the verdict verbatim.
const CONTROL = /[\u0000-\u001f\u007f]/;
const nonEmptyString = (value) => typeof value === 'string' && value.trim().length > 0 && !CONTROL.test(value) ? value : undefined;
// HB-1004 addendum 68: an own 'length'/'byteLength' property
// shadows the typed-array accessors, so a 1-byte key could claim
// 32 and earn a 'ready' verdict its copy cannot fulfil (and a
// real 32-byte key claiming 1 was refused). The prototype
// getter reports the view's real length.
const typedArrayLengthGetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'length')?.get;
const trueByteLength = (value) => typedArrayLengthGetter === undefined ? value.length : typedArrayLengthGetter.call(value);
const finiteNumber = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
/** Stub parameters scanned for an unavailable reason (HB-982 addendum 18): the recorded stubs name their reason in the first entries, so the scan stops at this bound instead of spreading a peer-sized array whole. */
const MAX_STUB_PARAMETERS_SCANNED = 64;
/** The unavailable-stub reason a node declares through its stub parameters, when it declares one. */
const stubReason = (node) => {
    const raw = node['messageStubParameters'];
    const params = [];
    if (Array.isArray(raw)) {
        const count = Math.min(raw.length, MAX_STUB_PARAMETERS_SCANNED);
        for (let index = 0; index < count; index += 1) {
            params.push(raw[index]);
        }
    }
    else if (typeof raw === 'string') {
        params.push(raw);
    }
    for (const param of params) {
        if (typeof param !== 'string') {
            continue;
        }
        if (VIEW_ONCE_STUB_PATTERN.test(param)) {
            return 'view-once-unavailable';
        }
        if (ABSENT_STUB_PATTERN.test(param)) {
            return 'message-absent';
        }
    }
    return undefined;
};
/** The recorded context spoiler flag of one node (D-1506-A), shape-guarded. */
const spoilerOf = (node) => {
    const context = node['contextInfo'];
    return isRecord(context) && context['isSpoiler'] === true;
};
const findMedia = (node) => {
    // Instant media keys (D-1506-B, recorded classification): an
    // instant image classifies as image; an instant video classifies
    // as gif when its gifPlayback flag is set, as video otherwise.
    const instantImage = node['instantImageMessage'];
    if (isRecord(instantImage)) {
        return { mediaType: 'image', record: instantImage };
    }
    const instantVideo = node['instantVideoMessage'];
    if (isRecord(instantVideo)) {
        return { mediaType: instantVideo['gifPlayback'] === true ? 'gif' : 'video', record: instantVideo };
    }
    // Sticker envelopes carrying their media fields directly instead
    // of an inner `message` (F1): a lottie sticker classifies as a
    // sticker, and so does the sticker half of an audio sticker. A
    // record without media fields is not classified here — the
    // wrapper descent below handles its inner message instead.
    for (const key of ['lottieStickerMessage', 'audioStickerMessage']) {
        const value = node[key];
        if (isRecord(value) && (value['mediaKey'] !== undefined || value['url'] !== undefined || value['directPath'] !== undefined)) {
            return { mediaType: 'sticker', record: value };
        }
    }
    for (const [key, mediaType] of MEDIA_KEYS) {
        const value = node[key];
        if (isRecord(value)) {
            return { mediaType, record: value };
        }
    }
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
    const stickerAudio = node['stickerAudio'];
    if (isRecord(stickerAudio)) {
        for (const [slot, mediaType] of [['sticker', 'sticker'], ['audio', 'audio']]) {
            const half = stickerAudio[slot];
            if (!isRecord(half)) {
                continue;
            }
            const { media, hasKey, hasLocation } = extractMedia(half);
            if ((hasKey || isPlaintextMedia(media)) && hasLocation) {
                return { mediaType, record: half };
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
    const product = node['product'];
    const productImage = isRecord(product) ? product['image'] : undefined;
    if (isRecord(productImage)) {
        const image = productImage;
        const { media, hasKey, hasLocation } = extractMedia(image);
        if ((hasKey || isPlaintextMedia(media)) && hasLocation) {
            return { mediaType: 'product', record: image };
        }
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
    for (let depth = 0; depth <= MAX_UNWRAP_DEPTH; depth++) {
        if (!isRecord(current) || visited.has(current)) {
            return undefined;
        }
        visited.add(current);
        const found = findMedia(current);
        if (found !== undefined) {
            return found.mediaType;
        }
        // HB-1004 addendum 26: snapshot each descent slot
        // exactly once — checking isRecord(value['message'])
        // and then re-reading it let a getter answer the
        // inner message first and a non-record second.
        let next;
        for (const key of WRAPPER_KEYS) {
            const value = current[key];
            if (isRecord(value)) {
                const inner = value['message'];
                next = isRecord(inner) ? inner : value;
                break;
            }
        }
        if (next === undefined) {
            const content = current['content'];
            const message = current['message'];
            if (isRecord(content)) {
                next = content;
            }
            else if (isRecord(message)) {
                next = message;
            }
            else {
                return undefined;
            }
        }
        current = next;
    }
    return undefined;
};
exports.getMediaType = getMediaType;
const findLocation = (node) => {
    for (const key of LOCATION_KEYS) {
        const value = node[key];
        if (!isRecord(value)) {
            continue;
        }
        const latitude = finiteNumber(value['degreesLatitude'] ?? value['latitude']);
        const longitude = finiteNumber(value['degreesLongitude'] ?? value['longitude']);
        if (latitude !== undefined && longitude !== undefined) {
            return { degreesLatitude: latitude, degreesLongitude: longitude };
        }
    }
    return undefined;
};
const extractMedia = (record) => {
    const media = {};
    // HB-1004 addenda 8 + 17: snapshot every field exactly
    // once and copy byte fields into the result. Re-reading a
    // hash for the assignment let a getter validate as a
    // 32-byte digest and assign a plain object, breaking the
    // never-throws contract downstream; aliasing the input
    // buffers let later mutation rewrite the verdict.
    const key = record['mediaKey'];
    const directPathInput = record['directPath'];
    const urlInput = record['url'];
    const mimetypeInput = record['mimetype'];
    const fileSha256Input = record['fileSha256'];
    const fileEncSha256Input = record['fileEncSha256'];
    const fileLengthInput = record['fileLength'];
    // Only a non-empty byte key is usable by a download: a string key
    // cannot be handed to the downloader as-is, so counting it as
    // present would report a 'ready' verdict whose media carries no
    // key at all (HB-633). A string key classifies as missing, like
    // the empty string already did.
    // The key must be exactly 32 bytes (HB-633 addendum 2): the
    // downloader rejects any other length and the upload path is
    // equally strict, so a shorter or longer byte key classifies as
    // missing instead of earning a 'ready' verdict it cannot fulfil.
    const hasKey = key instanceof Uint8Array && trueByteLength(key) === 32;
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
    const directPath = (0, media_js_1.isValidMediaDirectPath)(directPathInput) ? directPathInput : undefined;
    if (directPath !== undefined) {
        media.directPath = directPath;
    }
    const url = (0, media_js_1.isValidMediaDownloadUrl)(urlInput) ? urlInput : undefined;
    if (url !== undefined) {
        media.url = url;
    }
    const mimetype = nonEmptyString(mimetypeInput);
    if (mimetype !== undefined) {
        media.mimetype = mimetype;
    }
    // The hashes must be exactly 32 bytes too (HB-633 addendum 3):
    // the downloader rejects any other length, so returning a
    // shorter or longer digest would earn a 'ready' verdict the
    // returned media cannot fulfil — a wrong-length hash is not
    // returned, like the string key in HB-633 proper.
    if (fileSha256Input instanceof Uint8Array && trueByteLength(fileSha256Input) === 32) {
        media.fileSha256 = new Uint8Array(fileSha256Input);
    }
    if (fileEncSha256Input instanceof Uint8Array && trueByteLength(fileEncSha256Input) === 32) {
        media.fileEncSha256 = new Uint8Array(fileEncSha256Input);
    }
    const fileLength = finiteNumber(fileLengthInput);
    if (fileLength !== undefined && fileLength >= 0) {
        media.fileLength = Math.trunc(fileLength);
    }
    return { media, hasKey, hasLocation: directPath !== undefined || url !== undefined };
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
    const visited = new Set();
    let current = input;
    const unavailable = (reason, mediaType) => {
        const result = { status: 'unavailable', reason, viewOnce, spoiler, wrappers: [...wrappers] };
        if (mediaType !== undefined) {
            result.mediaType = mediaType;
        }
        return result;
    };
    for (;;) {
        if (!isRecord(current)) {
            return unavailable('message-absent');
        }
        if (visited.has(current)) {
            return unavailable('wrapper-cycle');
        }
        visited.add(current);
        // Only a genuinely truthy marker counts (HB-687): falsy wire
        // values such as 0, null or '' mean the flag is unset, so
        // treating mere presence as a mark would condemn ordinary
        // messages as view-once. The recorded truthy forms are the
        // boolean true and the numeric 1.
        const viewOnceFlag = current['viewOnce'];
        if (viewOnceFlag === true || viewOnceFlag === 1) {
            viewOnce = true;
        }
        if (spoilerOf(current)) {
            spoiler = true;
        }
        const stub = stubReason(current);
        if (stub !== undefined) {
            return unavailable(stub);
        }
        const found = findMedia(current);
        if (found !== undefined) {
            const mediaViewOnceFlag = found.record['viewOnce'];
            if (mediaViewOnceFlag === true || mediaViewOnceFlag === 1) {
                viewOnce = true;
            }
            if (spoilerOf(found.record)) {
                spoiler = true;
            }
            const { media, hasKey, hasLocation } = extractMedia(found.record);
            // The plaintext exception (HB-633 addendum 4): a blob
            // whose hashes prove it was stored unencrypted downloads
            // fine with NO media key (MediaService.downloadMedia),
            // so reporting it 'missing-media-key' here contradicted
            // the downloader and made hosts skip media that would
            // have downloaded.
            if (!hasKey && !isPlaintextMedia(media)) {
                return unavailable('missing-media-key', found.mediaType);
            }
            if (!hasLocation) {
                return unavailable('missing-media-location', found.mediaType);
            }
            return { status: 'ready', reason: 'ready', viewOnce, spoiler, wrappers: [...wrappers], mediaType: found.mediaType, media };
        }
        const location = findLocation(current);
        if (location !== undefined) {
            return { status: 'ready', reason: 'ready', viewOnce, spoiler, wrappers: [...wrappers], location };
        }
        // Descend one layer: a wrapper field, the parsed `content`
        // entry, or a bare `message` envelope, in that order.
        // HB-1004 addendum 26: snapshot each descent slot
        // exactly once, as in getMediaType above.
        let next;
        let wrapper;
        for (const key of WRAPPER_KEYS) {
            const value = current[key];
            if (isRecord(value)) {
                wrapper = key;
                const inner = value['message'];
                next = isRecord(inner) ? inner : value;
                break;
            }
        }
        if (wrapper === undefined) {
            const content = current['content'];
            const message = current['message'];
            if (isRecord(content)) {
                next = content;
            }
            else if (isRecord(message)) {
                next = message;
            }
            else {
                break;
            }
        }
        if (wrapper !== undefined) {
            if (wrappers.length >= MAX_UNWRAP_DEPTH) {
                return unavailable('wrapper-too-deep');
            }
            wrappers.push(wrapper);
            if (VIEW_ONCE_WRAPPERS.has(wrapper)) {
                viewOnce = true;
            }
            if (SPOILER_WRAPPERS.has(wrapper)) {
                spoiler = true;
            }
        }
        current = next;
    }
    return unavailable(viewOnce ? 'view-once-unavailable' : 'missing-media');
};
exports.inspectMediaDownload = inspectMediaDownload;
//# sourceMappingURL=media-inspect.js.map