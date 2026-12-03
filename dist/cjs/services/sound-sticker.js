"use strict";
// Sound sticker production pipeline: the stickerAudio content shape
// (spec/content-catalog.md, "Stiker bersuara") needs more than the
// proto encoder — the sticker WebP must carry the SHA-256 of its audio
// in its EXIF under the key "sound-sha256", because that hash is the
// link the receiving client uses to pair sticker and sound. The hash
// is NOT a proto field; it lives only in the WebP EXIF chunk and in
// the caller-side StickerAudioInput.soundSha256 record.
//
// This module ports that production behaviour in v3 idiom: pure
// byte-level helpers for the hash and the EXIF stamp (offline, no I/O),
// plus a convenience sender over injected ports — a sender port (the
// BuilderSender contract, as in relay-extras) and an upload port the
// host wires to its media upload (MediaService.uploadMedia answers
// exactly the descriptor shape the port returns). All validation
// failures are structured KernelErrors: data validation uses the
// established 'service/invalid-request' code (the same code
// MediaService.uploadMedia raises for bad upload input), missing
// ports use their own service/* codes, mirroring relay-extras.
Object.defineProperty(exports, "__esModule", { value: true });
exports.sendSoundSticker = exports.buildSoundSticker = exports.stampSoundSha256IntoWebP = exports.computeSoundSha256 = exports.SOUND_STICKER_MAX_AUDIO_BYTES = exports.SOUND_STICKER_MAX_STICKER_BYTES = void 0;
const node_crypto_1 = require("node:crypto");
const identity_js_1 = require("../identity/identity.js");
const errors_js_1 = require("../kernel/errors.js");
const message_proto_js_1 = require("./message-proto.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`service/${code}`, message, context);
};
const invalid = (message, context) => fail('invalid-request', message, context);
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Local bounds on the raw media the convenience accepts, matching the recorded sound-sticker limits. */
exports.SOUND_STICKER_MAX_STICKER_BYTES = 5 * 1024 * 1024;
exports.SOUND_STICKER_MAX_AUDIO_BYTES = 16 * 1024 * 1024;
// ---- SHA-256 -------------------------------------------------------------------
/** Hex SHA-256 of the audio bytes — the value stamped into the sticker EXIF and recorded as soundSha256. */
const computeSoundSha256 = (audioBytes) => {
    if (!(audioBytes instanceof Uint8Array)) {
        return invalid('computeSoundSha256 requires the audio bytes as a Uint8Array');
    }
    return (0, node_crypto_1.createHash)('sha256').update(audioBytes).digest('hex');
};
exports.computeSoundSha256 = computeSoundSha256;
// ---- WebP EXIF stamp -------------------------------------------------------------
/** RIFF/WEBP magic check: 'RIFF' at 0 and 'WEBP' at 8, at least the 12-byte header. */
const isWebPBuffer = (bytes) => bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50;
const readU32LE = (bytes, offset) => ((bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16) | ((bytes[offset + 3] ?? 0) << 24)) >>>
    0;
const writeU32LE = (bytes, offset, value) => {
    bytes[offset] = value & 0xff;
    bytes[offset + 1] = (value >>> 8) & 0xff;
    bytes[offset + 2] = (value >>> 16) & 0xff;
    bytes[offset + 3] = (value >>> 24) & 0xff;
};
/** Writes a value into `length` little-endian bytes (the VP8X canvas fields are 3 bytes each). */
const writeUIntLE = (bytes, offset, value, length) => {
    for (let i = 0; i < length; i++) {
        bytes[offset + i] = (value >>> (8 * i)) & 0xff;
    }
};
const fourCCAt = (bytes, offset) => String.fromCharCode(bytes[offset] ?? 0, bytes[offset + 1] ?? 0, bytes[offset + 2] ?? 0, bytes[offset + 3] ?? 0);
/**
 * The sound-sha256 EXIF payload: a little-endian TIFF header with a
 * single IFD entry (tag 0x5741, type 7 = undefined byte blob) whose
 * value is the JSON document {"sound-sha256": "<hex>"}, stored right
 * after the IFD at offset 26. Byte layout: 'II', u16LE 0x2a, u32LE
 * IFD0 offset 8, u16LE entry count 1, then the 12-byte entry (tag,
 * type, value length, value offset 26), u32LE next-IFD 0, payload.
 */
const buildSoundSha256Exif = (soundSha256Hex) => {
    const payload = new TextEncoder().encode(JSON.stringify({ 'sound-sha256': soundSha256Hex }));
    const exif = new Uint8Array(26 + payload.length);
    exif[0] = 0x49; // 'I'
    exif[1] = 0x49; // 'I'
    exif[2] = 0x2a;
    exif[3] = 0; // u16LE 0x2a
    writeU32LE(exif, 4, 8); // IFD0 offset
    exif[8] = 1;
    exif[9] = 0; // one IFD entry
    exif[10] = 0x41;
    exif[11] = 0x57; // tag 0x5741 ('AW')
    exif[12] = 7;
    exif[13] = 0; // type: undefined (byte blob)
    writeU32LE(exif, 14, payload.length);
    writeU32LE(exif, 18, 26); // value offset (right after the IFD)
    writeU32LE(exif, 22, 0); // no next IFD
    exif.set(payload, 26);
    return exif;
};
/**
 * Canvas size of a WebP whose first chunk is 'VP8 ' (lossy) or 'VP8L'
 * (lossless) — needed to synthesise a VP8X header when the file has
 * none, because an EXIF chunk is only valid in the extended container.
 */
const webpCanvasSize = (webp) => {
    if (webp.length < 25) {
        return undefined;
    }
    const fourCC = fourCCAt(webp, 12);
    const data = 20;
    if (fourCC === 'VP8L') {
        // Signature byte, then width-1 and height-1 as 14-bit LE fields.
        if (webp[data] !== 0x2f) {
            return undefined;
        }
        const bits = readU32LE(webp, data + 1);
        return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (fourCC === 'VP8 ') {
        // 3-byte frame tag, 3-byte start code, then 14-bit width/height.
        if (webp.length < data + 10 ||
            webp[data + 3] !== 0x9d ||
            webp[data + 4] !== 0x01 ||
            webp[data + 5] !== 0x2a) {
            return undefined;
        }
        const width = (webp[data + 6] ?? 0) | ((webp[data + 7] ?? 0) << 8);
        const height = (webp[data + 8] ?? 0) | ((webp[data + 9] ?? 0) << 8);
        return { width: width & 0x3fff, height: height & 0x3fff };
    }
    return undefined;
};
/**
 * Writes the "sound-sha256" EXIF into a WebP sticker. Any existing
 * EXIF chunk is replaced, the VP8X EXIF flag (0x08) is set — a VP8X
 * header is synthesised for plain VP8/VP8L files — and the RIFF size
 * is rebuilt. Stamping is idempotent: stamping an already-stamped
 * sticker with the same hash yields the same bytes, and stamping with
 * a new hash replaces the old EXIF cleanly. Throws a structured
 * 'service/invalid-request' KernelError for a non-WebP input, a hash
 * that is not 64 hex characters, a malformed chunk layout, or a WebP
 * whose canvas size cannot be determined when a VP8X header is needed.
 */
const stampSoundSha256IntoWebP = (webp, soundSha256Hex) => {
    if (!(webp instanceof Uint8Array) || !isWebPBuffer(webp)) {
        return invalid('sound sticker EXIF can only be written into a WebP image');
    }
    if (typeof soundSha256Hex !== 'string' || !/^[0-9a-f]{64}$/i.test(soundSha256Hex)) {
        return invalid('sound-sha256 must be a hex SHA-256 digest');
    }
    const exif = buildSoundSha256Exif(soundSha256Hex.toLowerCase());
    const chunks = [];
    let offset = 12;
    while (offset + 8 <= webp.length) {
        const fourCC = fourCCAt(webp, offset);
        const size = readU32LE(webp, offset + 4);
        if (offset + 8 + size > webp.length) {
            return invalid('malformed WebP: chunk overruns the file');
        }
        chunks.push({ fourCC, data: webp.slice(offset + 8, offset + 8 + size) });
        offset += 8 + size + (size % 2);
    }
    const kept = chunks.filter((chunk) => chunk.fourCC !== 'EXIF');
    const vp8x = kept.find((chunk) => chunk.fourCC === 'VP8X');
    if (vp8x) {
        if (vp8x.data.length < 10) {
            return invalid('malformed WebP: VP8X chunk too short');
        }
        // The chunk data is a slice copy, so setting the EXIF flag here
        // never mutates the caller's buffer.
        vp8x.data[0] = (vp8x.data[0] ?? 0) | 0x08;
    }
    else {
        const size = webpCanvasSize(webp);
        if (!size || size.width < 1 || size.height < 1) {
            return invalid('cannot determine the WebP canvas size needed to add an EXIF chunk');
        }
        const data = new Uint8Array(10);
        data[0] = 0x08; // EXIF flag
        writeUIntLE(data, 4, size.width - 1, 3);
        writeUIntLE(data, 7, size.height - 1, 3);
        kept.unshift({ fourCC: 'VP8X', data });
    }
    kept.push({ fourCC: 'EXIF', data: exif });
    let bodyLength = 0;
    for (const chunk of kept) {
        bodyLength += 8 + chunk.data.length + (chunk.data.length % 2);
    }
    const out = new Uint8Array(12 + bodyLength);
    out.set([0x52, 0x49, 0x46, 0x46], 0); // 'RIFF'
    writeU32LE(out, 4, 4 + bodyLength);
    out.set([0x57, 0x45, 0x42, 0x50], 8); // 'WEBP'
    let cursor = 12;
    for (const chunk of kept) {
        for (let i = 0; i < 4; i++) {
            out[cursor + i] = chunk.fourCC.charCodeAt(i);
        }
        writeU32LE(out, cursor + 4, chunk.data.length);
        out.set(chunk.data, cursor + 8);
        cursor += 8 + chunk.data.length + (chunk.data.length % 2);
    }
    return out;
};
exports.stampSoundSha256IntoWebP = stampSoundSha256IntoWebP;
const resolveSoundStickerOptions = (input) => {
    if (input === undefined) {
        return {};
    }
    if (!isRecord(input)) {
        return invalid('sound sticker options must be an object when present');
    }
    const record = input;
    const resolved = {};
    const seconds = record['seconds'];
    if (seconds !== undefined) {
        if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
            return invalid('stickerAudio.seconds must be a non-negative finite number');
        }
        resolved.seconds = seconds;
    }
    const ptt = record['ptt'];
    if (ptt !== undefined) {
        if (typeof ptt !== 'boolean') {
            return invalid('stickerAudio.ptt must be a boolean');
        }
        resolved.ptt = ptt;
    }
    const maxSeconds = record['maxSeconds'];
    if (maxSeconds !== undefined) {
        if (typeof maxSeconds !== 'number' || !Number.isFinite(maxSeconds) || maxSeconds <= 0) {
            return invalid('stickerAudio.maxSeconds must be a positive finite number');
        }
        resolved.maxSeconds = maxSeconds;
    }
    if (resolved.maxSeconds !== undefined && resolved.seconds !== undefined && resolved.seconds > resolved.maxSeconds) {
        return invalid(`stickerAudio.seconds (${resolved.seconds}) exceeds stickerAudio.maxSeconds (${resolved.maxSeconds})`);
    }
    const mentions = record['mentions'];
    if (mentions !== undefined) {
        if (!Array.isArray(mentions) || mentions.some((jid) => typeof jid !== 'string')) {
            return invalid('stickerAudio.mentions must be an array of JID strings');
        }
        resolved.mentions = [...mentions];
    }
    return resolved;
};
const reqMediaBytes = (value, what, maxBytes) => {
    if (!(value instanceof Uint8Array) || value.length === 0) {
        return invalid(`a sound sticker requires ${what} as a non-empty Uint8Array`);
    }
    if (value.length > maxBytes) {
        return invalid(`a sound sticker's ${what} is capped at ${maxBytes} bytes`, { length: value.length });
    }
    return value;
};
const validateUploadedMedia = (raw, what) => {
    if (!isRecord(raw)) {
        return invalid(`the sound sticker upload port must answer a ${what} media descriptor object`);
    }
    const record = raw;
    if (typeof record['url'] !== 'string' || record['url'].length === 0) {
        return invalid(`the sound sticker upload port must answer a ${what} descriptor with a non-empty url`);
    }
    if (!(record['fileSha256'] instanceof Uint8Array)) {
        return invalid(`the sound sticker upload port must answer a ${what} descriptor with fileSha256 bytes`);
    }
    const descriptor = {
        url: record['url'],
        fileSha256: record['fileSha256']
    };
    if (record['fileEncSha256'] !== undefined) {
        if (!(record['fileEncSha256'] instanceof Uint8Array)) {
            return invalid(`the sound sticker upload port answered a ${what} descriptor with a non-byte fileEncSha256`);
        }
        descriptor.fileEncSha256 = record['fileEncSha256'];
    }
    if (record['mediaKey'] !== undefined) {
        if (!(record['mediaKey'] instanceof Uint8Array)) {
            return invalid(`the sound sticker upload port answered a ${what} descriptor with a non-byte mediaKey`);
        }
        descriptor.mediaKey = record['mediaKey'];
    }
    if (record['directPath'] !== undefined) {
        if (typeof record['directPath'] !== 'string') {
            return invalid(`the sound sticker upload port answered a ${what} descriptor with a non-string directPath`);
        }
        descriptor.directPath = record['directPath'];
    }
    if (record['mediaKeyTimestamp'] !== undefined) {
        if (typeof record['mediaKeyTimestamp'] !== 'number' || !Number.isFinite(record['mediaKeyTimestamp'])) {
            return invalid(`the sound sticker upload port answered a ${what} descriptor with a non-finite mediaKeyTimestamp`);
        }
        descriptor.mediaKeyTimestamp = record['mediaKeyTimestamp'];
    }
    return descriptor;
};
/**
 * Builds a sound sticker end to end, short of delivery: validates the
 * raw media and options, computes the audio SHA-256, stamps it into
 * the sticker WebP EXIF, uploads the stamped sticker ('sticker') and
 * the audio ('audio', or 'ptt' when the ptt option is set) through
 * the upload port in parallel, and assembles the stickerAudio content
 * through the shared proto encoder — so the returned protoBytes are
 * exactly what the sender path will deliver.
 */
const buildSoundSticker = async (upload, stickerInput, audioInput, optionsInput, uploadOptions) => {
    if (typeof upload !== 'function') {
        return fail('sound-sticker-no-upload', 'buildSoundSticker requires an upload port function');
    }
    const options = resolveSoundStickerOptions(optionsInput);
    const stickerBytes = reqMediaBytes(stickerInput, 'sticker', exports.SOUND_STICKER_MAX_STICKER_BYTES);
    const audioBytes = reqMediaBytes(audioInput, 'audio', exports.SOUND_STICKER_MAX_AUDIO_BYTES);
    if (!isWebPBuffer(stickerBytes)) {
        return invalid('stickerAudio.sticker must be a WebP image (the sound-sha256 EXIF is written into the WebP)');
    }
    const soundSha256 = (0, exports.computeSoundSha256)(audioBytes);
    const stampedSticker = (0, exports.stampSoundSha256IntoWebP)(stickerBytes, soundSha256);
    let uploaded;
    try {
        uploaded = await Promise.all([
            upload(stampedSticker, 'sticker', uploadOptions),
            upload(audioBytes, options.ptt === true ? 'ptt' : 'audio', uploadOptions)
        ]);
    }
    catch (error) {
        return fail('sound-sticker-upload-failed', 'the sound sticker upload port failed', {
            reason: error instanceof Error ? error.message : String(error)
        });
    }
    const stickerUpload = validateUploadedMedia(uploaded[0], 'sticker');
    const audioUpload = validateUploadedMedia(uploaded[1], 'audio');
    const sticker = {
        url: stickerUpload.url,
        mimetype: 'image/webp',
        fileSha256: stickerUpload.fileSha256,
        ...(stickerUpload.fileEncSha256 !== undefined ? { fileEncSha256: stickerUpload.fileEncSha256 } : {}),
        ...(stickerUpload.mediaKey !== undefined ? { mediaKey: stickerUpload.mediaKey } : {}),
        ...(stickerUpload.directPath !== undefined ? { directPath: stickerUpload.directPath } : {}),
        fileLength: stampedSticker.length,
        ...(stickerUpload.mediaKeyTimestamp !== undefined ? { mediaKeyTimestamp: stickerUpload.mediaKeyTimestamp } : {}),
        isAnimated: true
    };
    const audio = {
        url: audioUpload.url,
        mimetype: 'audio/ogg; codecs=opus',
        fileSha256: audioUpload.fileSha256,
        ...(audioUpload.fileEncSha256 !== undefined ? { fileEncSha256: audioUpload.fileEncSha256 } : {}),
        ...(audioUpload.mediaKey !== undefined ? { mediaKey: audioUpload.mediaKey } : {}),
        ...(audioUpload.directPath !== undefined ? { directPath: audioUpload.directPath } : {}),
        fileLength: audioBytes.length,
        ...(audioUpload.mediaKeyTimestamp !== undefined ? { mediaKeyTimestamp: audioUpload.mediaKeyTimestamp } : {}),
        ...(options.seconds !== undefined ? { seconds: options.seconds } : {}),
        ...(options.ptt !== undefined ? { ptt: options.ptt } : {})
    };
    const stickerAudio = {
        sticker,
        audio,
        soundSha256,
        ...(options.mentions !== undefined && options.mentions.length > 0 ? { mentions: options.mentions } : {})
    };
    const content = { stickerAudio };
    const protoBytes = (0, message_proto_js_1.buildMessageProto)(content);
    return { content, protoBytes, soundSha256, sticker, audio };
};
exports.buildSoundSticker = buildSoundSticker;
/**
 * Convenience sender mirroring the recorded sendSoundSticker surface:
 * builds the sound sticker through buildSoundSticker and delivers it
 * through the sender port's normal content path.
 */
const sendSoundSticker = async (sender, jidInput, stickerInput, audioInput, upload, optionsInput) => {
    if (sender === null || sender === undefined || typeof sender !== 'object' || typeof sender.send !== 'function') {
        return fail('sound-sticker-no-sender', 'sendSoundSticker requires a sender port with a send() method');
    }
    if (typeof jidInput !== 'string' || jidInput.length === 0) {
        return invalid('sendSoundSticker requires the target chat JID as a non-empty string');
    }
    // Channel parity (D-1768-A): a newsletter target uploads both
    // media through the newsletter paths; a chat target passes no
    // flag, exactly as before.
    const uploadOptions = (0, identity_js_1.classifyAddress)(jidInput) === 'newsletter' ? { newsletter: true } : undefined;
    const built = await (0, exports.buildSoundSticker)(upload, stickerInput, audioInput, optionsInput, uploadOptions);
    await sender.send(jidInput, built.content);
    return built;
};
exports.sendSoundSticker = sendSoundSticker;
//# sourceMappingURL=sound-sticker.js.map