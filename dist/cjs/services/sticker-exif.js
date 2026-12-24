"use strict";
// Shared WebP sticker EXIF machinery (D-1100-A): the chunk surgery
// and TIFF/JSON payload handling that used to live privately inside
// the sound-sticker pipeline, generalised to the full recorded
// sticker metadata document. A sticker WebP carries one EXIF chunk
// whose payload is a little-endian TIFF wrapper (tag 0x5741, type 7)
// around a JSON document. The recorded keys of that document are the
// pack metadata — "sticker-pack-id", "sticker-pack-name",
// "sticker-pack-publisher", "emojis" — plus the sound-sticker link
// key "sound-sha256" stamped by the sound-sticker pipeline.
//
// Writers fail with structured KernelErrors ('service/invalid-request',
// the established code for bad local input in this area). Readers are
// the receive-side surface: they never throw — a sticker whose EXIF
// is absent, malformed, or carries none of the recorded keys simply
// reads as undefined, because EXIF arrives inside peer-supplied bytes
// and a hostile or corrupt sticker must not break the receive path.
Object.defineProperty(exports, "__esModule", { value: true });
exports.readSoundSha256FromWebP = exports.readStickerExifFromWebP = exports.readWebpExifData = exports.writeStickerExifToWebP = exports.writeWebpExif = exports.buildStickerExifPayload = exports.buildExifChunkData = exports.webpIsAnimated = exports.webpCanvasSize = exports.readWebpChunks = exports.fourCCAt = exports.writeUIntLE = exports.writeU32LE = exports.readU32LE = exports.isWebPBuffer = void 0;
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`service/${code}`, message, context);
};
const invalid = (message, context) => fail('invalid-request', message, context);
const isRecord = (value) => {
    try {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    catch {
        return false;
    }
};
// HB-1004 addenda 217/234/236: the shape probes themselves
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
// fix2235 (HB-957 addendum 17): bytes carrying a
// definitive refusal field — acknowledged:false or a
// present, non-empty error/errors — state their own
// failure, so lawful WebP material riding beside it must
// not inspect, classify, or take an EXIF stamp as
// success. This is the ack judgement of fix2136/2137
// applied to the WebP byte surfaces. A throwing accessor
// is unreadable, hence refused, never a raw escape.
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
        return true;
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
// HB-1004 addendum 218: typeof answers 'function' for a revoked
// callable, yet every call throws — a dead port must fail the
// construction verdict, not the first use.
const isLiveCallable = (value) => {
    try {
        Object.getPrototypeOf(value);
        return true;
    }
    catch {
        return false;
    }
};
// ---- WebP byte helpers -----------------------------------------------------------
/** RIFF/WEBP magic check: 'RIFF' at 0 and 'WEBP' at 8, at least the 12-byte header. */
const isWebPBuffer = (bytes) => {
    // fix2344 (HB-957 addendum 22): bytes carrying a
    // definitive refusal field state their own failure —
    // they are not a WebP buffer however lawful the
    // RIFF/WEBP magic beside the field reads, the false
    // verdict error-only bytes already earn.
    if (hasDefinitiveRefusal(bytes)) {
        return false;
    }
    // HB-838: a non-bytes input is simply not a WebP buffer — this
    // predicate is the root guard for webpCanvasSize /
    // webpIsAnimated, which used to inherit a raw TypeError on
    // null from here (mirrors the instanceof checks the readers
    // in this module already carry).
    // HB-1004 addendum 152: a Proxy-wrapped view passes instanceof
    // yet its index/length traps throw — the readers below carry
    // a written never-throws contract over peer bytes, so an
    // unreadable view is simply not a WebP buffer.
    try {
        // HB-1004 addendum 195: judge the intrinsic length — a
        // view whose own length property shadows the true one
        // (5, or 999999) was refused as non-WebP or misjudged
        // against the RIFF size although its bytes are whole.
        return (bytes instanceof Uint8Array &&
            (0, safe_render_js_1.intrinsicByteLength)(bytes) >= 12 &&
            bytes[0] === 0x52 &&
            bytes[1] === 0x49 &&
            bytes[2] === 0x46 &&
            bytes[3] === 0x46 &&
            bytes[8] === 0x57 &&
            bytes[9] === 0x45 &&
            bytes[10] === 0x42 &&
            bytes[11] === 0x50);
    }
    catch {
        return false;
    }
};
exports.isWebPBuffer = isWebPBuffer;
const readU32LE = (bytes, offset) => ((bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16) | ((bytes[offset + 3] ?? 0) << 24)) >>>
    0;
exports.readU32LE = readU32LE;
const writeU32LE = (bytes, offset, value) => {
    bytes[offset] = value & 0xff;
    bytes[offset + 1] = (value >>> 8) & 0xff;
    bytes[offset + 2] = (value >>> 16) & 0xff;
    bytes[offset + 3] = (value >>> 24) & 0xff;
};
exports.writeU32LE = writeU32LE;
/** Writes a value into `length` little-endian bytes (the VP8X canvas fields are 3 bytes each). */
const writeUIntLE = (bytes, offset, value, length) => {
    for (let i = 0; i < length; i++) {
        bytes[offset + i] = (value >>> (8 * i)) & 0xff;
    }
};
exports.writeUIntLE = writeUIntLE;
const fourCCAt = (bytes, offset) => String.fromCharCode(bytes[offset] ?? 0, bytes[offset + 1] ?? 0, bytes[offset + 2] ?? 0, bytes[offset + 3] ?? 0);
exports.fourCCAt = fourCCAt;
/**
 * HB-1037: the RIFF size field bounds the container — the
 * walks below used to run to the buffer end whatever it
 * declared, so a file declaring 4 bytes still yielded a
 * canvas, and trailing bytes past the declared end were
 * silently dropped by the writer's rebuild. The declared
 * end must land exactly on the buffer end.
 */
const riffEndOf = (webp) => {
    // HB-1004 addendum 152: the size reads go through the view's
    // traps on a Proxy-wrapped input — an unreadable header is
    // malformed, never a raw throw out of a reader.
    try {
        const riffSize = (0, exports.readU32LE)(webp, 4);
        // HB-1004 addendum 195: the declared end is judged
        // against the intrinsic length, never the view's own
        // (possibly shadowed) length claim.
        if (riffSize < 4 || 8 + riffSize !== (0, safe_render_js_1.intrinsicByteLength)(webp)) {
            return undefined;
        }
        return 8 + riffSize;
    }
    catch {
        return undefined;
    }
};
/** True when a chunk walk landed exactly on the RIFF end (a final odd chunk may omit its pad byte). */
const walkLandedOnRiffEnd = (offset, riffEnd) => offset === riffEnd || offset === riffEnd + 1;
/**
 * HB-1004 addendum 276: every WebP walk judges ONE intrinsic
 * copy of the caller's bytes. The walks used to read through
 * the caller's view (index reads, subarray, slice), so a
 * lying subclass/Proxy view fabricated the canvas and EXIF
 * the analysis certified while the intrinsic bytes said
 * otherwise — and the writer rebuilt a container from the
 * fabricated slices. An unmeasurable view, or a copy whose
 * length disagrees with the intrinsic length, is malformed.
 */
/**
 * fix2152 (HB-982 addendum 256): the WebP reader's input
 * cap, judged from the intrinsic length before any copy —
 * the metadata computation's 64 MiB class (media-inspect).
 * The sticker surfaces cap their own inputs far below this
 * (5 MiB) before calling, and the canvas probe also serves
 * plain image bytes, so the sticker cap itself would
 * refuse lawful images here. An oversize input used to be
 * copied whole before the first RIFF verdict.
 */
const MAX_WEBP_INPUT_BYTES = 64 * 1024 * 1024;
const intrinsicWebpCopy = (webp) => {
    if (!isBytes(webp)) {
        return undefined;
    }
    // fix2235 (HB-957 addendum 17): the refusal judgement
    // stands on the caller's bytes at this shared gate —
    // the intrinsic copy would shed the field, and every
    // reader/writer behind it (canvas, chunks, EXIF)
    // would certify material declared failed.
    if (hasDefinitiveRefusal(webp)) {
        return undefined;
    }
    const length = (0, safe_render_js_1.intrinsicByteLength)(webp);
    if (length < 0 || length > MAX_WEBP_INPUT_BYTES) {
        return undefined;
    }
    const copy = (0, safe_render_js_1.copyIntrinsicBytes)(webp);
    return copy.length === length ? copy : undefined;
};
/**
 * Splits a WebP into its chunks (data slices are copies). Throws a
 * structured error when a chunk's declared size overruns the file —
 * the writer-side behaviour; readers use their own guarded walk.
 */
const readWebpChunks = (webpInput) => {
    // HB-839: a non-bytes input is refused structurally at the
    // boundary — null/undefined used to throw a raw TypeError
    // reading .length (the guarded reader tryReadWebpChunks was
    // already protected through isWebPBuffer).
    if (!isBytes(webpInput)) {
        return invalid('readWebpChunks requires the WebP bytes');
    }
    const webp = intrinsicWebpCopy(webpInput);
    if (webp === undefined) {
        return invalid('malformed WebP: bytes could not be read');
    }
    const riffEnd = riffEndOf(webp);
    if (riffEnd === undefined) {
        return invalid('malformed WebP: RIFF size does not match the file');
    }
    // HB-1004 addendum 152: the walk reads through the view —
    // a Proxy-wrapped input whose traps throw mid-walk is a
    // malformed WebP, not a raw escape past this structured
    // contract.
    try {
        const chunks = [];
        let offset = 12;
        while (offset + 8 <= riffEnd) {
            // HB-982 addendum 30: cap the chunk count — 200.000 empty
            // chunks materialised 200.001 entries for a 1.6 MB file.
            if (chunks.length >= MAX_WEBP_CHUNKS) {
                return invalid('malformed WebP: too many chunks');
            }
            const fourCC = (0, exports.fourCCAt)(webp, offset);
            const size = (0, exports.readU32LE)(webp, offset + 4);
            if (offset + 8 + size > riffEnd) {
                return invalid('malformed WebP: chunk overruns the file');
            }
            chunks.push({ fourCC, data: webp.slice(offset + 8, offset + 8 + size) });
            offset += 8 + size + (size % 2);
        }
        // HB-1037: bytes the walk could not account for (a
        // trailing tail shorter than a chunk header) used to be
        // dropped silently by the writer's rebuild.
        if (!walkLandedOnRiffEnd(offset, riffEnd)) {
            return invalid('malformed WebP: trailing bytes past the last chunk');
        }
        return chunks;
    }
    catch (error) {
        if (isKernelError(error)) {
            throw error;
        }
        return invalid('malformed WebP: bytes could not be read');
    }
};
exports.readWebpChunks = readWebpChunks;
/** HB-982 addendum 30: chunk-count cap for every WebP walk in this module. */
const MAX_WEBP_CHUNKS = 1024;
/** Guarded chunk walk for readers: any malformation reads as "no chunks". */
const tryReadWebpChunks = (webpInput) => {
    // HB-1004 addendum 276: judge the intrinsic copy, like
    // every walk in this module.
    const webp = intrinsicWebpCopy(webpInput);
    if (webp === undefined) {
        return undefined;
    }
    return tryReadWebpChunksOnCopy(webp);
};
/** The chunk walk over an already-intrinsic copy (one copy may serve several walks). */
const tryReadWebpChunksOnCopy = (webp) => {
    if (!(0, exports.isWebPBuffer)(webp)) {
        return undefined;
    }
    const riffEnd = riffEndOf(webp);
    if (riffEnd === undefined) {
        return undefined;
    }
    // HB-1004 addendum 152: a Proxy-wrapped view whose traps
    // throw mid-walk reads as "no chunks" — this walk backs
    // readers that never throw.
    try {
        const chunks = [];
        let offset = 12;
        while (offset + 8 <= riffEnd) {
            if (chunks.length >= MAX_WEBP_CHUNKS) {
                return undefined;
            }
            const size = (0, exports.readU32LE)(webp, offset + 4);
            if (offset + 8 + size > riffEnd) {
                return undefined;
            }
            chunks.push({ fourCC: (0, exports.fourCCAt)(webp, offset), data: webp.subarray(offset + 8, offset + 8 + size) });
            offset += 8 + size + (size % 2);
        }
        return walkLandedOnRiffEnd(offset, riffEnd) ? chunks : undefined;
    }
    catch {
        return undefined;
    }
};
/**
 * HB-982 addendum 30: early-stop header walk for the canvas /
 * animated readers. It visits chunk headers in order without
 * materialising the chunk list, stops as soon as `visit`
 * answers, and never walks past the chunk cap — a valid VP8X
 * followed by 200.000 empty chunks (or a trailing overrun) used
 * to cost two full walks and still answer "unknown".
 */
const walkWebpHeaders = (webpInput, visit) => {
    // HB-1004 addendum 276: judge the intrinsic copy, like
    // every walk in this module.
    const webp = intrinsicWebpCopy(webpInput);
    if (webp === undefined) {
        return undefined;
    }
    const riffEnd = riffEndOf(webp);
    if (riffEnd === undefined) {
        return undefined;
    }
    // HB-1004 addendum 152: the header reads and the subarray
    // go through the view — a Proxy-wrapped input answers
    // "unknown", never a raw throw out of a reader.
    try {
        let offset = 12;
        let examined = 0;
        while (offset + 8 <= riffEnd && examined < MAX_WEBP_CHUNKS) {
            examined += 1;
            const size = (0, exports.readU32LE)(webp, offset + 4);
            if (offset + 8 + size > riffEnd) {
                return undefined;
            }
            const answer = visit((0, exports.fourCCAt)(webp, offset), webp.subarray(offset + 8, offset + 8 + size));
            if (answer !== undefined) {
                return answer;
            }
            offset += 8 + size + (size % 2);
        }
        return undefined;
    }
    catch {
        return undefined;
    }
};
const MAX_WEBP_DIMENSION = 16384;
const readWebpImageSize = (fourCC, data) => {
    if (fourCC === 'VP8L') {
        // HB-1037 addendum 11: exactly the 5-byte header is
        // no image — a VP8L chunk carrying zero bits of
        // image data certified a canvas no decoder can
        // render.
        if (data.length <= 5 || data[0] !== 0x2f) {
            return undefined;
        }
        const bits = (0, exports.readU32LE)(data, 1);
        if (((bits >>> 29) & 0x07) !== 0) {
            return undefined;
        }
        // The lossless header's alpha_used bit (bit 28) is
        // the VP8L alpha evidence the VP8X flag is judged
        // against (HB-1037 addendum 6).
        return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1, alphaUsed: ((bits >>> 28) & 0x01) !== 0 };
    }
    if (fourCC === 'VP8 ') {
        if (data.length < 10 || data[3] !== 0x9d || data[4] !== 0x01 || data[5] !== 0x2a || ((data[0] ?? 0) & 0x01) !== 0) {
            return undefined;
        }
        // HB-1037 addendum 9: a keyframe with show_frame=0
        // is never displayed — it certifies no canvas.
        // HB-1037 addendum 10: version bits 1-3 name the
        // bitstream version; 4-7 are reserved and a
        // conformant decoder refuses them.
        // HB-1037 addendum 11: the frame-size field (bits
        // 4-23) claims the compressed frame's byte count —
        // a claim past the chunk's own bytes is a payload
        // that is not there.
        const frameTag = data[0] ?? 0;
        if ((frameTag & 0x10) === 0 || ((frameTag >> 1) & 0x07) > 3) {
            return undefined;
        }
        // The frame tag packs frame_type (bit 0), version
        // (bits 1-3), show_frame (bit 4) and the frame
        // size (bits 5-23, 19 bits).
        const frameSize = ((frameTag >> 5) & 0x07) | ((data[1] ?? 0) << 3) | ((data[2] ?? 0) << 11);
        // HB-1037 addendum 12: the undershoot twin of
        // addendum 11 — the dimensions read below sit at
        // bytes 6-9, past the 3-byte tag and the 3-byte
        // start code, so a frameSize under 7 claims a
        // frame that ends before its own dimensions and
        // the canvas would be read from bytes outside
        // the claimed frame.
        if (frameSize < 7 || 3 + frameSize > data.length) {
            return undefined;
        }
        const width = ((data[6] ?? 0) | ((data[7] ?? 0) << 8)) & 0x3fff;
        const height = ((data[8] ?? 0) | ((data[9] ?? 0) << 8)) & 0x3fff;
        if (width < 1 || height < 1) {
            return undefined;
        }
        return { width, height, alphaUsed: false };
    }
    return undefined;
};
const readUint24LE = (data, offset) => (data[offset] ?? 0) | ((data[offset + 1] ?? 0) << 8) | ((data[offset + 2] ?? 0) << 16);
/**
 * HB-1037 addendum 13: the ALPH header byte is judged, not
 * just the chunk's non-emptiness (addendum 11). Bits 6-7
 * are reserved and must be 0; the compression field (bits
 * 0-1) names raw (0) or VP8L (1) data — 2 and 3 are
 * reserved. A raw alpha plane carries exactly one byte
 * per canvas pixel, so its length must equal
 * width * height for the canvas it describes; a shorter
 * or longer raw plane certifies alpha that is not there.
 * A VP8L-compressed plane carries no fixed length and is
 * judged by its header alone.
 */
const alphHeaderValid = (data, width, height) => {
    if (data.length < 1) {
        return false;
    }
    const header = data[0] ?? 0;
    if ((header & 0xc0) !== 0) {
        return false;
    }
    const compression = header & 0x03;
    if (compression >= 2) {
        return false;
    }
    return compression !== 0 || data.length - 1 === width * height;
};
const readWebpFrame = (data) => {
    if (data.length < 16) {
        return undefined;
    }
    // HB-1037 addendum 9: ANMF flag bits 2-7 are reserved
    // (MUST be 0) — a frame carrying them is not the frame
    // its header claims, whatever its geometry says.
    if (((data[15] ?? 0) & 0xfc) !== 0) {
        return undefined;
    }
    const width = readUint24LE(data, 6) + 1;
    const height = readUint24LE(data, 9) + 1;
    if (width > MAX_WEBP_DIMENSION || height > MAX_WEBP_DIMENSION) {
        return undefined;
    }
    let imageSize;
    let imageFourCC = '';
    let imageCount = 0;
    let alphCount = 0;
    let offset = 16;
    let examined = 0;
    while (offset + 8 <= data.length) {
        examined += 1;
        if (examined > MAX_WEBP_CHUNKS) {
            return undefined;
        }
        const size = (0, exports.readU32LE)(data, offset + 4);
        if (offset + 8 + size > data.length) {
            return undefined;
        }
        const fourCC = (0, exports.fourCCAt)(data, offset);
        const subData = data.subarray(offset + 8, offset + 8 + size);
        if (fourCC === 'ALPH') {
            alphCount += 1;
            // HB-1037 addendum 11: an empty ALPH carries no
            // alpha data — it certifies alpha the frame
            // does not have. Addendum 13: its header byte
            // and (for raw data) its plane length are
            // judged against this frame's canvas too.
            if (alphCount > 1 || imageCount > 0 || size === 0 || !alphHeaderValid(subData, width, height)) {
                return undefined;
            }
        }
        else if (fourCC === 'VP8L' || fourCC === 'VP8 ') {
            imageCount += 1;
            if (imageCount > 1) {
                return undefined;
            }
            imageFourCC = fourCC;
            imageSize = readWebpImageSize(fourCC, subData);
            if (imageSize === undefined) {
                return undefined;
            }
        }
        else {
            return undefined;
        }
        offset += 8 + size + (size % 2);
    }
    // HB-1037 addendum 11: frame alpha is judged like the
    // top level (addendum 6) — ALPH describes a lossy
    // frame's alpha only; beside a lossless frame (whose
    // alpha rides its own bitstream) it is incoherent.
    if (alphCount > 0 && imageFourCC !== 'VP8 ') {
        return undefined;
    }
    if (!walkLandedOnRiffEnd(offset, data.length) || imageSize === undefined || imageSize.width !== width || imageSize.height !== height) {
        return undefined;
    }
    return { x: readUint24LE(data, 0) * 2, y: readUint24LE(data, 3) * 2, width, height };
};
const analyzeWebp = (webpInput) => {
    // HB-1004 addendum 276: the analysis judges the
    // intrinsic copy — a lying view fabricated the canvas
    // this verdict certifies.
    const webp = intrinsicWebpCopy(webpInput);
    if (webp === undefined) {
        return undefined;
    }
    return analyzeWebpOnCopy(webp);
};
/** The container analysis over an already-intrinsic copy (one copy may serve several walks). */
const analyzeWebpOnCopy = (webp) => {
    if (!(0, exports.isWebPBuffer)(webp)) {
        return undefined;
    }
    const riffEnd = riffEndOf(webp);
    if (riffEnd === undefined) {
        return undefined;
    }
    try {
        let vp8x;
        let imageSize;
        let imageFourCC = '';
        let imageCount = 0;
        let animCount = 0;
        let exifCount = 0;
        let iccCount = 0;
        let xmpCount = 0;
        let alphCount = 0;
        let chunkIndex = 0;
        let seenAnmf = false;
        const frames = [];
        let offset = 12;
        let examined = 0;
        while (offset + 8 <= riffEnd) {
            examined += 1;
            if (examined > MAX_WEBP_CHUNKS) {
                return undefined;
            }
            const size = (0, exports.readU32LE)(webp, offset + 4);
            if (offset + 8 + size > riffEnd) {
                return undefined;
            }
            const fourCC = (0, exports.fourCCAt)(webp, offset);
            const data = webp.subarray(offset + 8, offset + 8 + size);
            // HB-1037 addendum 7: chunk position is part of
            // container coherence — the extended header is
            // only the extended header as the first chunk.
            if (fourCC === 'VP8X' && chunkIndex !== 0) {
                return undefined;
            }
            chunkIndex += 1;
            if (fourCC === 'VP8X') {
                if (vp8x !== undefined || data.length !== 10 || (data[1] ?? 0) !== 0 || (data[2] ?? 0) !== 0 || (data[3] ?? 0) !== 0) {
                    return undefined;
                }
                const flags = data[0] ?? 0;
                const width = readUint24LE(data, 4) + 1;
                const height = readUint24LE(data, 7) + 1;
                if ((flags & 0xc1) !== 0 || width > MAX_WEBP_DIMENSION || height > MAX_WEBP_DIMENSION) {
                    return undefined;
                }
                vp8x = { width, height, flags };
            }
            else if (fourCC === 'ANIM') {
                // HB-1037 addendum 7: ANIM carries the loop
                // count the frames need — an ANIM landing
                // after the first frame is not the animation
                // header it claims to be.
                if (seenAnmf) {
                    return undefined;
                }
                animCount += 1;
                if (data.length !== 6) {
                    return undefined;
                }
            }
            else if (fourCC === 'ANMF') {
                seenAnmf = true;
                const frame = readWebpFrame(data);
                if (frame === undefined) {
                    return undefined;
                }
                frames.push(frame);
            }
            else if (fourCC === 'EXIF') {
                exifCount += 1;
            }
            else if (fourCC === 'ICCP') {
                iccCount += 1;
            }
            else if (fourCC === 'XMP ') {
                xmpCount += 1;
            }
            else if (fourCC === 'ALPH') {
                // HB-1037 addendum 6: the top-level alpha chunk
                // is judged like the metadata chunks — at most
                // one, and only ahead of the image it describes
                // (the frame walk already refuses ALPH after
                // its image).
                // HB-1037 addendum 11: an empty ALPH carries
                // no alpha data, here as in a frame.
                // Addendum 13: the header byte and a raw
                // plane's length are judged against the
                // VP8X canvas; without a canvas (no VP8X
                // seen) no raw plane can be proven, and the
                // simple-format verdict below refuses the
                // chunk either way.
                alphCount += 1;
                if (alphCount > 1 ||
                    imageCount > 0 ||
                    size === 0 ||
                    !alphHeaderValid(data, vp8x?.width ?? 0, vp8x?.height ?? 0)) {
                    return undefined;
                }
            }
            else if (fourCC === 'VP8L' || fourCC === 'VP8 ') {
                imageCount += 1;
                if (imageCount > 1) {
                    return undefined;
                }
                imageFourCC = fourCC;
                imageSize = readWebpImageSize(fourCC, data);
                if (imageSize === undefined) {
                    return undefined;
                }
            }
            offset += 8 + size + (size % 2);
        }
        if (!walkLandedOnRiffEnd(offset, riffEnd)) {
            return undefined;
        }
        if (vp8x === undefined) {
            // HB-1037 addendum 5: metadata chunks belong to the
            // extended format — a simple-format file carrying
            // EXIF/ICC/XMP chunks named metadata its own
            // container cannot declare, and a doubled EXIF
            // there was invisible to the pack reader while
            // this analysis still certified the canvas.
            if (animCount > 0 ||
                frames.length > 0 ||
                imageCount !== 1 ||
                imageSize === undefined ||
                exifCount > 0 ||
                iccCount > 0 ||
                xmpCount > 0 ||
                alphCount > 0) {
                return undefined;
            }
            return { width: imageSize.width, height: imageSize.height, animated: false };
        }
        const animationFlag = (vp8x.flags & 0x02) !== 0;
        const exifFlag = (vp8x.flags & 0x08) !== 0;
        const xmpFlag = (vp8x.flags & 0x04) !== 0;
        const iccFlag = (vp8x.flags & 0x20) !== 0;
        // HB-1037 addendum 4: every VP8X metadata flag is judged
        // against its chunk — a doubled EXIF passed here while
        // the writer refused the same bytes and the reader saw
        // no pack at all, and ICC/XMP flags without their
        // chunks (or chunks without their flags) were never
        // judged. A doubled metadata chunk names no single
        // document either.
        if (exifFlag !== (exifCount > 0) ||
            exifCount > 1 ||
            iccFlag !== (iccCount > 0) ||
            iccCount > 1 ||
            xmpFlag !== (xmpCount > 0) ||
            xmpCount > 1) {
            return undefined;
        }
        // HB-1037 addendum 6: the alpha flag is judged against
        // its evidence like the metadata flags. A still lossy
        // image carries alpha only in an ALPH chunk, so flag
        // and chunk must agree; a lossless image carries alpha
        // in its own bitstream, so an ALPH chunk beside it is
        // incoherent and the flag answers to the header's
        // alpha_used bit. An animated container keeps alpha
        // inside its frames (judged per frame), so a top-level
        // ALPH there has no still image to describe; the flag
        // itself is not judged for animation, where frame
        // alpha may ride a lossless bitstream this analysis
        // does not parse for alpha.
        const alphaFlag = (vp8x.flags & 0x10) !== 0;
        if (animationFlag) {
            if (alphCount > 0) {
                return undefined;
            }
        }
        else if (imageFourCC === 'VP8 ') {
            if (alphaFlag !== (alphCount === 1)) {
                return undefined;
            }
        }
        else if (imageFourCC === 'VP8L') {
            if (alphCount > 0 || imageSize === undefined || alphaFlag !== imageSize.alphaUsed) {
                return undefined;
            }
        }
        if (animationFlag) {
            if (animCount !== 1 || frames.length === 0 || imageCount > 0) {
                return undefined;
            }
            for (const frame of frames) {
                if (frame.x + frame.width > vp8x.width || frame.y + frame.height > vp8x.height) {
                    return undefined;
                }
            }
            return { width: vp8x.width, height: vp8x.height, animated: true };
        }
        if (animCount > 0 || frames.length > 0 || imageCount !== 1 || imageSize === undefined) {
            return undefined;
        }
        if (imageSize.width !== vp8x.width || imageSize.height !== vp8x.height) {
            return undefined;
        }
        return { width: vp8x.width, height: vp8x.height, animated: false };
    }
    catch {
        return undefined;
    }
};
/**
 * Canvas size of a WebP: from the VP8X header when the file is
 * extended, otherwise from the image chunk itself ('VP8 ' lossy or
 * 'VP8L' lossless). Undefined when no size can be determined.
 */
const webpCanvasSize = (webp) => {
    // HB-1037 addendum 3: one coherent container analysis
    // backs both canvas and animation verdicts. Header claims
    // are not facts when their image/frame evidence is absent,
    // contradictory, reserved, oversize, or outside the canvas.
    const analysis = analyzeWebp(webp);
    return analysis === undefined ? undefined : { width: analysis.width, height: analysis.height };
};
exports.webpCanvasSize = webpCanvasSize;
/**
 * Whether a WebP is animated, detected from the file itself: the
 * VP8X animation flag (0x02) or the presence of an ANIM chunk — the
 * same recorded detection the photo-reactions surface uses. Non-WebP
 * input is simply not animated (false, never a throw).
 */
const webpIsAnimated = (webp) => analyzeWebp(webp)?.animated ?? false;
exports.webpIsAnimated = webpIsAnimated;
/** Entries/nodes one document walk examines — output past the cap is refused long before this, so only skip-heavy documents (undefined-valued keys) can spend it. */
const MAX_EXIF_SERIALIZE_EXAMINED = 65_536;
/** Nesting one document walk descends — recorded documents are flat; this only bounds hostile depth. */
const MAX_EXIF_SERIALIZE_DEPTH = 256;
const chargeExifOutput = (state, length) => {
    if (length > state.remaining) {
        state.exceeds = true;
        return false;
    }
    state.remaining -= length;
    return true;
};
const serializeExifValue = (state, value, key, depth, applyToJson) => {
    if (state.exceeds || state.failed) {
        return undefined;
    }
    state.examined += 1;
    if (state.examined > MAX_EXIF_SERIALIZE_EXAMINED || depth > MAX_EXIF_SERIALIZE_DEPTH) {
        state.failed = true;
        return undefined;
    }
    // fix2402 (HB-957 addendum 26): a document record — or
    // a nested record/array inside it — carrying a
    // definitive refusal field states its own failure; no
    // EXIF chunk is minted from it and the refusal field
    // never serialises into one. The invalid-request
    // verdict below speaks, as for an unserialisable
    // document; empty refusal fields serialise as before.
    if (typeof value === 'object' && value !== null && hasDefinitiveRefusal(value)) {
        state.failed = true;
        return undefined;
    }
    if (applyToJson &&
        ((typeof value === 'object' && value !== null) || typeof value === 'bigint' || typeof value === 'function')) {
        const toJson = value.toJSON;
        if (typeof toJson === 'function') {
            return serializeExifValue(state, toJson.call(value, key), key, depth, false);
        }
    }
    if (value === null) {
        return chargeExifOutput(state, 4) ? 'null' : undefined;
    }
    if (typeof value === 'boolean') {
        const literal = value ? 'true' : 'false';
        return chargeExifOutput(state, literal.length) ? literal : undefined;
    }
    if (typeof value === 'number') {
        const literal = Number.isFinite(value) ? String(value) : 'null';
        return chargeExifOutput(state, literal.length) ? literal : undefined;
    }
    if (typeof value === 'string') {
        // The leaf is judged before escaping copies it:
        // a string past the remaining budget is refused
        // whole, never materialised into the output.
        if (value.length > state.remaining) {
            state.exceeds = true;
            return undefined;
        }
        const escaped = JSON.stringify(value);
        return chargeExifOutput(state, escaped.length) ? escaped : undefined;
    }
    if (typeof value === 'bigint') {
        state.failed = true;
        return undefined;
    }
    if (typeof value !== 'object') {
        // undefined, function, symbol: skipped by the
        // object walk, nulled by the array walk.
        return undefined;
    }
    if (value instanceof Number || value instanceof String || value instanceof Boolean) {
        return serializeExifValue(state, value.valueOf(), key, depth, false);
    }
    if (state.path.has(value)) {
        state.failed = true;
        return undefined;
    }
    state.path.add(value);
    try {
        if (isArrayValue(value)) {
            const length = value.length;
            // Each element serialises to at least one
            // character plus its separator, so an array
            // past the budget is refused before the walk.
            if (!Number.isSafeInteger(length) || length < 0 || (length > 0 && 2 * length + 1 > state.remaining)) {
                if (Number.isSafeInteger(length) && length > 0) {
                    state.exceeds = true;
                }
                else {
                    state.failed = true;
                }
                return undefined;
            }
            if (!chargeExifOutput(state, 2)) {
                return undefined;
            }
            const parts = [];
            for (let index = 0; index < length; index += 1) {
                if (index > 0 && !chargeExifOutput(state, 1)) {
                    return undefined;
                }
                const element = serializeExifValue(state, value[index], String(index), depth + 1, true);
                if (state.exceeds || state.failed) {
                    return undefined;
                }
                parts.push(element ?? 'null');
                if (element === undefined && !chargeExifOutput(state, 4)) {
                    return undefined;
                }
            }
            return `[${parts.join(',')}]`;
        }
        const keys = Object.keys(value);
        if (keys.length > MAX_EXIF_SERIALIZE_EXAMINED) {
            state.failed = true;
            return undefined;
        }
        if (!chargeExifOutput(state, 2)) {
            return undefined;
        }
        const parts = [];
        for (const entryKey of keys) {
            state.examined += 1;
            if (state.examined > MAX_EXIF_SERIALIZE_EXAMINED) {
                state.failed = true;
                return undefined;
            }
            const entryValue = value[entryKey];
            const serialized = serializeExifValue(state, entryValue, entryKey, depth + 1, true);
            if (state.exceeds || state.failed) {
                return undefined;
            }
            if (serialized === undefined) {
                continue;
            }
            // The key is judged before escaping copies it,
            // like a string leaf.
            if (entryKey.length > state.remaining) {
                state.exceeds = true;
                return undefined;
            }
            const escapedKey = JSON.stringify(entryKey);
            if (!chargeExifOutput(state, escapedKey.length + 1 + (parts.length > 0 ? 1 : 0))) {
                return undefined;
            }
            parts.push(`${escapedKey}:${serialized}`);
        }
        return `{${parts.join(',')}}`;
    }
    finally {
        state.path.delete(value);
    }
};
const buildExifChunkData = (document) => {
    // HB-1004 addendum 171: serialisation is guarded — a
    // document carrying a BigInt, a cycle, or a throwing
    // toJSON escaped as the raw TypeError instead of this
    // writer's structured verdict.
    // HB-982 addendum 132: the writer takes the reader's
    // document cap (addendum 74) — it used to print
    // documents its own reader then refused, so a host
    // building through this surface shipped stickers
    // whose pack id silently vanished at the receiver.
    // fix2153 (HB-982 addendum 257): the cap is charged
    // during serialisation, before any leaf is copied.
    const state = {
        remaining: MAX_STICKER_EXIF_DOCUMENT_BYTES,
        examined: 0,
        exceeds: false,
        failed: false,
        path: new Set()
    };
    let json;
    try {
        json = serializeExifValue(state, document, '', 0, true);
    }
    catch {
        return invalid('sticker EXIF document could not be serialised');
    }
    if (state.exceeds) {
        return invalid('sticker EXIF document exceeds the document byte cap');
    }
    if (state.failed || typeof json !== 'string') {
        return invalid('sticker EXIF document could not be serialised');
    }
    const payload = new TextEncoder().encode(json);
    if (payload.length > MAX_STICKER_EXIF_DOCUMENT_BYTES) {
        return invalid('sticker EXIF document exceeds the document byte cap');
    }
    const exif = new Uint8Array(26 + payload.length);
    exif[0] = 0x49; // 'I'
    exif[1] = 0x49; // 'I'
    exif[2] = 0x2a;
    exif[3] = 0; // u16LE 0x2a
    (0, exports.writeU32LE)(exif, 4, 8); // IFD0 offset
    exif[8] = 1;
    exif[9] = 0; // one IFD entry
    exif[10] = 0x41;
    exif[11] = 0x57; // tag 0x5741 ('AW')
    exif[12] = 7;
    exif[13] = 0; // type: undefined (byte blob)
    (0, exports.writeU32LE)(exif, 14, payload.length);
    (0, exports.writeU32LE)(exif, 18, 26); // value offset (right after the IFD)
    (0, exports.writeU32LE)(exif, 22, 0); // no next IFD
    exif.set(payload, 26);
    return exif;
};
exports.buildExifChunkData = buildExifChunkData;
// HB-1018 addendum 25: C0/DEL controls are not whitespace, so a
// trim check alone let them ride into EXIF fields verbatim. An
// identifier field (packId) additionally carries no whitespace;
// display fields (pack name/publisher) keep their spaces.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/** Emoji entries per sticker (HB-982 addendum 11): the encoder's sticker-emoji bound, checked before any copy of the caller's array. */
const MAX_STICKER_EXIF_EMOJIS = 64;
// HB-982 addendum 74: EXIF text fields carry a length cap on
// both surfaces — a 100.000-char pack name used to mint a
// 100.050-byte payload at the writer and surface verbatim at
// the reader. Pack metadata is short display text; 1024 code
// units is generous headroom over any real pack name.
const MAX_STICKER_EXIF_FIELD_LENGTH = 1024;
// HB-982 addendum 74: one emoji entry is a grapheme cluster,
// never a paragraph — entries past this length are refused
// (writer) or dropped (reader) before the control scan, so a
// peer document of 50 KB "emojis" cannot spend the scan.
const MAX_STICKER_EXIF_EMOJI_LENGTH = 256;
// HB-982 addendum 74: reader-side cap on the EXIF JSON
// document bytes, judged before decode/parse.
const MAX_STICKER_EXIF_DOCUMENT_BYTES = 64 * 1024;
const reqNonEmptyString = (value, field, identifier = false) => {
    // HB-982 addendum 74: the length cap is judged before the
    // trim/control scans, so an oversize field is refused
    // without scanning it.
    if (typeof value === 'string' && value.length > MAX_STICKER_EXIF_FIELD_LENGTH) {
        return invalid(`sticker EXIF ${field} must be at most ${MAX_STICKER_EXIF_FIELD_LENGTH} characters`);
    }
    // HB-1018 addendum 15: whitespace-only is empty — a blank
    // pack field written into EXIF names no pack.
    if (typeof value !== 'string' ||
        value.trim().length === 0 ||
        CONTROL.test(value) ||
        (identifier && CONTROL_OR_SPACE.test(value))) {
        return invalid(`sticker EXIF ${field} must be a non-empty string`);
    }
    return value;
};
/**
 * Builds the EXIF chunk data for a sticker metadata document
 * (D-1100-A). Only the recorded keys are written, in recorded order;
 * at least one field must be present. A supplied soundSha256 must be
 * 64 hex characters and is normalised to lowercase.
 */
const buildStickerExifPayload = (input) => {
    if (!isRecord(input)) {
        return invalid('sticker EXIF metadata must be an object');
    }
    // fix2343 (HB-957 addendum 21): a metadata record
    // carrying a definitive refusal field states its own
    // failure — no EXIF payload is minted from it, the
    // invalid-request verdict an error-only record earns.
    if (hasDefinitiveRefusal(input)) {
        return invalid('sticker EXIF metadata carried a definitive refusal');
    }
    // HB-1004 addendum 31: snapshot every field exactly once,
    // the emojis elements included, before validating — a
    // getter element answering a string at validation and a
    // number at the spread published {"emojis":[42]}.
    // HB-1004 addendum 166: the snapshot reads are guarded —
    // a throwing packName getter escaped raw from this
    // writer instead of its structured verdict.
    const record = input;
    let packId;
    let packName;
    let packPublisher;
    let emojisInput;
    let soundSha256Input;
    try {
        packId = record['packId'];
        packName = record['packName'];
        packPublisher = record['packPublisher'];
        emojisInput = record['emojis'];
        soundSha256Input = record['soundSha256'];
    }
    catch {
        return invalid('sticker EXIF metadata could not be read');
    }
    const document = {};
    if (packId !== undefined) {
        document['sticker-pack-id'] = reqNonEmptyString(packId, 'packId', true);
    }
    if (packName !== undefined) {
        document['sticker-pack-name'] = reqNonEmptyString(packName, 'packName');
    }
    if (packPublisher !== undefined) {
        document['sticker-pack-publisher'] = reqNonEmptyString(packPublisher, 'packPublisher');
    }
    if (emojisInput !== undefined) {
        if (!isArrayValue(emojisInput)) {
            return invalid('sticker EXIF emojis must be an array of strings');
        }
        // fix2343 (HB-957 addendum 21): the emojis array
        // takes the same judgement — a list declared
        // failed writes no emoji facet into the document.
        if (hasDefinitiveRefusal(emojisInput)) {
            return invalid('sticker EXIF emojis carried a definitive refusal');
        }
        // HB-1004 addendum 166: the length pin and the walk are
        // guarded — a throwing length/element getter or a
        // lying iterator escaped raw instead of this verdict.
        let emojisLength;
        try {
            emojisLength = emojisInput.length;
        }
        catch {
            return invalid('sticker EXIF emojis could not be read');
        }
        // HB-676 addendum 124: the pinned length is judged
        // before the walk — a non-number length ('bogus')
        // slipped past the cap comparison and the walk
        // then wrote a document from a list whose tail
        // was never judged.
        if (!Number.isSafeInteger(emojisLength) || emojisLength < 0) {
            return invalid('sticker EXIF emojis could not be read');
        }
        if (emojisLength > MAX_STICKER_EXIF_EMOJIS * 64) {
            return invalid('sticker EXIF emojis must be an array of strings');
        }
        // HB-982 addendum 63: validation and dedupe run during
        // the walk and the cap counts unique emojis — capping
        // the raw length first refused 65 copies of one emoji
        // although the document carries one. A separate
        // examined budget keeps a lying iterator bounded
        // (HB-982 addendum 11: the list is never spread whole).
        // HB-1018 addendum 25: a control-bearing entry names
        // no emoji.
        const emojis = [];
        const seenEmojis = new Set();
        let examinedEmojis = 0;
        try {
            for (const emoji of emojisInput) {
                examinedEmojis++;
                if (examinedEmojis > MAX_STICKER_EXIF_EMOJIS * 64) {
                    return invalid('sticker EXIF emojis must be an array of strings');
                }
                // HB-982 addendum 74: an entry past the emoji length
                // cap is refused before the control scan.
                if (typeof emoji !== 'string' || emoji.length > MAX_STICKER_EXIF_EMOJI_LENGTH || emoji.trim().length === 0 || CONTROL.test(emoji)) {
                    return invalid('sticker EXIF emojis must be an array of strings');
                }
                // HB-795 add. 13: one emoji listed twice was written
                // twice into the EXIF document. Emojis are a set —
                // first copy wins.
                if (seenEmojis.has(emoji)) {
                    continue;
                }
                if (emojis.length >= MAX_STICKER_EXIF_EMOJIS) {
                    return invalid('sticker EXIF emojis must be an array of strings');
                }
                seenEmojis.add(emoji);
                emojis.push(emoji);
            }
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            return invalid('sticker EXIF emojis could not be read');
        }
        // HB-676 addendum 124: the walk must account for
        // the pinned length — an iterator yielding fewer
        // entries than the length promised left the rest
        // unjudged (they could be non-strings or
        // control-bearing) while the document was still
        // written.
        if (examinedEmojis !== emojisLength) {
            return invalid('sticker EXIF emojis could not be read');
        }
        // HB-795 addendum 40: an explicitly supplied list
        // that dedupes to nothing names no emoji — it is
        // refused rather than written as an empty set.
        if (emojis.length === 0) {
            return invalid('sticker EXIF emojis must be an array of strings');
        }
        document['emojis'] = emojis;
    }
    if (soundSha256Input !== undefined) {
        const soundSha256 = soundSha256Input;
        if (typeof soundSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(soundSha256)) {
            return invalid('sticker EXIF soundSha256 must be a hex SHA-256 digest');
        }
        document['sound-sha256'] = soundSha256.toLowerCase();
    }
    if (Object.keys(document).length === 0) {
        return invalid('sticker EXIF metadata must carry at least one recorded field');
    }
    return (0, exports.buildExifChunkData)(document);
};
exports.buildStickerExifPayload = buildStickerExifPayload;
// ---- EXIF write ----------------------------------------------------------------------
/**
 * Writes EXIF chunk data into a WebP. Any existing EXIF chunk is
 * replaced, the VP8X EXIF flag (0x08) is set — a VP8X header is
 * synthesised for plain VP8/VP8L files — and the RIFF size is
 * rebuilt. The write is idempotent: writing the same EXIF twice
 * yields the same bytes. Throws a structured 'service/invalid-request'
 * KernelError for a non-WebP input, a malformed chunk layout, or a
 * WebP whose canvas size cannot be determined when a VP8X header is
 * needed.
 */
const writeWebpExif = (webp, exif) => {
    if (!isBytes(webp) || !(0, exports.isWebPBuffer)(webp)) {
        return invalid('sticker EXIF can only be written into a WebP image');
    }
    // HB-1004 addendum 171: judge and copy the intrinsic
    // bytes — a shadowed length claim sized the output
    // below too small for the real bytes and the chunk
    // copy threw a raw RangeError. An unmeasurable view
    // reports -1 and is refused here.
    // fix2344 (HB-957 addendum 22): EXIF bytes carrying a
    // definitive refusal field state their own failure —
    // the intrinsic copy below would shed the field and
    // stamp the chunk as sound metadata.
    if (!isBytes(exif) || (0, safe_render_js_1.intrinsicByteLength)(exif) <= 0 || hasDefinitiveRefusal(exif)) {
        return invalid('the EXIF chunk data must be a non-empty Uint8Array');
    }
    // HB-982 addendum 132: the chunk takes the document
    // cap plus its 26-byte TIFF wrapper — an EXIF past
    // it is one this tree's reader refuses unread, so
    // writing it would mint a sticker whose metadata
    // vanishes at the receiver.
    // HB-982 addendum 222 (fix1976): the cap is judged
    // from the intrinsic length before copying — an
    // over-cap EXIF used to be copied whole only to be
    // refused over its copy.
    if ((0, safe_render_js_1.intrinsicByteLength)(exif) > MAX_STICKER_EXIF_DOCUMENT_BYTES + 26) {
        return invalid('the EXIF chunk data exceeds the document byte cap');
    }
    const exifBytes = (0, safe_render_js_1.copyIntrinsicBytes)(exif);
    if (exifBytes.length === 0) {
        return invalid('the EXIF chunk data must be a non-empty Uint8Array');
    }
    const chunks = (0, exports.readWebpChunks)(webp);
    // HB-1037: a container carrying two VP8X headers or two
    // EXIF chunks is malformed — the write used to keep the
    // first VP8X (stamping its canvas claim unchecked) and
    // silently drop the second EXIF.
    if (chunks.filter((chunk) => chunk.fourCC === 'VP8X').length > 1) {
        return invalid('malformed WebP: duplicate VP8X chunk');
    }
    if (chunks.filter((chunk) => chunk.fourCC === 'EXIF').length > 1) {
        return invalid('malformed WebP: duplicate EXIF chunk');
    }
    const kept = chunks.filter((chunk) => chunk.fourCC !== 'EXIF');
    const vp8x = kept.find((chunk) => chunk.fourCC === 'VP8X');
    if (vp8x) {
        if (vp8x.data.length < 10) {
            return invalid('malformed WebP: VP8X chunk too short');
        }
        if ((0, exports.webpCanvasSize)(webp) === undefined) {
            return invalid('malformed WebP: VP8X canvas does not match the image chunk');
        }
        // The chunk data is a slice copy, so setting the EXIF flag here
        // never mutates the caller's buffer.
        vp8x.data[0] = (vp8x.data[0] ?? 0) | 0x08;
    }
    else {
        const size = (0, exports.webpCanvasSize)(webp);
        if (!size || size.width < 1 || size.height < 1) {
            return invalid('cannot determine the WebP canvas size needed to add an EXIF chunk');
        }
        const data = new Uint8Array(10);
        data[0] = 0x08; // EXIF flag
        // HB-1037 addendum 6: a synthesised header must carry
        // the lossless image's own alpha claim — writing the
        // EXIF flag alone produced a container whose alpha
        // flag contradicted the VP8L bitstream it wrapped.
        const lossless = kept.find((chunk) => chunk.fourCC === 'VP8L');
        if (lossless !== undefined && (readWebpImageSize('VP8L', lossless.data)?.alphaUsed ?? false)) {
            data[0] = (data[0] ?? 0) | 0x10;
        }
        (0, exports.writeUIntLE)(data, 4, size.width - 1, 3);
        (0, exports.writeUIntLE)(data, 7, size.height - 1, 3);
        kept.unshift({ fourCC: 'VP8X', data });
    }
    kept.push({ fourCC: 'EXIF', data: exifBytes });
    let bodyLength = 0;
    for (const chunk of kept) {
        bodyLength += 8 + chunk.data.length + (chunk.data.length % 2);
    }
    const out = new Uint8Array(12 + bodyLength);
    out.set([0x52, 0x49, 0x46, 0x46], 0); // 'RIFF'
    (0, exports.writeU32LE)(out, 4, 4 + bodyLength);
    out.set([0x57, 0x45, 0x42, 0x50], 8); // 'WEBP'
    let cursor = 12;
    for (const chunk of kept) {
        for (let i = 0; i < 4; i++) {
            out[cursor + i] = chunk.fourCC.charCodeAt(i);
        }
        (0, exports.writeU32LE)(out, cursor + 4, chunk.data.length);
        out.set(chunk.data, cursor + 8);
        cursor += 8 + chunk.data.length + (chunk.data.length % 2);
    }
    return out;
};
exports.writeWebpExif = writeWebpExif;
/** Writes a sticker metadata document (D-1100-A) into a WebP as its EXIF chunk. */
const writeStickerExifToWebP = (webp, data) => (0, exports.writeWebpExif)(webp, (0, exports.buildStickerExifPayload)(data));
exports.writeStickerExifToWebP = writeStickerExifToWebP;
// ---- EXIF read (receive side) ---------------------------------------------------------
/**
 * The EXIF chunk payload as a view into the caller's buffer,
 * for internal readers that only inspect it. The document
 * cap (HB-982 addendum 74) is judged on the TIFF entry
 * before any decode, so an oversize peer chunk is refused
 * without first materialising a copy of it.
 */
const readWebpExifView = (webp) => {
    if (!isBytes(webp)) {
        return undefined;
    }
    // fix2289 (HB-957 addendum 20): the definitive judgement
    // stands at this shared EXIF read gate itself, before
    // any walk — bytes declared failed surface no pack
    // metadata and no sound-sha256, the undefined verdict
    // error-only bytes already earn. (The intrinsic-copy
    // gate of fix2235 already reached this verdict
    // downstream; the read gate now states it directly.)
    if (hasDefinitiveRefusal(webp)) {
        return undefined;
    }
    // HB-1037 addendum 8: the EXIF read stands on the same
    // container coherence the canvas/inspect readers
    // require — walking chunks alone surfaced metadata
    // (pack id, sound hash) from containers this tree
    // itself rejects (a simple-format file carrying
    // EXIF, VP8X flags disagreeing with the chunks,
    // duplicated metadata), so a sticker the inspector
    // refused still yielded trusted metadata here.
    // HB-982 addendum 74: both walks judge ONE intrinsic
    // copy — copying a ~100 MB peer file once per walk
    // spent the refusal budget materialising the very
    // document the cap exists to refuse unread. The
    // refusal itself needs no copy at all: a header-only
    // pre-scan over an intrinsic view (no data copied)
    // refuses an EXIF chunk past the document cap before
    // the copy and the coherence walk run — the same
    // verdict parseExifDocument would reach, reached
    // without materialising the peer document.
    const view = (0, safe_render_js_1.intrinsicBytesView)(webp);
    if (view === undefined) {
        return undefined;
    }
    try {
        let offset = 12;
        while (offset + 8 <= view.length) {
            const fourCC = String.fromCharCode(view[offset], view[offset + 1], view[offset + 2], view[offset + 3]);
            const size = view[offset + 4] | (view[offset + 5] << 8) | (view[offset + 6] << 16) | (view[offset + 7] << 24);
            if (fourCC === 'EXIF' && (size < 0 || size > MAX_STICKER_EXIF_DOCUMENT_BYTES + 26)) {
                return undefined;
            }
            if (size < 0) {
                break;
            }
            offset += 8 + size + (size % 2);
        }
    }
    catch {
        return undefined;
    }
    const copy = intrinsicWebpCopy(webp);
    if (copy === undefined || analyzeWebpOnCopy(copy) === undefined) {
        return undefined;
    }
    const chunks = tryReadWebpChunksOnCopy(copy);
    if (chunks === undefined) {
        return undefined;
    }
    // HB-1037: two EXIF chunks name no single metadata
    // document — the first used to shadow the second
    // whatever either carried.
    const exifs = chunks.filter((chunk) => chunk.fourCC === 'EXIF');
    if (exifs.length !== 1) {
        return undefined;
    }
    return exifs[0].data;
};
/** The raw EXIF chunk payload of a WebP, or undefined when absent or malformed. Never throws. */
const readWebpExifData = (webp) => {
    const view = readWebpExifView(webp);
    if (view === undefined) {
        return undefined;
    }
    // HB-1004 addendum 176: the chunk data is a view into
    // the caller's buffer — hand back a copy, so mutating
    // the returned bytes cannot rewrite the source WebP
    // (and later source mutation cannot rewrite the read).
    try {
        return (0, safe_render_js_1.copyIntrinsicBytes)(view);
    }
    catch {
        return undefined;
    }
};
exports.readWebpExifData = readWebpExifData;
/**
 * Parses the TIFF wrapper of an EXIF payload and returns its JSON
 * document. Fully guarded: every offset and length is bounds-checked
 * and any deviation from the recorded layout reads as undefined.
 */
const parseExifDocument = (exif) => {
    // HB-1004 addendum 152: the TIFF reads go through the view;
    // an unreadable payload is malformed, never a raw throw out
    // of the receive-side reader.
    try {
        return parseExifDocumentInner(exif);
    }
    catch {
        return undefined;
    }
};
/**
 * HB-609 addendum 154 (fix1796): whether a parsed document
 * carries at least one recorded key in the usable shape the
 * reader below surfaces. A record with no usable recorded
 * key (`{"x":1}`, or recorded keys in unusable shapes) must
 * not shadow a later 0x5741 entry that does carry metadata.
 */
const hasUsableRecordedExifKey = (document) => {
    const textUsable = (value, control) => typeof value === 'string' && value.length <= MAX_STICKER_EXIF_FIELD_LENGTH && value.trim().length > 0 && !control.test(value);
    if (textUsable(document['sticker-pack-id'], CONTROL_OR_SPACE) ||
        textUsable(document['sticker-pack-name'], CONTROL) ||
        textUsable(document['sticker-pack-publisher'], CONTROL)) {
        return true;
    }
    const soundSha256 = document['sound-sha256'];
    if (typeof soundSha256 === 'string' && /^[0-9a-f]{64}$/i.test(soundSha256)) {
        return true;
    }
    const emojis = document['emojis'];
    if (Array.isArray(emojis)) {
        let examined = 0;
        for (const emoji of emojis) {
            examined += 1;
            if (examined > MAX_STICKER_EXIF_EMOJIS * 64) {
                break;
            }
            if (typeof emoji === 'string' &&
                emoji.length <= MAX_STICKER_EXIF_EMOJI_LENGTH &&
                emoji.trim().length > 0 &&
                !CONTROL.test(emoji)) {
                return true;
            }
        }
    }
    return false;
};
const parseExifDocumentInner = (exif) => {
    // 'II', u16LE 0x2a, u32LE IFD offset — the recorded little-endian shape.
    if (exif.length < 8 || exif[0] !== 0x49 || exif[1] !== 0x49 || exif[2] !== 0x2a || exif[3] !== 0) {
        return undefined;
    }
    const ifdOffset = (0, exports.readU32LE)(exif, 4);
    if (ifdOffset + 2 > exif.length) {
        return undefined;
    }
    const count = (exif[ifdOffset] ?? 0) | ((exif[ifdOffset + 1] ?? 0) << 8);
    for (let i = 0; i < count; i++) {
        const entry = ifdOffset + 2 + i * 12;
        if (entry + 12 > exif.length) {
            return undefined;
        }
        const tag = (exif[entry] ?? 0) | ((exif[entry + 1] ?? 0) << 8);
        const type = (exif[entry + 2] ?? 0) | ((exif[entry + 3] ?? 0) << 8);
        if (tag !== 0x5741 || type !== 7) {
            continue;
        }
        const length = (0, exports.readU32LE)(exif, entry + 4);
        // HB-982 addendum 74: the document itself is capped
        // before decode/parse — the budgeted field walks below
        // cannot bound a parse that already materialised a
        // ~100 MB peer document. The recorded fields under
        // their caps serialise far below this bound.
        if (length > MAX_STICKER_EXIF_DOCUMENT_BYTES) {
            // HB-609 addendum 65: one unusable 0x5741 entry
            // does not condemn the document — a later entry
            // may still carry the recorded JSON.
            continue;
        }
        let value;
        if (length <= 4) {
            // Values of up to 4 bytes are stored inline in the entry.
            value = exif.subarray(entry + 8, entry + 8 + length);
        }
        else {
            const valueOffset = (0, exports.readU32LE)(exif, entry + 8);
            if (valueOffset + length > exif.length) {
                continue;
            }
            value = exif.subarray(valueOffset, valueOffset + length);
        }
        let parsed;
        try {
            parsed = JSON.parse(new TextDecoder().decode(value));
        }
        catch {
            continue;
        }
        if (isRecord(parsed) && hasUsableRecordedExifKey(parsed)) {
            return parsed;
        }
    }
    return undefined;
};
/**
 * Reads the recorded sticker metadata document (D-1100-A) out of a
 * WebP's EXIF. Receive-side: never throws; a sticker without EXIF,
 * with a malformed EXIF, or with none of the recorded keys reads as
 * undefined. Individual fields are shape-guarded — a field of the
 * wrong type is dropped, not trusted.
 */
const readStickerExifFromWebP = (webp) => {
    // The view is enough here: the parse only reads, and
    // every surfaced field is a fresh string from the
    // decoded document. Copying the whole chunk first
    // (the public reader's contract) spent the HB-982
    // addendum 74 budget materialising the very peer
    // document the cap exists to refuse unread.
    const exif = readWebpExifView(webp);
    if (exif === undefined) {
        return undefined;
    }
    const document = parseExifDocument(exif);
    if (document === undefined) {
        return undefined;
    }
    const data = {};
    const packId = document['sticker-pack-id'];
    // HB-1018 addendum 35: the reader mirrors the writer — a
    // pack id carrying whitespace/control/invisible characters
    // names no pack and is dropped, not surfaced verbatim.
    // HB-982 addendum 74: the writer's field length cap binds
    // here too, judged before the scans — an oversize peer
    // field is dropped, not surfaced verbatim.
    if (typeof packId === 'string' && packId.length <= MAX_STICKER_EXIF_FIELD_LENGTH && packId.trim().length > 0 && !CONTROL_OR_SPACE.test(packId)) {
        data.packId = packId;
    }
    const packName = document['sticker-pack-name'];
    if (typeof packName === 'string' && packName.length <= MAX_STICKER_EXIF_FIELD_LENGTH && packName.trim().length > 0 && !CONTROL.test(packName)) {
        data.packName = packName;
    }
    const packPublisher = document['sticker-pack-publisher'];
    if (typeof packPublisher === 'string' && packPublisher.length <= MAX_STICKER_EXIF_FIELD_LENGTH && packPublisher.trim().length > 0 && !CONTROL.test(packPublisher)) {
        data.packPublisher = packPublisher;
    }
    const emojis = document['emojis'];
    if (Array.isArray(emojis)) {
        // HB-1018 addendum 15: blank entries name no emoji and
        // are dropped on the receive side, like a blank field.
        // HB-1018 addendum 35: control-bearing entries are
        // dropped like blank ones, and the kept list takes the
        // writer's 64-entry cap.
        // HB-795 add. 13: a peer document listing one emoji
        // twice surfaced it twice. Dedupe first-wins before
        // the cap so duplicates cannot spend it.
        // HB-982 addendum 74: the walk is budgeted and stops at
        // 64 unique kept entries — filter+Set over the whole
        // peer array scanned 2000 entries of 50 KB each (tens of
        // seconds) for a 64-entry verdict. An entry past the
        // emoji length cap is dropped before the control scan.
        const kept = [];
        const seenEmojis = new Set();
        let examinedEmojis = 0;
        for (const emoji of emojis) {
            if (kept.length >= MAX_STICKER_EXIF_EMOJIS) {
                break;
            }
            examinedEmojis++;
            if (examinedEmojis > MAX_STICKER_EXIF_EMOJIS * 64) {
                break;
            }
            if (typeof emoji !== 'string' || emoji.length > MAX_STICKER_EXIF_EMOJI_LENGTH || emoji.trim().length === 0 || CONTROL.test(emoji)) {
                continue;
            }
            if (seenEmojis.has(emoji)) {
                continue;
            }
            seenEmojis.add(emoji);
            kept.push(emoji);
        }
        if (kept.length > 0) {
            data.emojis = kept;
        }
    }
    const soundSha256 = document['sound-sha256'];
    if (typeof soundSha256 === 'string' && /^[0-9a-f]{64}$/i.test(soundSha256)) {
        data.soundSha256 = soundSha256.toLowerCase();
    }
    return Object.keys(data).length > 0 ? data : undefined;
};
exports.readStickerExifFromWebP = readStickerExifFromWebP;
/**
 * The "sound-sha256" a received sticker carries in its EXIF — the
 * hash the receiving side pairs with the sound of a sound sticker.
 * Undefined when the sticker carries none. Never throws.
 */
const readSoundSha256FromWebP = (webp) => (0, exports.readStickerExifFromWebP)(webp)?.soundSha256;
exports.readSoundSha256FromWebP = readSoundSha256FromWebP;
//# sourceMappingURL=sticker-exif.js.map