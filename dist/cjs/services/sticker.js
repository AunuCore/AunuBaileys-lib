"use strict";
// Plain sticker helper: turns raw sticker WebP bytes into a ready
// sticker content value. The recorded send behaviour reads the WebP's
// own metadata — canvas size and the animation flag — and stamps it
// onto the sticker message (width/height/isAnimated), instead of
// trusting caller-supplied dimensions. The helper validates the
// RIFF/WEBP container, probes the canvas (VP8 lossy, VP8L lossless,
// or the VP8X header of an extended file) and the animation flag
// (VP8X bit 0x02 or an ANIM chunk) from the bytes themselves,
// optionally stamps pack metadata into the WebP EXIF (D-1100-A,
// sticker-exif.ts), uploads through an injected port, and assembles
// the sticker content through the shared proto encoder — so the
// returned protoBytes are exactly what the sender path will deliver.
//
// All validation failures are structured KernelErrors: data
// validation uses the established 'service/invalid-request' code,
// missing ports use their own service/* codes, mirroring the
// sound-sticker pipeline. Media conversion (photo/GIF/video to WebP)
// is NOT part of this helper — it stays with the host's converter
// ports, as on the photo-reactions surface.
Object.defineProperty(exports, "__esModule", { value: true });
exports.sendSticker = exports.buildSticker = exports.inspectStickerWebp = exports.STICKER_MAX_BYTES = void 0;
const identity_js_1 = require("../identity/identity.js");
const errors_js_1 = require("../kernel/errors.js");
const media_js_1 = require("./media.js");
const message_proto_js_1 = require("./message-proto.js");
const sticker_exif_js_1 = require("./sticker-exif.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`service/${code}`, message, context);
};
const invalid = (message, context) => fail('invalid-request', message, context);
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
/** Cap on the raw sticker bytes the helper accepts, matching the recorded sound-sticker sticker cap. */
exports.STICKER_MAX_BYTES = 5 * 1024 * 1024;
// HB-1018 addendum 25: C0/DEL controls are not whitespace, so a
// /\s/ guard alone let them ride verbatim into locators and JIDs.
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f]/;
// HB-982 addendum 11: mentions take the encoder's 256 bound,
// checked before any copy of the caller's array is made.
const MAX_MENTIONS = 256;
/**
 * Probes raw sticker bytes: the input must be a WebP image whose
 * canvas size can be determined from its headers. Throws a structured
 * 'service/invalid-request' KernelError for a non-WebP input, an
 * oversize buffer, a malformed chunk layout, or a WebP with no
 * readable canvas.
 */
const inspectStickerWebp = (input) => {
    if (!(input instanceof Uint8Array) || input.length === 0) {
        return invalid('a sticker requires the WebP bytes as a non-empty Uint8Array');
    }
    if (input.length > exports.STICKER_MAX_BYTES) {
        return invalid(`a sticker is capped at ${exports.STICKER_MAX_BYTES} bytes`, { length: input.length });
    }
    if (!(0, sticker_exif_js_1.isWebPBuffer)(input)) {
        return invalid('a sticker must be a WebP image (RIFF/WEBP container)');
    }
    const size = (0, sticker_exif_js_1.webpCanvasSize)(input);
    if (!size || size.width < 1 || size.height < 1) {
        return invalid('cannot determine the WebP canvas size of the sticker');
    }
    return { width: size.width, height: size.height, isAnimated: (0, sticker_exif_js_1.webpIsAnimated)(input) };
};
exports.inspectStickerWebp = inspectStickerWebp;
const resolveBuildStickerOptions = (input) => {
    if (input === undefined) {
        return {};
    }
    if (!isRecord(input)) {
        return invalid('sticker options must be an object when present');
    }
    const record = input;
    const resolved = {};
    // HB-1004 addendum 68: pin pack exactly once — validating one
    // read and assigning a later one let a getter answer a record
    // at the gate and anything else at the assignment.
    const pack = record['pack'];
    if (pack !== undefined) {
        if (!isRecord(pack)) {
            return invalid('sticker.pack must be a sticker EXIF metadata object');
        }
        resolved.pack = pack;
    }
    const isAvatar = record['isAvatar'];
    if (isAvatar !== undefined) {
        if (typeof isAvatar !== 'boolean') {
            return invalid('sticker.isAvatar must be a boolean');
        }
        resolved.isAvatar = isAvatar;
    }
    const isLottie = record['isLottie'];
    if (isLottie !== undefined) {
        if (typeof isLottie !== 'boolean') {
            return invalid('sticker.isLottie must be a boolean');
        }
        resolved.isLottie = isLottie;
    }
    const mentions = record['mentions'];
    if (mentions !== undefined) {
        // HB-982 addendum 11: the 256 cap is checked on the
        // pinned length before any element is read — spreading
        // first materialised a caller-sized array whole.
        const mentionCount = Array.isArray(mentions) ? mentions.length : -1;
        if (mentionCount < 0 || mentionCount > MAX_MENTIONS) {
            return invalid('sticker.mentions must be an array of JID strings');
        }
        // HB-1004 addendum 31: snapshot the elements before
        // validating — validating the caller's array and then
        // spreading it let a getter element answer a JID at
        // validation and a non-string at the spread.
        const snapshot = [];
        for (let index = 0; index < mentionCount; index += 1) {
            snapshot.push(mentions[index]);
        }
        if (snapshot.some((jid) => typeof jid !== 'string')) {
            return invalid('sticker.mentions must be an array of JID strings');
        }
        resolved.mentions = snapshot;
    }
    return resolved;
};
const validateUploadedMedia = (raw) => {
    if (!isRecord(raw)) {
        return invalid('the sticker upload port must answer a media descriptor object');
    }
    // HB-1004 addendum 21: snapshot every field exactly once
    // (byte fields copied), then validate and use the snapshot.
    // Validating one read and assigning a later one let a
    // getter descriptor pass here and fail in the proto
    // encoder with a content/* code instead of this verdict.
    const record = raw;
    const url = record['url'];
    const fileSha256 = record['fileSha256'];
    const fileEncSha256 = record['fileEncSha256'];
    const mediaKey = record['mediaKey'];
    const directPath = record['directPath'];
    const mediaKeyTimestamp = record['mediaKeyTimestamp'];
    // HB-1018 addendum 15: whitespace anywhere in the locator
    // is refused, not carried verbatim into the content.
    // Addendum 25: the same for C0/DEL controls.
    if (typeof url !== 'string' || url.length === 0 || CONTROL_OR_SPACE.test(url)) {
        return invalid('the sticker upload port must answer a descriptor with a non-empty url');
    }
    if (!(fileSha256 instanceof Uint8Array)) {
        return invalid('the sticker upload port must answer a descriptor with fileSha256 bytes');
    }
    const descriptor = {
        url,
        fileSha256: new Uint8Array(fileSha256)
    };
    if (fileEncSha256 !== undefined) {
        if (!(fileEncSha256 instanceof Uint8Array)) {
            return invalid('the sticker upload port answered a descriptor with a non-byte fileEncSha256');
        }
        descriptor.fileEncSha256 = new Uint8Array(fileEncSha256);
    }
    if (mediaKey !== undefined) {
        if (!(mediaKey instanceof Uint8Array)) {
            return invalid('the sticker upload port answered a descriptor with a non-byte mediaKey');
        }
        descriptor.mediaKey = new Uint8Array(mediaKey);
    }
    if (directPath !== undefined) {
        // HB-1021: the descriptor locator is held to the same rule
        // the downloader enforces.
        if (!(0, media_js_1.isValidMediaDirectPath)(directPath)) {
            return invalid('the sticker upload port answered a descriptor with a malformed directPath');
        }
        descriptor.directPath = directPath;
    }
    if (mediaKeyTimestamp !== undefined) {
        if (typeof mediaKeyTimestamp !== 'number' || !Number.isFinite(mediaKeyTimestamp)) {
            return invalid('the sticker upload port answered a descriptor with a non-finite mediaKeyTimestamp');
        }
        descriptor.mediaKeyTimestamp = mediaKeyTimestamp;
    }
    return descriptor;
};
/**
 * Builds a plain sticker end to end, short of delivery: validates and
 * probes the raw WebP, stamps the pack metadata into its EXIF when
 * the pack option is set, uploads the prepared bytes ('sticker')
 * through the upload port, and assembles the sticker content through
 * the shared proto encoder with the probed width/height/isAnimated
 * stamped on it.
 */
const buildSticker = async (upload, bytesInput, optionsInput, uploadOptions) => {
    if (typeof upload !== 'function') {
        return fail('sticker-no-upload', 'buildSticker requires an upload port function');
    }
    const options = resolveBuildStickerOptions(optionsInput);
    const info = (0, exports.inspectStickerWebp)(bytesInput);
    // HB-1004 addendum 8: copy the caller's bytes before the
    // upload await — uploading the live buffer let a mutation
    // mid-upload send different bytes than the probed info
    // describes, and the returned bytes aliased the caller's.
    const source = new Uint8Array(bytesInput);
    const bytes = options.pack !== undefined ? (0, sticker_exif_js_1.writeStickerExifToWebP)(source, options.pack) : source;
    // HB-807: the size cap is re-checked AFTER the EXIF stamp —
    // inspectStickerWebp only saw the source bytes, so a large
    // pack name could push the stamped sticker past the cap and
    // it was uploaded anyway.
    if (bytes.length > exports.STICKER_MAX_BYTES) {
        return invalid(`a sticker is capped at ${exports.STICKER_MAX_BYTES} bytes`, { length: bytes.length });
    }
    let uploadedRaw;
    try {
        // HB-1004 addendum 50: the upload port gets its own copy —
        // mutating it must not change the bytes handed back.
        uploadedRaw = await upload(new Uint8Array(bytes), 'sticker', uploadOptions);
    }
    catch (error) {
        return fail('sticker-upload-failed', 'the sticker upload port failed', {
            reason: error instanceof Error ? error.message : String(error)
        });
    }
    const uploaded = validateUploadedMedia(uploadedRaw);
    const sticker = {
        url: uploaded.url,
        mimetype: 'image/webp',
        fileSha256: uploaded.fileSha256,
        ...(uploaded.fileEncSha256 !== undefined ? { fileEncSha256: uploaded.fileEncSha256 } : {}),
        ...(uploaded.mediaKey !== undefined ? { mediaKey: uploaded.mediaKey } : {}),
        ...(uploaded.directPath !== undefined ? { directPath: uploaded.directPath } : {}),
        fileLength: bytes.length,
        ...(uploaded.mediaKeyTimestamp !== undefined ? { mediaKeyTimestamp: uploaded.mediaKeyTimestamp } : {}),
        width: info.width,
        height: info.height,
        ...(info.isAnimated ? { isAnimated: true } : {}),
        ...(options.isAvatar !== undefined ? { isAvatar: options.isAvatar } : {}),
        ...(options.isLottie !== undefined ? { isLottie: options.isLottie } : {}),
        ...(options.mentions !== undefined && options.mentions.length > 0 ? { mentions: options.mentions } : {})
    };
    // HB-1004 addendum 50: content carries its own sticker copy —
    // mutating the returned sticker must not rewrite the content
    // the proto bytes were built from.
    const content = {
        sticker: {
            ...sticker,
            ...(sticker.mentions !== undefined ? { mentions: [...sticker.mentions] } : {})
        }
    };
    const protoBytes = (0, message_proto_js_1.buildMessageProto)(content);
    return { content, protoBytes, sticker, info, bytes };
};
exports.buildSticker = buildSticker;
/**
 * Convenience sender mirroring the recorded sendSticker surface:
 * builds the sticker through buildSticker and delivers it through
 * the sender port's normal content path.
 */
const sendSticker = async (sender, jidInput, bytesInput, upload, optionsInput) => {
    // HB-1004 addendum 61: pin sender.send exactly once —
    // validating it and re-reading it for the call let a getter
    // flip to an unvalidated function (or throw raw) after the
    // upload had already landed.
    const send = sender !== null && sender !== undefined && typeof sender === 'object' ? sender.send : undefined;
    if (typeof send !== 'function') {
        return fail('sticker-no-sender', 'sendSticker requires a sender port with a send() method');
    }
    if (typeof jidInput !== 'string' || jidInput.length === 0 || CONTROL_OR_SPACE.test(jidInput)) {
        return invalid('sendSticker requires the target chat JID as a non-empty string');
    }
    // Channel parity (D-1768-A): a newsletter target uploads through
    // the newsletter paths; a chat target passes no flag, exactly as
    // on the sound-sticker surface.
    const uploadOptions = (0, identity_js_1.classifyAddress)(jidInput) === 'newsletter' ? { newsletter: true } : undefined;
    const built = await (0, exports.buildSticker)(upload, bytesInput, optionsInput, uploadOptions);
    await send.call(sender, jidInput, built.content);
    return built;
};
exports.sendSticker = sendSticker;
//# sourceMappingURL=sticker.js.map