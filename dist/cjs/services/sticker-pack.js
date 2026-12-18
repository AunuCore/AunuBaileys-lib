"use strict";
// Sticker-pack builder (HB-1088 allocation, batch 3.0.28).
//
// Assembles a sticker pack the way the recorded donor
// builder does: each sticker is validated as WebP (or
// converted through a host port — this tree carries no
// image library), named by its sha256, bundled with the
// tray icon into a stored-method ZIP, and uploaded as
// encrypted media under the sticker-pack media type. The
// result is a StickerPackInput ready for the content
// encoder; the pack thumbnail rides the same media key
// through the thumbnail-sticker-pack upload when the host
// supplies a thumbnail port.
//
// Hardening (run-3010 hunt, fix1351-1355): every port
// await is time-bounded and its failures structured
// (HB-1043 addendum 47); upload descriptors are verified
// against the bytes before anything is stamped (HB-957
// addendum 7); source bytes are snapshotted before any
// hash or await so caller mutation cannot split a name
// from its ZIP entry (HB-1004 addendum 342); the pack id
// is bound to the plain-file-name domain and the ZIP
// writer refuses uint16/uint32 wraps (HB-982 addendum
// 170); WebP judgement is the tree's chunk parser, not a
// magic scan (HB-1091).
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildStickerPack = exports.buildStoredZip = exports.STICKER_PACK_MAX_THUMBNAIL_BYTES = exports.STICKER_PACK_MAX_COVER_BYTES = exports.STICKER_PACK_MAX_STICKER_BYTES = exports.STICKER_PACK_MAX_STICKERS = void 0;
const node_crypto_1 = require("node:crypto");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const media_js_1 = require("./media.js");
const messages_js_1 = require("./messages.js");
const sticker_exif_js_1 = require("./sticker-exif.js");
/** Recorded pack limits (donor builder facts). */
exports.STICKER_PACK_MAX_STICKERS = 60;
exports.STICKER_PACK_MAX_STICKER_BYTES = 1024 * 1024;
exports.STICKER_PACK_MAX_COVER_BYTES = 5 * 1024 * 1024;
/** Thumbnail preview cap, the encoder's thumbnail domain (HB-982 addendum 81). */
exports.STICKER_PACK_MAX_THUMBNAIL_BYTES = 256 * 1024;
const CONVERSION_CONCURRENCY = 4;
/** HB-1043 addendum 47: default bound on one host-port await, the sticker surfaces' class. */
const DEFAULT_PORT_TIMEOUT_MS = 120_000;
const MAX_PORT_TIMEOUT_MS = 2_147_483_647;
/** Encoder epoch-seconds domain for mediaKeyTimestamp. */
const MAX_EPOCH_SECONDS = 4_102_444_800;
/** Plain-file-name domain for the tray icon name (packId + '.webp' must fit). */
const MAX_PACK_ID_LENGTH = 250;
const FILE_NAME_CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]/;
const fail = (code, message, details = {}) => {
    throw new errors_js_1.KernelError(`sticker-pack/${code}`, message, details);
};
const sanitizePortTimeoutMs = (value) => {
    if (value === undefined) {
        return DEFAULT_PORT_TIMEOUT_MS;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        return fail('invalid-request', 'stickerPack.portTimeoutMs must be a finite positive number of milliseconds');
    }
    return Math.max(1, Math.min(MAX_PORT_TIMEOUT_MS, Math.round(value)));
};
/**
 * HB-1043 addendum 47: one host-port await under a time
 * bound — a port that never settles used to hang the
 * builder forever (the sticker surfaces' discipline,
 * HB-1043 addendum 11). Port failures surface as
 * structured sticker-pack errors, never the raw throw.
 */
const awaitPortBounded = async (start, timeoutMs, what) => {
    let timer;
    try {
        return await new Promise((resolve, reject) => {
            timer = setTimeout(() => {
                reject(new errors_js_1.KernelError('sticker-pack/port-timeout', `${what} did not settle within ${timeoutMs} ms`, { timeoutMs }));
            }, timeoutMs);
            let started;
            try {
                started = (0, thenable_js_1.adoptThenable)(start());
            }
            catch (error) {
                reject(error);
                return;
            }
            started.then(resolve, reject);
        });
    }
    catch (error) {
        if (error instanceof errors_js_1.KernelError) {
            throw error;
        }
        return fail('port-failed', `${what} failed`, { reason: (0, errors_js_1.safeErrorMessage)(error) });
    }
    finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
};
const sha256 = (bytes) => new Uint8Array((0, node_crypto_1.createHash)('sha256').update(bytes).digest());
const sha256Hex = (bytes) => (0, node_crypto_1.createHash)('sha256').update(bytes).digest('hex');
const bytesEqual = (a, b) => {
    if ((0, safe_render_js_1.intrinsicByteLength)(a) !== (0, safe_render_js_1.intrinsicByteLength)(b)) {
        return false;
    }
    const left = (0, safe_render_js_1.copyIntrinsicBytes)(a);
    const right = (0, safe_render_js_1.copyIntrinsicBytes)(b);
    for (let i = 0; i < left.length; i += 1) {
        if (left[i] !== right[i]) {
            return false;
        }
    }
    return true;
};
const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
        let c = n;
        for (let k = 0; k < 8; k += 1) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[n] = c >>> 0;
    }
    return table;
})();
const crc32 = (bytes) => {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
};
/**
 * Bundle named entries into a stored-method (uncompressed)
 * ZIP — the recorded pack container. Entry order is the
 * caller's; timestamps are pinned to the DOS epoch so the
 * bundle is byte-stable for identical inputs. HB-982
 * addendum 170: names, entry counts and offsets are
 * judged against the uint16/uint32 header domains — an
 * over-domain value used to wrap into a corrupt header.
 */
const buildStoredZip = (entries) => {
    if (!Array.isArray(entries) || entries.length > 0xffff) {
        return fail('invalid-zip', 'a stored ZIP carries at most 65535 entries', {
            count: Array.isArray(entries) ? entries.length : 'unknown'
        });
    }
    const encoder = new TextEncoder();
    const chunks = [];
    const central = [];
    let offset = 0;
    const push = (chunk) => {
        chunks.push(chunk);
        offset += chunk.byteLength;
        if (offset > 0xffffffff) {
            fail('invalid-zip', 'a stored ZIP offset exceeds the uint32 header domain');
        }
    };
    for (const entry of entries) {
        if (!entry || typeof entry.name !== 'string' || !(entry.bytes instanceof Uint8Array)) {
            return fail('invalid-zip', 'stored ZIP entries need a name and bytes');
        }
        const nameBytes = encoder.encode(entry.name);
        if (nameBytes.byteLength > 0xffff) {
            return fail('invalid-zip', 'a stored ZIP entry name exceeds the uint16 header domain', {
                nameBytes: nameBytes.byteLength
            });
        }
        const entryBytes = (0, safe_render_js_1.copyIntrinsicBytes)(entry.bytes);
        if (entryBytes.byteLength > 0xffffffff) {
            return fail('invalid-zip', 'a stored ZIP entry exceeds the uint32 header domain');
        }
        const crc = crc32(entryBytes);
        const local = new DataView(new ArrayBuffer(30));
        local.setUint32(0, 0x04034b50, true);
        local.setUint16(4, 20, true);
        local.setUint16(8, 0, true);
        local.setUint16(10, 0, true);
        local.setUint16(12, 0x21, true);
        local.setUint32(14, crc, true);
        local.setUint32(18, entryBytes.byteLength, true);
        local.setUint32(22, entryBytes.byteLength, true);
        local.setUint16(26, nameBytes.byteLength, true);
        const localOffset = offset;
        push(new Uint8Array(local.buffer));
        push(nameBytes);
        push(entryBytes);
        const header = new DataView(new ArrayBuffer(46));
        header.setUint32(0, 0x02014b50, true);
        header.setUint16(4, 20, true);
        header.setUint16(6, 20, true);
        header.setUint16(12, 0x21, true);
        header.setUint32(16, crc, true);
        header.setUint32(20, entryBytes.byteLength, true);
        header.setUint32(24, entryBytes.byteLength, true);
        header.setUint16(28, nameBytes.byteLength, true);
        header.setUint32(42, localOffset, true);
        central.push(new Uint8Array(header.buffer), nameBytes);
    }
    const centralOffset = offset;
    for (const chunk of central) {
        push(chunk);
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, entries.length, true);
    end.setUint16(10, entries.length, true);
    end.setUint32(12, offset - centralOffset, true);
    end.setUint32(16, centralOffset, true);
    push(new Uint8Array(end.buffer));
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const zip = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) {
        zip.set(chunk, at);
        at += chunk.byteLength;
    }
    return zip;
};
exports.buildStoredZip = buildStoredZip;
const reqPackText = (value, what) => {
    if (typeof value !== 'string' || value.trim().length === 0) {
        return fail('invalid-request', `${what} must be a non-blank string`);
    }
    return value;
};
/**
 * HB-982 addendum 170: the pack id becomes the tray icon
 * file name (`${packId}.webp`) inside the ZIP and the
 * proto — bind it to the plain-file-name domain the
 * encoder enforces, before any upload can orphan a blob
 * behind an encoder refusal.
 */
const reqPackId = (value) => {
    const packId = reqPackText(value, 'stickerPack.stickerPackId');
    if (packId.length > MAX_PACK_ID_LENGTH ||
        packId === '.' ||
        packId === '..' ||
        packId.includes('/') ||
        packId.includes('\\') ||
        FILE_NAME_CONTROL.test(packId) ||
        (0, safe_render_js_1.hasLoneSurrogate)(packId)) {
        return fail('invalid-request', 'stickerPack.stickerPackId must be a plain file name of at most 250 characters');
    }
    return packId;
};
/**
 * HB-1091: the tree's chunk-level WebP judgement — a
 * readable canvas is required (a bare RIFF header is not
 * a sticker), and animation is the VP8X flag / ANIM
 * chunk verdict, never a substring scan of the payload.
 */
const judgeWebP = (bytes, what) => {
    if (!(0, sticker_exif_js_1.isWebPBuffer)(bytes) || (0, sticker_exif_js_1.webpCanvasSize)(bytes) === undefined) {
        return fail('invalid-sticker', `${what} is not a decodable WebP image`);
    }
    return { animated: (0, sticker_exif_js_1.webpIsAnimated)(bytes) };
};
const toWebP = async (snapshot, convert, timeoutMs, what) => {
    if ((0, sticker_exif_js_1.isWebPBuffer)(snapshot)) {
        return snapshot;
    }
    if (convert === undefined) {
        return fail('invalid-sticker', `${what} is not WebP and no conversion port was supplied`);
    }
    const convertedRaw = await awaitPortBounded(() => convert((0, safe_render_js_1.copyIntrinsicBytes)(snapshot)), timeoutMs, `${what} conversion`);
    if (!(convertedRaw instanceof Uint8Array)) {
        return fail('invalid-sticker', `${what} conversion did not produce WebP bytes`);
    }
    // HB-1004 addendum 342: the port's answer is snapshotted
    // before judgement — a buffer the port keeps mutating
    // must not split the hash from the ZIP entry.
    const converted = (0, safe_render_js_1.copyIntrinsicBytes)(convertedRaw);
    if (!(0, sticker_exif_js_1.isWebPBuffer)(converted)) {
        return fail('invalid-sticker', `${what} conversion did not produce WebP bytes`);
    }
    return converted;
};
const reqUploadBytes = (value, what) => {
    if (!(value instanceof Uint8Array) || (0, safe_render_js_1.intrinsicByteLength)(value) !== 32) {
        return fail('invalid-upload', `${what} must be exactly 32 bytes`);
    }
    return (0, safe_render_js_1.copyIntrinsicBytes)(value);
};
/**
 * HB-957 addendum 7: an upload descriptor is stamped
 * only after it is verified against the bytes it
 * claims — hash pair, media key, and direct path. A
 * descriptor for other bytes used to mint a pack no
 * receiver could ever download.
 */
const verifyUploadDescriptor = (uploaded, plaintext, mediaType, what) => {
    if (!uploaded || typeof uploaded !== 'object') {
        return fail('invalid-upload', `${what} upload returned no descriptor`);
    }
    const mediaKey = reqUploadBytes(uploaded.mediaKey, `${what}.mediaKey`);
    const fileSha256 = reqUploadBytes(uploaded.fileSha256, `${what}.fileSha256`);
    const fileEncSha256 = reqUploadBytes(uploaded.fileEncSha256, `${what}.fileEncSha256`);
    if (!(0, media_js_1.isValidMediaDirectPath)(uploaded.directPath)) {
        return fail('invalid-upload', `${what}.directPath is not a valid media direct path`);
    }
    if (!bytesEqual(fileSha256, sha256(plaintext))) {
        return fail('invalid-upload', `${what}.fileSha256 does not match the uploaded bytes`);
    }
    if (!bytesEqual(fileEncSha256, (0, media_js_1.computeMediaEncSha256)(mediaKey, mediaType, plaintext))) {
        return fail('invalid-upload', `${what}.fileEncSha256 does not match the uploaded bytes under its media key`);
    }
    return { directPath: uploaded.directPath, mediaKey, fileSha256, fileEncSha256 };
};
const reqThumbnailDimension = (value, what) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
        return fail('invalid-sticker', `${what} must be a positive safe integer`);
    }
    return value;
};
/**
 * Build and upload a sticker pack, returning the content
 * input ready to send. Stickers that fail validation or
 * conversion are skipped (the donor shape); a pack with
 * no surviving sticker refuses. The tray icon is
 * required and capped; its thumbnail uploads under the
 * pack's media key when the host supplies the port.
 */
const buildStickerPack = async (request, ports) => {
    if (!request || typeof request !== 'object') {
        return fail('invalid-request', 'buildStickerPack requires a request object');
    }
    if (!ports || typeof ports !== 'object' || !ports.upload || typeof ports.upload.uploadMedia !== 'function') {
        return fail('invalid-request', 'buildStickerPack requires an upload port');
    }
    const timeoutMs = sanitizePortTimeoutMs(ports.portTimeoutMs);
    const name = reqPackText(request.name, 'stickerPack.name');
    const publisher = reqPackText(request.publisher, 'stickerPack.publisher');
    if (!Array.isArray(request.stickers) || request.stickers.length === 0) {
        return fail('invalid-request', 'stickerPack.stickers must be a non-empty array');
    }
    if (request.stickers.length > exports.STICKER_PACK_MAX_STICKERS) {
        return fail('invalid-request', `a sticker pack carries at most ${exports.STICKER_PACK_MAX_STICKERS} stickers`, {
            count: request.stickers.length
        });
    }
    if (!(request.cover instanceof Uint8Array) || (0, safe_render_js_1.intrinsicByteLength)(request.cover) === 0) {
        return fail('invalid-request', 'stickerPack.cover (the tray icon) is required');
    }
    // HB-1004 addendum 342: every source is snapshotted
    // before the first judgement or await — caller or
    // port mutation during a later lane cannot split a
    // sticker's sha256 name from its ZIP entry.
    const coverSnapshot = (0, safe_render_js_1.copyIntrinsicBytes)(request.cover);
    if (coverSnapshot.byteLength > exports.STICKER_PACK_MAX_COVER_BYTES) {
        return fail('invalid-request', `the tray icon exceeds the ${exports.STICKER_PACK_MAX_COVER_BYTES}-byte cap`);
    }
    const stickerSources = request.stickers.map((source) => ({
        bytes: source && source.bytes instanceof Uint8Array ? (0, safe_render_js_1.copyIntrinsicBytes)(source.bytes) : undefined,
        emojis: source?.emojis
    }));
    const stickerPackId = request.stickerPackId === undefined ? (0, messages_js_1.generateMessageId)() : reqPackId(request.stickerPackId);
    const trayIconFileName = `${stickerPackId}.webp`;
    // HB-1043 addendum 47: the clock is read and judged
    // before the first upload — a throwing or
    // out-of-domain clock used to explode after the pack
    // blob landed, orphaning it without a retry input.
    let mediaKeyTimestamp;
    try {
        mediaKeyTimestamp = ports.nowSeconds !== undefined ? ports.nowSeconds() : Math.floor(Date.now() / 1000);
    }
    catch (error) {
        return fail('port-failed', 'the sticker pack clock failed', { reason: (0, errors_js_1.safeErrorMessage)(error) });
    }
    if (!Number.isSafeInteger(mediaKeyTimestamp) || mediaKeyTimestamp < 0 || mediaKeyTimestamp > MAX_EPOCH_SECONDS) {
        return fail('invalid-request', 'stickerPack.nowSeconds must return epoch seconds in the encoder domain');
    }
    const cover = await toWebP(coverSnapshot, ports.convert, timeoutMs, 'stickerPack.cover');
    if (cover.byteLength > exports.STICKER_PACK_MAX_COVER_BYTES) {
        return fail('invalid-request', `the converted tray icon exceeds the ${exports.STICKER_PACK_MAX_COVER_BYTES}-byte cap`);
    }
    judgeWebP(cover, 'stickerPack.cover');
    // Bounded conversion lanes: at most CONVERSION_CONCURRENCY
    // stickers convert at once; failures skip their sticker.
    const prepared = [];
    for (let laneStart = 0; laneStart < stickerSources.length; laneStart += CONVERSION_CONCURRENCY) {
        const lane = stickerSources.slice(laneStart, laneStart + CONVERSION_CONCURRENCY);
        const settled = await Promise.all(lane.map(async (source) => {
            try {
                if (source.bytes === undefined || source.bytes.byteLength === 0) {
                    return undefined;
                }
                const webp = await toWebP(source.bytes, ports.convert, timeoutMs, 'stickerPack.stickers[]');
                if (webp.byteLength > exports.STICKER_PACK_MAX_STICKER_BYTES) {
                    return undefined;
                }
                const { animated } = judgeWebP(webp, 'stickerPack.stickers[]');
                const entry = {
                    fileName: `${sha256Hex(webp)}.webp`,
                    bytes: webp
                };
                if (animated) {
                    entry.isAnimated = true;
                }
                if (source.emojis !== undefined) {
                    entry.emojis = source.emojis;
                }
                return entry;
            }
            catch {
                return undefined;
            }
        }));
        for (const entry of settled) {
            if (entry !== undefined) {
                prepared.push(entry);
            }
        }
    }
    if (prepared.length === 0) {
        return fail('invalid-sticker', 'no sticker survived validation or conversion');
    }
    const zip = (0, exports.buildStoredZip)([
        ...prepared.map((entry) => ({ name: entry.fileName, bytes: entry.bytes })),
        { name: trayIconFileName, bytes: cover }
    ]);
    const uploadedRaw = await awaitPortBounded(() => ports.upload.uploadMedia((0, safe_render_js_1.copyIntrinsicBytes)(zip), { mediaType: 'sticker-pack' }), timeoutMs, 'sticker pack upload');
    const uploaded = verifyUploadDescriptor(uploadedRaw, zip, 'sticker-pack', 'stickerPack');
    const input = {
        stickerPackId,
        name,
        publisher,
        stickers: prepared.map((entry) => {
            const { bytes: _bytes, ...meta } = entry;
            return meta;
        }),
        fileLength: zip.byteLength,
        fileSha256: uploaded.fileSha256,
        fileEncSha256: uploaded.fileEncSha256,
        mediaKey: uploaded.mediaKey,
        directPath: uploaded.directPath,
        mediaKeyTimestamp,
        trayIconFileName,
        stickerPackSize: zip.byteLength,
        // StickerPackOrigin.USER_CREATED (recorded enum).
        stickerPackOrigin: 2
    };
    if (request.packDescription !== undefined) {
        input.packDescription = request.packDescription;
    }
    if (request.caption !== undefined) {
        input.caption = request.caption;
    }
    if (ports.thumbnail !== undefined) {
        // The recorded builder treats thumbnail failure as
        // non-fatal: the pack ships without thumbnail
        // facets rather than refusing whole. The port
        // await is still bounded (HB-1043 addendum 47),
        // and a descriptor that fails verification is a
        // failure like any other — never stamped.
        try {
            const thumbnailRaw = await awaitPortBounded(() => ports.thumbnail((0, safe_render_js_1.copyIntrinsicBytes)(cover)), timeoutMs, 'sticker pack thumbnail');
            if (thumbnailRaw && thumbnailRaw.bytes instanceof Uint8Array && (0, safe_render_js_1.intrinsicByteLength)(thumbnailRaw.bytes) > 0) {
                const thumbnailBytes = (0, safe_render_js_1.copyIntrinsicBytes)(thumbnailRaw.bytes);
                if (thumbnailBytes.byteLength > exports.STICKER_PACK_MAX_THUMBNAIL_BYTES) {
                    return fail('invalid-sticker', `the pack thumbnail exceeds the ${exports.STICKER_PACK_MAX_THUMBNAIL_BYTES}-byte cap`);
                }
                const height = reqThumbnailDimension(thumbnailRaw.height, 'stickerPack.thumbnailHeight');
                const width = reqThumbnailDimension(thumbnailRaw.width, 'stickerPack.thumbnailWidth');
                const thumbUploadedRaw = await awaitPortBounded(() => ports.upload.uploadMedia((0, safe_render_js_1.copyIntrinsicBytes)(thumbnailBytes), {
                    mediaType: 'thumbnail-sticker-pack',
                    mediaKey: (0, safe_render_js_1.copyIntrinsicBytes)(uploaded.mediaKey)
                }), timeoutMs, 'sticker pack thumbnail upload');
                const thumbUploaded = verifyUploadDescriptor(thumbUploadedRaw, thumbnailBytes, 'thumbnail-sticker-pack', 'stickerPack.thumbnail');
                if (!bytesEqual(thumbUploaded.mediaKey, uploaded.mediaKey)) {
                    return fail('invalid-upload', 'stickerPack.thumbnail.mediaKey does not match the pack media key');
                }
                input.thumbnailDirectPath = thumbUploaded.directPath;
                input.thumbnailSha256 = thumbUploaded.fileSha256;
                input.thumbnailEncSha256 = thumbUploaded.fileEncSha256;
                input.thumbnailHeight = height;
                input.thumbnailWidth = width;
                input.imageDataHash = (0, node_crypto_1.createHash)('sha256').update(thumbnailBytes).digest('base64');
            }
        }
        catch (error) {
            if (error instanceof errors_js_1.KernelError && error.code === 'sticker-pack/invalid-upload') {
                // A descriptor that does not verify is not a
                // soft thumbnail failure — surface it with
                // the pack upload attached for retry.
                throw new errors_js_1.KernelError(error.code, error.message, { ...error.context, packDirectPath: uploaded.directPath });
            }
            // Thumbnail facets stay absent (see above).
        }
    }
    return input;
};
exports.buildStickerPack = buildStickerPack;
//# sourceMappingURL=sticker-pack.js.map