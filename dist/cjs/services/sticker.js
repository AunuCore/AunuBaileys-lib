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
const node_crypto_1 = require("node:crypto");
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const interop_js_1 = require("./interop.js");
const media_js_1 = require("./media.js");
const message_proto_js_1 = require("./message-proto.js");
const sticker_exif_js_1 = require("./sticker-exif.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`service/${code}`, message, context);
};
const invalid = (message, context) => fail('invalid-request', message, context);
/**
 * HB-729 addenda 18/24: a typo'd option key (`isAvatr`,
 * `newsleter`) was silently dropped on the sticker
 * surfaces — keys outside the recorded set refuse at
 * the boundary, the rejectUnknownThemeKeys discipline.
 */
const rejectUnknownStickerKeys = (record, known, what) => {
    let keys;
    try {
        keys = Object.keys(record);
    }
    catch {
        return invalid(`${what} could not be read`);
    }
    for (const key of keys) {
        if (!known.has(key)) {
            // HB-982 addendum 180: the unrecognised key
            // echoes capped at 512 well-formed code
            // units, in the message and the context.
            const echoedKey = (0, safe_render_js_1.sliceWellFormed)(key, 512);
            return invalid(`${what} received an unrecognised key: ${echoedKey}`, { key: echoedKey });
        }
    }
};
const BUILD_STICKER_OPTION_KEYS = new Set(['pack', 'isAvatar', 'isLottie', 'mentions', 'portTimeoutMs']);
const STICKER_UPLOAD_OPTION_KEYS = new Set(['newsletter', 'allowedUploadHosts']);
/** HB-1043 addendum 11: default bound on one host-port await on the sticker surfaces, the MediaService timeout class. */
const DEFAULT_PORT_TIMEOUT_MS = 120_000;
const MAX_PORT_TIMEOUT_MS = 2_147_483_647;
const sanitizePortTimeoutMs = (value, what) => {
    if (value === undefined) {
        return DEFAULT_PORT_TIMEOUT_MS;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        return invalid(`${what} must be a finite positive number of milliseconds`);
    }
    return Math.max(1, Math.min(MAX_PORT_TIMEOUT_MS, Math.round(value)));
};
/**
 * HB-1043 addendum 11: one host-port await under a time
 * bound — a port that never settles used to hang the
 * caller forever. The timer is owned here and cleared
 * as the port settles; a late settlement is consumed
 * by the race handlers, never orphaned.
 */
const awaitPortBounded = async (start, timeoutMs, what) => {
    let timer;
    try {
        return await new Promise((resolve, reject) => {
            timer = setTimeout(() => {
                reject(new errors_js_1.KernelError('service/sticker-port-timeout', `${what} did not settle within ${timeoutMs} ms`, { timeoutMs }));
            }, timeoutMs);
            let started;
            try {
                const answer = start();
                // fix2542/fix2543: judge the answer carrier
                // before adopting it — a definitive Promise
                // resolves here as the error-only answer its
                // slot already refuses (descriptor or ack),
                // and its settlement is swallowed so a late
                // rejection cannot orphan.
                if (isDefinitiveThenableAnswer(answer)) {
                    void (0, thenable_js_1.adoptThenable)(answer).then(() => undefined, () => undefined);
                    resolve({ error: 'the port answered a definitive refusal' });
                    return;
                }
                started = (0, thenable_js_1.adoptThenable)(answer);
            }
            catch (error) {
                reject(error);
                return;
            }
            started.then(resolve, reject);
        });
    }
    finally {
        if (timer !== undefined) {
            clearTimeout(timer);
        }
    }
};
const isRecord = (value) => {
    // HB-1004 addendum 175: Array.isArray on a revoked
    // proxy throws — an unreadable value is not a record.
    try {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    catch {
        return false;
    }
};
// fix2136 (HB-676 addendum 255): a record ack carrying a
// definitive refusal field — acknowledged:false or a
// present, non-empty error — is the same "not sent" verdict
// false/null already were; only a void ack or a record
// without those fields is lawful. A throwing accessor is
// unreadable, hence refused, never a raw escape.
// fix2187 (HB-957 addendum 14): the same judgement covers
// the upload descriptor and its byte fields, and the
// errors envelope beside error.
const hasDefinitiveRefusal = (value) => {
    try {
        // fix2347 (HB-957 addendum 23): a port function is a
        // record for this judgement too — an upload function
        // carrying the field states its own failure exactly
        // as a descriptor does.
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
const isRefusedAck = (ack) => ack !== undefined && (!isRecord(ack) || hasDefinitiveRefusal(ack));
// fix2542/fix2543 (HB-957 addendum 29 / HB-676 addendum 282):
// the answer carrier itself takes the definitive judgement
// before adoption sheds its fields — a lawful
// value inside a Promise/thenable carrying a definitive
// refusal field is the port stating its own failure, so
// the slot verdict below must not read the value as
// success. A plain (non-thenable) definitive value keeps
// the downstream judgement it already had; only the
// carrier needs judging here. A throwing `then` getter
// beside definitive fields is unreadable, hence definitive.
const isDefinitiveThenableAnswer = (value) => {
    if (!hasDefinitiveRefusal(value)) {
        return false;
    }
    try {
        return typeof value.then === 'function';
    }
    catch {
        return true;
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
/** Cap on the raw sticker bytes the helper accepts, matching the recorded sound-sticker sticker cap. */
exports.STICKER_MAX_BYTES = 5 * 1024 * 1024;
// HB-1018 addendum 25: C0/DEL controls are not whitespace, so a
// /\s/ guard alone let them ride verbatim into locators and JIDs.
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
// HB-982 addendum 11: mentions take the encoder's 256 bound,
// checked before any copy of the caller's array is made.
const MAX_MENTIONS = 256;
// HB-974 addendum 41: the encoder's epoch-seconds ceiling.
const MAX_EPOCH_SECONDS = 4_102_444_800;
/**
 * Probes raw sticker bytes: the input must be a WebP image whose
 * canvas size can be determined from its headers. Throws a structured
 * 'service/invalid-request' KernelError for a non-WebP input, an
 * oversize buffer, a malformed chunk layout, or a WebP with no
 * readable canvas.
 */
const inspectStickerWebp = (input) => {
    // HB-1004 addendum 152: judge the intrinsic length — a
    // shadowed length claim could refuse real bytes as empty
    // or wave an over-cap buffer past the gate, and a
    // Proxy-wrapped view reports -1 here instead of throwing.
    if (!isBytes(input) || (0, safe_render_js_1.intrinsicByteLength)(input) <= 0) {
        return invalid('a sticker requires the WebP bytes as a non-empty Uint8Array');
    }
    // fix2235 (HB-957 addendum 17): WebP bytes carrying a
    // definitive refusal field state their own failure —
    // no canvas verdict is read from them, with the
    // invalid-request verdict an error-only input earns.
    if (hasDefinitiveRefusal(input)) {
        return invalid('a sticker WebP carried a definitive refusal');
    }
    if ((0, safe_render_js_1.intrinsicByteLength)(input) > exports.STICKER_MAX_BYTES) {
        return invalid(`a sticker is capped at ${exports.STICKER_MAX_BYTES} bytes`, { length: (0, safe_render_js_1.intrinsicByteLength)(input) });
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
        return { portTimeoutMs: DEFAULT_PORT_TIMEOUT_MS };
    }
    if (!isRecord(input) || hasDefinitiveRefusal(input)) {
        return invalid('sticker options must be an object when present');
    }
    const record = input;
    rejectUnknownStickerKeys(record, BUILD_STICKER_OPTION_KEYS, 'sticker options');
    const resolved = { portTimeoutMs: DEFAULT_PORT_TIMEOUT_MS };
    // HB-1004 addendum 68: pin pack exactly once — validating one
    // read and assigning a later one let a getter answer a record
    // at the gate and anything else at the assignment.
    // HB-1004 addendum 130: the option reads are guarded — a
    // throwing getter escaped raw instead of the structured
    // sticker verdict.
    const read = (key) => {
        try {
            return record[key];
        }
        catch {
            return invalid(`sticker.${key} could not be read`);
        }
    };
    const pack = read('pack');
    if (pack !== undefined) {
        if (!isRecord(pack) || hasDefinitiveRefusal(pack)) {
            return invalid('sticker.pack must be a sticker EXIF metadata object');
        }
        resolved.pack = pack;
    }
    const isAvatar = read('isAvatar');
    if (isAvatar !== undefined) {
        if (typeof isAvatar !== 'boolean') {
            return invalid('sticker.isAvatar must be a boolean');
        }
        resolved.isAvatar = isAvatar;
    }
    const isLottie = read('isLottie');
    if (isLottie !== undefined) {
        if (typeof isLottie !== 'boolean') {
            return invalid('sticker.isLottie must be a boolean');
        }
        resolved.isLottie = isLottie;
    }
    const mentions = read('mentions');
    if (mentions !== undefined) {
        if (!isArrayValue(mentions) || hasDefinitiveRefusal(mentions)) {
            return invalid('sticker.mentions must be an array of JID strings');
        }
        let mentionLength;
        try {
            mentionLength = mentions.length;
        }
        catch {
            return invalid('sticker.mentions could not be read');
        }
        // HB-676 addendum 111: the pinned length is judged
        // before the walk — a length trap answering a
        // non-number read as an empty list and resolved
        // with the mentions silently dropped.
        if (!Number.isSafeInteger(mentionLength) || mentionLength < 0) {
            return invalid('sticker.mentions could not be read');
        }
        if (mentionLength > MAX_MENTIONS * 64) {
            return invalid('sticker.mentions must be an array of JID strings');
        }
        // HB-1004 addendum 31: snapshot the elements before
        // validating — validating the caller's array and then
        // spreading it let a getter element answer a JID at
        // validation and a non-string at the spread.
        // HB-982 addendum 63: validation and dedupe run during
        // the walk and the cap counts unique mentions — capping
        // the raw length first refused 257 copies of one mention
        // although the sticker names one. A separate examined
        // budget keeps a lying iterator bounded (HB-982
        // addendum 11: the walk never materialises the whole
        // caller array).
        const snapshot = [];
        const seenMentions = new Set();
        let examinedMentions = 0;
        try {
            for (const jid of mentions) {
                examinedMentions++;
                if (examinedMentions > MAX_MENTIONS * 64) {
                    return invalid('sticker.mentions must be an array of JID strings');
                }
                // HB-1018 addendum 47: a mention is an identifier —
                // whitespace/control/invisible characters name nobody.
                if (typeof jid !== 'string' || jid.length === 0 || CONTROL_OR_SPACE.test(jid)) {
                    return invalid('sticker.mentions must be an array of JID strings');
                }
                // HB-974 addendum 27: a mention names a user, so
                // it takes the encoder's digit-user binding here
                // — a clean ghost string ('abc') used to pass
                // this guard, land the upload, and only then
                // fail in the encoder with a content/* code.
                if (!(0, message_proto_js_1.isDigitUserAddress)(jid)) {
                    return invalid('sticker.mentions entries must be user JIDs');
                }
                if (seenMentions.has(jid)) {
                    continue;
                }
                if (snapshot.length >= MAX_MENTIONS) {
                    return invalid('sticker.mentions must be an array of JID strings');
                }
                seenMentions.add(jid);
                snapshot.push(jid);
            }
            if (examinedMentions !== mentionLength) {
                return invalid('sticker.mentions could not be read');
            }
        }
        catch {
            return invalid('sticker.mentions could not be read');
        }
        resolved.mentions = snapshot;
    }
    resolved.portTimeoutMs = sanitizePortTimeoutMs(read('portTimeoutMs'), 'sticker.portTimeoutMs');
    return resolved;
};
// HB-878 addendum 10: the explicit extra-host path — entries
// are plain hostnames, snapshotted and lowercased once, so a
// descriptor url is judged against exactly the hosts the
// caller named (plus the media allowlist).
const sanitizeAllowedUploadHosts = (value) => {
    if (value === undefined) {
        return undefined;
    }
    // HB-1004 addendum 166: the shape probe is guarded —
    // Array.isArray itself throws on a revoked proxy. The
    // probed value is pinned into hostList so the length pin
    // and the walk below judge one snapshot.
    // fix2347 (HB-957 addendum 23): a host list carrying a
    // definitive refusal field states its own failure —
    // its lawful hostnames must not widen the upload
    // allowlist.
    if (hasDefinitiveRefusal(value)) {
        return invalid('sticker uploadOptions.allowedUploadHosts carried a definitive refusal');
    }
    let hostList;
    try {
        if (!Array.isArray(value)) {
            return invalid('sticker uploadOptions.allowedUploadHosts must be an array of at most 64 hostnames when present');
        }
        hostList = value;
    }
    catch (error) {
        if (isKernelError(error)) {
            throw error;
        }
        return invalid('sticker uploadOptions.allowedUploadHosts could not be read');
    }
    // HB-982 addendum 74: validation and dedupe run during the
    // walk and the cap counts unique hostnames — capping the
    // pre-read length first refused 65 copies of one host
    // although the list names one, and a lying iterator whose
    // length claimed 1 walked 200 hosts past the cap. A
    // separate examined budget keeps the walk bounded (the
    // mentions discipline, addendum 63).
    let pinnedLength;
    try {
        pinnedLength = hostList.length;
    }
    catch {
        return invalid('sticker uploadOptions.allowedUploadHosts could not be read');
    }
    // HB-676 addendum 111: the pinned length is judged
    // before the walk — a length trap answering a
    // non-number read as an empty host list and the
    // named hosts silently vanished.
    if (!Number.isSafeInteger(pinnedLength) || pinnedLength < 0) {
        return invalid('sticker uploadOptions.allowedUploadHosts could not be read');
    }
    if (pinnedLength > 64 * 64) {
        return invalid('sticker uploadOptions.allowedUploadHosts must be an array of at most 64 hostnames when present');
    }
    const hosts = [];
    const seenHosts = new Set();
    let examinedHosts = 0;
    try {
        for (const entry of hostList) {
            examinedHosts++;
            if (examinedHosts > 64 * 64) {
                return invalid('sticker uploadOptions.allowedUploadHosts must be an array of at most 64 hostnames when present');
            }
            if (typeof entry !== 'string' || entry.length === 0 || entry.length > 253 || CONTROL_OR_SPACE.test(entry)) {
                return invalid('sticker uploadOptions.allowedUploadHosts entries must be plain hostname strings');
            }
            let parsed;
            try {
                parsed = new URL(`https://${entry}`);
            }
            catch {
                return invalid('sticker uploadOptions.allowedUploadHosts entries must be plain hostname strings');
            }
            if (parsed.hostname !== entry.toLowerCase() || parsed.port.length > 0 || parsed.pathname !== '/') {
                return invalid('sticker uploadOptions.allowedUploadHosts entries must be plain hostname strings');
            }
            if (seenHosts.has(parsed.hostname)) {
                continue;
            }
            if (hosts.length >= 64) {
                return invalid('sticker uploadOptions.allowedUploadHosts must be an array of at most 64 hostnames when present');
            }
            seenHosts.add(parsed.hostname);
            hosts.push(parsed.hostname);
        }
        if (examinedHosts !== pinnedLength) {
            return invalid('sticker uploadOptions.allowedUploadHosts could not be read');
        }
    }
    catch (error) {
        if (isKernelError(error)) {
            throw error;
        }
        return invalid('sticker uploadOptions.allowedUploadHosts could not be read');
    }
    return hosts;
};
const validateUploadedMedia = (raw, allowedUploadHosts, uploadedBytes) => {
    if (!isRecord(raw)) {
        return invalid('the sticker upload port must answer a media descriptor object');
    }
    // HB-1004 addendum 21: snapshot every field exactly once
    // (byte fields copied), then validate and use the snapshot.
    // Validating one read and assigning a later one let a
    // getter descriptor pass here and fail in the proto
    // encoder with a content/* code instead of this verdict.
    const record = raw;
    // HB-1004 addendum 130: the descriptor reads are guarded — a
    // throwing url getter escaped raw instead of this verdict.
    const read = (key) => {
        try {
            return record[key];
        }
        catch {
            return invalid('the sticker upload port answered a descriptor that could not be read');
        }
    };
    const url = read('url');
    const fileSha256 = read('fileSha256');
    const fileEncSha256 = read('fileEncSha256');
    const mediaKey = read('mediaKey');
    const directPath = read('directPath');
    const mediaKeyTimestamp = read('mediaKeyTimestamp');
    // fix2187 (HB-957 addendum 14): a descriptor (or its
    // hash/key bytes) carrying a definitive refusal field
    // states the upload failed — the lawful locator beside
    // it must not mint a proto for a blob the port says
    // was never stored.
    if (hasDefinitiveRefusal(raw) ||
        hasDefinitiveRefusal(fileSha256) ||
        hasDefinitiveRefusal(fileEncSha256) ||
        hasDefinitiveRefusal(mediaKey)) {
        return invalid('the sticker upload port answered a descriptor carrying a definitive refusal');
    }
    // HB-1018 addendum 15: whitespace anywhere in the locator
    // is refused, not carried verbatim into the content.
    // Addendum 25: the same for C0/DEL controls.
    // HB-974 addendum 27: the locator cap binds here too —
    // an overlong descriptor url used to pass this guard and
    // fail only in the encoder, after the upload, with a
    // content/* code instead of this verdict.
    if (typeof url !== 'string' || url.length === 0 || url.length > media_js_1.MAX_MEDIA_LOCATOR_LENGTH || CONTROL_OR_SPACE.test(url)) {
        return invalid('the sticker upload port must answer a descriptor with a non-empty url');
    }
    // HB-974 addendum 5: the byte fields take the encoder's
    // exact 32-byte shape here — a 1-byte fileSha256 or a
    // 16-byte mediaKey used to pass this guard after the
    // upload had already landed, then fail in the encoder
    // with a content/* code instead of this verdict.
    // HB-1004 addendum 152: the gate reads the intrinsic
    // length — a Proxy-wrapped 1-byte hash claiming 32 passed
    // the ordinary length read, then threw raw from the copy
    // below (or padded into a false success). An unmeasurable
    // view reports -1 and is refused here, before any copy.
    if (!isBytes(fileSha256) || (0, safe_render_js_1.intrinsicByteLength)(fileSha256) !== 32) {
        return invalid('the sticker upload port must answer a descriptor with 32-byte fileSha256 bytes');
    }
    const descriptor = {
        url,
        fileSha256: (0, safe_render_js_1.copyIntrinsicBytes)(fileSha256)
    };
    // HB-957 addendum 2: the descriptor hash is verified
    // against the bytes actually handed to the port — the
    // shape check alone let a port answer another blob's
    // hash, and the proto went out carrying it. (Only
    // fileSha256 is derivable from the plaintext bytes;
    // fileEncSha256 is left to its own path.)
    const actualSha256 = (0, node_crypto_1.createHash)('sha256').update(uploadedBytes).digest();
    let sha256Matches = actualSha256.length === descriptor.fileSha256.length;
    if (sha256Matches) {
        for (let i = 0; i < actualSha256.length; i++) {
            if (actualSha256[i] !== descriptor.fileSha256[i]) {
                sha256Matches = false;
                break;
            }
        }
    }
    if (!sha256Matches) {
        return invalid('the sticker upload port answered a descriptor whose fileSha256 does not match the uploaded bytes');
    }
    if (fileEncSha256 !== undefined) {
        if (!isBytes(fileEncSha256) || (0, safe_render_js_1.intrinsicByteLength)(fileEncSha256) !== 32) {
            return invalid('the sticker upload port answered a descriptor with a fileEncSha256 that is not 32 bytes');
        }
        descriptor.fileEncSha256 = (0, safe_render_js_1.copyIntrinsicBytes)(fileEncSha256);
    }
    if (mediaKey !== undefined) {
        if (!isBytes(mediaKey) || (0, safe_render_js_1.intrinsicByteLength)(mediaKey) !== 32) {
            return invalid('the sticker upload port answered a descriptor with a mediaKey that is not 32 bytes');
        }
        descriptor.mediaKey = (0, safe_render_js_1.copyIntrinsicBytes)(mediaKey);
    }
    // HB-1018 addendum 86: the encoder refuses media with
    // neither a media key nor the plaintext hash pair
    // (fileEncSha256 equalling fileSha256). That verdict
    // belongs here, with the other encoder-shape checks
    // (HB-974 addendum 5) — a descriptor carrying neither
    // used to pass this guard after the upload had landed
    // and fail in the encoder with a content/* code
    // instead of this verdict.
    const plaintextPair = descriptor.fileEncSha256 !== undefined &&
        descriptor.fileEncSha256.every((byte, index) => byte === descriptor.fileSha256[index]);
    if (descriptor.mediaKey === undefined && !plaintextPair) {
        return invalid('the sticker upload port answered a descriptor with neither a mediaKey nor the plaintext hash pair');
    }
    // HB-957 addendum 4: with a media key present the
    // encrypted hash is exactly derivable — the shape
    // check alone let a port answer a wrong
    // fileEncSha256, and every recipient then failed
    // the download hash verdict on a proto this build
    // certified. Verify it against the deterministic
    // encryption of the uploaded bytes.
    if (descriptor.mediaKey !== undefined && descriptor.fileEncSha256 !== undefined) {
        const expectedEncSha256 = (0, media_js_1.computeMediaEncSha256)(descriptor.mediaKey, 'sticker', uploadedBytes);
        let encMatches = expectedEncSha256.length === descriptor.fileEncSha256.length;
        if (encMatches) {
            for (let i = 0; i < expectedEncSha256.length; i++) {
                if (expectedEncSha256[i] !== descriptor.fileEncSha256[i]) {
                    encMatches = false;
                    break;
                }
            }
        }
        if (!encMatches) {
            return invalid('the sticker upload port answered a descriptor whose fileEncSha256 does not match the uploaded bytes under its mediaKey');
        }
    }
    if (directPath !== undefined) {
        // HB-1021: the descriptor locator is held to the same rule
        // the downloader enforces.
        // HB-878 addendum 34 (fix1674): that rule is the
        // server-issued domain — the plain predicate refused
        // the auth-query locator the upload itself returns,
        // after the upload had landed. The normalised form
        // is what the descriptor carries.
        const normalizedDirectPath = (0, media_js_1.normalizeServerIssuedDirectPath)(directPath);
        if (normalizedDirectPath === undefined) {
            return invalid('the sticker upload port answered a descriptor with a malformed directPath');
        }
        descriptor.directPath = normalizedDirectPath;
    }
    // HB-878 addendum 10: the url is bound like every other
    // locator this tree embeds into protos — https only, no
    // embedded userinfo or explicit port, and its pathname
    // must be the directPath it rides beside (the two name
    // ONE blob; a foreign-path url steered recipients to a
    // different blob than the directPath fetches).
    // HB-974 addendum 28: the host binding matches the
    // encoder in every case — a directPath beside the url
    // used to free a custom host here while the encoder
    // still refused it, so the build failed with a
    // content/* code only after the upload had landed. A
    // custom host passes only when the caller named it in
    // allowedUploadHosts, exactly what the encoder is
    // handed as caller-allowed.
    let parsedUrl;
    try {
        parsedUrl = new URL(url);
    }
    catch {
        return invalid('the sticker upload port answered a descriptor with a malformed url');
    }
    if (parsedUrl.protocol !== 'https:' || parsedUrl.port.length > 0 || parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
        return invalid('the sticker upload port answered a descriptor with a url that is not a plain https media url');
    }
    // HB-974 addendum 37: the pathname is judged on its
    // own, not only against a directPath beside it — a
    // root or empty-segment pathname passed here when no
    // directPath rode along, and the encoder refused it
    // only after the upload had landed.
    if (!(0, media_js_1.isValidMediaDirectPath)(parsedUrl.pathname)) {
        return invalid('the sticker upload port answered a descriptor with a url carrying no usable direct path');
    }
    // HB-878 addendum 34 (fix1674): agreement reads the
    // normalised directPath's pathname — the raw comparison
    // could never match a query-carrying directPath.
    if (descriptor.directPath !== undefined) {
        const directPathname = descriptor.directPath.includes('?')
            ? descriptor.directPath.slice(0, descriptor.directPath.indexOf('?'))
            : descriptor.directPath;
        if (parsedUrl.pathname !== directPathname) {
            return invalid('the sticker upload port answered a descriptor whose url path disagrees with its directPath');
        }
    }
    if (!(0, media_js_1.isAllowedMediaHost)(parsedUrl.hostname) && !(allowedUploadHosts ?? []).includes(parsedUrl.hostname)) {
        return invalid('the sticker upload port answered a descriptor with a url outside the media host allowlist');
    }
    // HB-878 addendum 26: a caller-allowed url standing
    // alone encodes a proto the parse cannot relay, so the
    // encoder refuses it without its directPath. A
    // url-only descriptor on a caller-named host derives
    // that directPath from the pathname judged above —
    // the same derivation the media upload response takes
    // (HB-878 addendum 9) — instead of passing this guard
    // and failing in the encoder after the upload landed.
    if (!(0, media_js_1.isAllowedMediaHost)(parsedUrl.hostname) && descriptor.directPath === undefined) {
        // HB-878 addendum 34 (fix1674): the derivation keeps
        // the url's search — a pathname-only directPath
        // loses the auth query the host demands.
        descriptor.directPath = (0, media_js_1.normalizeServerIssuedDirectPath)(`${parsedUrl.pathname}${parsedUrl.search}`) ?? parsedUrl.pathname;
    }
    if (mediaKeyTimestamp !== undefined) {
        // HB-974 addendum 5: the timestamp takes the encoder's
        // count shape (a non-negative safe integer) — a
        // negative or fractional value used to pass here and
        // fail only in the encoder, after the upload.
        // HB-974 addendum 41: the guard takes the encoder's
        // whole domain, ceiling included — a timestamp past
        // it used to pass here, land the upload, and fail
        // only in the encoder with a content verdict.
        if (typeof mediaKeyTimestamp !== 'number' ||
            !Number.isSafeInteger(mediaKeyTimestamp) ||
            mediaKeyTimestamp < 0 ||
            mediaKeyTimestamp > MAX_EPOCH_SECONDS) {
            return invalid('the sticker upload port answered a descriptor with an invalid mediaKeyTimestamp');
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
    // fix2347 (HB-957 addendum 23): an upload port carrying
    // a definitive refusal field states its own failure —
    // no sticker is built through it, the
    // sticker-no-upload verdict an error-only port earns.
    if (typeof upload !== 'function' || !isLiveCallable(upload) || hasDefinitiveRefusal(upload)) {
        return fail('sticker-no-upload', 'buildSticker requires an upload port function');
    }
    const options = resolveBuildStickerOptions(optionsInput);
    // HB-975 addendum 31: uploadOptions crossed to the port
    // verbatim — validate it and hand over a snapshot, so an
    // array or a non-boolean newsletter flag cannot steer the
    // upload while the caller believes it configured one.
    if (uploadOptions !== undefined && (!isRecord(uploadOptions) || hasDefinitiveRefusal(uploadOptions))) {
        return invalid('sticker uploadOptions must be an object when present');
    }
    if (uploadOptions !== undefined) {
        rejectUnknownStickerKeys(uploadOptions, STICKER_UPLOAD_OPTION_KEYS, 'sticker uploadOptions');
    }
    // HB-1004 addendum 166: the uploadOptions reads are
    // guarded like the build options above — a throwing
    // newsletter/allowedUploadHosts getter escaped raw
    // instead of the structured sticker verdict.
    let uploadNewsletter;
    let allowedUploadHostsInput;
    try {
        uploadNewsletter = uploadOptions?.newsletter;
        allowedUploadHostsInput = uploadOptions?.allowedUploadHosts;
    }
    catch {
        return invalid('sticker uploadOptions could not be read');
    }
    if (uploadNewsletter !== undefined && typeof uploadNewsletter !== 'boolean') {
        return invalid('sticker uploadOptions.newsletter must be a boolean when present');
    }
    const allowedUploadHosts = sanitizeAllowedUploadHosts(allowedUploadHostsInput);
    const uploadOptionsSnapshot = uploadOptions === undefined
        ? undefined
        : {
            ...(uploadNewsletter !== undefined ? { newsletter: uploadNewsletter } : {}),
            ...(allowedUploadHosts !== undefined ? { allowedUploadHosts: [...allowedUploadHosts] } : {})
        };
    // HB-1004 addendum 276: probe the intrinsic copy that
    // is uploaded — probing the caller's view let a lying
    // view certify dimensions its intrinsic bytes do not
    // carry, and the proto stamped the fabrication onto
    // the uploaded copy.
    // HB-1004 addendum 8: copy the caller's bytes before the
    // upload await — uploading the live buffer let a mutation
    // mid-upload send different bytes than the probed info
    // describes, and the returned bytes aliased the caller's.
    // fix2347 (HB-957 addendum 23): sticker bytes carrying
    // a definitive refusal field state their own failure —
    // the intrinsic copy below would shed the field and
    // upload the bytes as sound material.
    if (!isBytes(bytesInput) || (0, safe_render_js_1.intrinsicByteLength)(bytesInput) <= 0 || hasDefinitiveRefusal(bytesInput)) {
        return invalid('a sticker requires the WebP bytes as a non-empty Uint8Array');
    }
    // HB-982 addendum 220 (fix1974): judge the cap from
    // the intrinsic length before copying — an over-cap
    // sticker used to be copied whole only to be refused
    // by the probe over its copy.
    if ((0, safe_render_js_1.intrinsicByteLength)(bytesInput) > exports.STICKER_MAX_BYTES) {
        return invalid(`a sticker is capped at ${exports.STICKER_MAX_BYTES} bytes`, { length: (0, safe_render_js_1.intrinsicByteLength)(bytesInput) });
    }
    const source = (0, safe_render_js_1.copyIntrinsicBytes)(bytesInput);
    const info = (0, exports.inspectStickerWebp)(source);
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
        // HB-1043 addendum 11: the await is time-bounded —
        // a port that never settles hung the build forever.
        uploadedRaw = await awaitPortBounded(() => upload(new Uint8Array(bytes), 'sticker', uploadOptionsSnapshot), options.portTimeoutMs, 'the sticker upload port');
    }
    catch (error) {
        if (isKernelError(error) && error.code === 'service/sticker-port-timeout') {
            throw error;
        }
        return fail('sticker-upload-failed', 'the sticker upload port failed', {
            reason: (0, errors_js_1.safeErrorMessage)(error)
        });
    }
    const uploaded = validateUploadedMedia(uploadedRaw, allowedUploadHosts, bytes);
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
    // HB-1004 addendum 190: the byte fields are copied too — the
    // spread alone shared the hash/key arrays, so flipping a
    // byte of the returned sticker rewrote the content's hash
    // away from the uploaded bytes.
    const content = {
        sticker: {
            ...sticker,
            fileSha256: (0, safe_render_js_1.copyIntrinsicBytes)(uploaded.fileSha256),
            ...(sticker.fileEncSha256 !== undefined ? { fileEncSha256: (0, safe_render_js_1.copyIntrinsicBytes)(sticker.fileEncSha256) } : {}),
            ...(sticker.mediaKey !== undefined ? { mediaKey: (0, safe_render_js_1.copyIntrinsicBytes)(sticker.mediaKey) } : {}),
            ...(sticker.mentions !== undefined ? { mentions: [...sticker.mentions] } : {})
        }
    };
    const protoBytes = (0, message_proto_js_1.buildMessageProto)(content, allowedUploadHosts === undefined ? {} : { allowedMediaHosts: allowedUploadHosts });
    return { content, protoBytes, sticker, info, bytes };
};
exports.buildSticker = buildSticker;
/**
 * HB-858 addendum 3: a send target is an address in a recorded
 * chat domain with a digit user part (the sender's own binding):
 * a user or channel id is digits, a group id is digits with an
 * optional creator-timestamp pair, and the one named broadcast
 * is `status`. The recorded interop form binds through its own
 * parse. A ghost domain or a non-digit user names no chat the
 * sticker could be delivered to.
 */
const isDigitChatAddress = (value) => {
    const interop = (0, interop_js_1.parseInteropJid)(value);
    if (interop !== undefined) {
        return /^\d+$/.test(interop.user);
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        return false;
    }
    switch ((0, identity_js_1.classifyAddress)(value)) {
        case 'user-pn':
        case 'user-lid':
        case 'newsletter':
            return /^\d+$/.test(parsed.user);
        case 'group':
            return /^\d+(-\d+)?$/.test(parsed.user);
        case 'broadcast':
            return parsed.user === 'status' || /^\d+$/.test(parsed.user);
        default:
            return false;
    }
};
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
    // HB-1004 addendum 130: a throwing send getter is the
    // no-sender verdict, never a raw escape.
    let send;
    try {
        send = sender !== null && sender !== undefined && typeof sender === 'object' ? sender.send : undefined;
    }
    catch {
        send = undefined;
    }
    // fix2401 (HB-975 addendum 118): a sender record or
    // its send function carrying a definitive refusal
    // field states its own failure — refused before the
    // upload lands, the sticker-no-sender verdict an
    // error-only sender already earns.
    if (typeof send !== 'function' || !isLiveCallable(send) || hasDefinitiveRefusal(sender) || hasDefinitiveRefusal(send)) {
        return fail('sticker-no-sender', 'sendSticker requires a sender port with a send() method');
    }
    if (typeof jidInput !== 'string' || jidInput.length === 0 || CONTROL_OR_SPACE.test(jidInput)) {
        return invalid('sendSticker requires the target chat JID as a non-empty string');
    }
    // HB-858 addendum 3: bind the target to a recorded chat
    // domain before anything is built or uploaded — a ghost
    // JID ('abc') used to land the upload and only then earn
    // the sender's address verdict, orphaning the blob. The
    // length cap matches the send path's own identifier bound.
    if (jidInput.length > 256 || !isDigitChatAddress(jidInput)) {
        return invalid('sendSticker requires the target chat JID to name a recorded chat address');
    }
    // Channel parity (D-1768-A): a newsletter target uploads through
    // the newsletter paths; a chat target passes no flag, exactly as
    // on the sound-sticker surface.
    const uploadOptions = (0, identity_js_1.classifyAddress)(jidInput) === 'newsletter' ? { newsletter: true } : undefined;
    // HB-1004 addendum 334: the options resolve exactly
    // once, here — the plain snapshot goes to the build
    // and its portTimeoutMs bounds the send. Resolving
    // again after the upload let a flipping
    // portTimeoutMs getter convict a healthy send (or
    // abort it before it was tried) although the blob
    // had already landed.
    const resolvedOptions = resolveBuildStickerOptions(optionsInput);
    const optionsSnapshot = {
        ...(resolvedOptions.pack !== undefined ? { pack: resolvedOptions.pack } : {}),
        ...(resolvedOptions.isAvatar !== undefined ? { isAvatar: resolvedOptions.isAvatar } : {}),
        ...(resolvedOptions.isLottie !== undefined ? { isLottie: resolvedOptions.isLottie } : {}),
        ...(resolvedOptions.mentions !== undefined ? { mentions: [...resolvedOptions.mentions] } : {}),
        portTimeoutMs: resolvedOptions.portTimeoutMs
    };
    const built = await (0, exports.buildSticker)(upload, bytesInput, optionsSnapshot, uploadOptions);
    // HB-676 addendum 86: a sender-port failure is wrapped
    // like the upload port's — a raw throw (synchronous or
    // rejected) used to escape this surface with no code. A
    // structured port failure keeps its own code.
    // HB-1043 addendum 11: the send await is time-bounded
    // like the upload await.
    try {
        const ack = await awaitPortBounded(() => send.call(sender, jidInput, built.content), resolvedOptions.portTimeoutMs, 'the sticker sender port');
        // HB-676 addendum 171 (fix1865): a false/null ack is
        // the sender's definitive "not sent" verdict — it
        // resolved as landed and orphaned the upload with
        // no signal. It takes the throw path below; a void
        // or object ack stays lawful.
        // HB-676 addendum 209 (fix1995): every other
        // primitive/array ack is the same refusal.
        // fix2136 (HB-676 addendum 255): a definitive-refusal
        // record (acknowledged:false or a non-empty error)
        // too — the built sticker still rides the verdict.
        if (isRefusedAck(ack)) {
            return fail('sticker-send-failed', 'the sticker sender port refused the send', { builtSticker: built });
        }
    }
    catch (error) {
        // HB-676 addendum 146: the verdict carries the
        // built sticker — the build already encrypted
        // and uploaded its blob, so discarding it on a
        // send failure orphaned that blob and a host
        // retry re-uploaded a second copy. The caller
        // retries the send with the carried content,
        // no second upload.
        if (isKernelError(error)) {
            throw new errors_js_1.KernelError(error.code, error.message, { ...error.context, builtSticker: built });
        }
        return fail('sticker-send-failed', 'the sticker sender port failed', {
            reason: (0, errors_js_1.safeErrorMessage)(error),
            builtSticker: built
        });
    }
    return built;
};
exports.sendSticker = sendSticker;
//# sourceMappingURL=sticker.js.map