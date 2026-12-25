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
//
// The WebP chunk surgery and the TIFF/JSON EXIF payload shape are
// shared with the general sticker metadata surface (D-1100-A) and
// live in sticker-exif.ts; this module stamps the one recorded key
// it owns, "sound-sha256", through that machinery.
Object.defineProperty(exports, "__esModule", { value: true });
exports.sendSoundSticker = exports.buildSoundSticker = exports.stampSoundSha256IntoWebP = exports.computeSoundSha256 = exports.SOUND_STICKER_MAX_AUDIO_BYTES = exports.SOUND_STICKER_MAX_STICKER_BYTES = void 0;
const node_crypto_1 = require("node:crypto");
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const interop_js_1 = require("./interop.js");
const media_js_1 = require("./media.js");
const message_proto_js_1 = require("./message-proto.js");
const ogg_opus_js_1 = require("./ogg-opus.js");
const sticker_exif_js_1 = require("./sticker-exif.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`service/${code}`, message, context);
};
const invalid = (message, context) => fail('invalid-request', message, context);
/**
 * HB-729 addendum 24: a typo'd option key (`maxSecond`,
 * `pttt`, `newsleter`) was silently dropped on the
 * sound-sticker surface — keys outside the recorded set
 * refuse at the boundary, the rejectUnknownThemeKeys
 * discipline.
 */
const rejectUnknownSoundKeys = (record, known, what) => {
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
const SOUND_STICKER_OPTION_KEYS = new Set(['seconds', 'ptt', 'maxSeconds', 'mentions', 'portTimeoutMs']);
const SOUND_UPLOAD_OPTION_KEYS = new Set(['newsletter', 'allowedUploadHosts']);
/** HB-1043 addendum 11: default bound on one host-port await on the sound-sticker surface, the MediaService timeout class. */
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
                reject(new errors_js_1.KernelError('service/sound-sticker-port-timeout', `${what} did not settle within ${timeoutMs} ms`, { timeoutMs }));
            }, timeoutMs);
            let started;
            try {
                const answer = start();
                // fix2612: judge the answer carrier before
                // adopting it — a definitive Promise resolves
                // here as the error-only ack its slot already
                // refuses, and its settlement is swallowed so
                // a late rejection cannot orphan. (The upload
                // pair is judged in startUpload, where the raw
                // carrier is still visible.)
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
// fix2137 (HB-676 addendum 256): a record ack carrying a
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
        // fix2400 (HB-957 addendum 25) + fix2401 (HB-975
        // addendum 118): a port function is a record for
        // this judgement too — an upload or send function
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
// fix2611/fix2612 (HB-957 addendum 30 / HB-676 addendum 291):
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
// HB-1018 addendum 25: C0/DEL controls are not whitespace, so a
// /\s/ guard alone let them ride verbatim into locators and JIDs.
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
// HB-982 addendum 11: mentions take the encoder's 256 bound,
// checked before any copy of the caller's array is made.
const MAX_MENTIONS = 256;
// HB-974 addendum 41: the encoder's epoch-seconds ceiling.
const MAX_EPOCH_SECONDS = 4_102_444_800;
// HB-1004 addendum 75: an own 'length' property shadows the
// typed-array length, so empty media could claim bytes (and
// over-cap audio could claim few) at the gate below while the
// copy carried the real length. Read the prototype getter.
const typedArrayLengthGetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'length')?.get;
const trueByteLength = (value) => {
    // HB-1004 addendum 152: the intrinsic getter throws on a
    // Proxy-wrapped view; report -1 so every length gate
    // refuses it structurally instead of escaping raw (the
    // media.ts addendum 144 discipline).
    try {
        return typedArrayLengthGetter === undefined ? value.length : typedArrayLengthGetter.call(value);
    }
    catch {
        return -1;
    }
};
/** Local bounds on the raw media the convenience accepts, matching the recorded sound-sticker limits. */
exports.SOUND_STICKER_MAX_STICKER_BYTES = 5 * 1024 * 1024;
exports.SOUND_STICKER_MAX_AUDIO_BYTES = 16 * 1024 * 1024;
// ---- SHA-256 -------------------------------------------------------------------
/** Hex SHA-256 of the audio bytes — the value stamped into the sticker EXIF and recorded as soundSha256. */
const computeSoundSha256 = (audioBytes) => {
    // HB-1004 addendum 152: a Proxy-wrapped view passes
    // instanceof yet the hash update throws raw on it — an
    // unmeasurable view is refused with this verdict.
    if (!isBytes(audioBytes) || trueByteLength(audioBytes) < 0) {
        return invalid('computeSoundSha256 requires the audio bytes as a Uint8Array');
    }
    // fix2288 (HB-957 addendum 19): audio bytes carrying a
    // definitive refusal field state their own failure — no
    // hash is minted from material declared failed, the
    // same invalid-request verdict an error-only input
    // already earns.
    if (hasDefinitiveRefusal(audioBytes)) {
        return invalid('computeSoundSha256 input carried a definitive refusal');
    }
    return (0, node_crypto_1.createHash)('sha256').update(audioBytes).digest('hex');
};
exports.computeSoundSha256 = computeSoundSha256;
// ---- WebP EXIF stamp -------------------------------------------------------------
/**
 * Writes the "sound-sha256" EXIF into a WebP sticker, through the
 * shared sticker-exif machinery: any existing EXIF chunk is replaced,
 * the VP8X EXIF flag (0x08) is set — a VP8X header is synthesised for
 * plain VP8/VP8L files — and the RIFF size is rebuilt. Stamping is
 * idempotent: stamping an already-stamped sticker with the same hash
 * yields the same bytes, and stamping with a new hash replaces the
 * old EXIF cleanly. Throws a structured 'service/invalid-request'
 * KernelError for a non-WebP input, a hash that is not 64 hex
 * characters, a malformed chunk layout, or a WebP whose canvas size
 * cannot be determined when a VP8X header is needed.
 */
const stampSoundSha256IntoWebP = (webp, soundSha256Hex) => {
    // fix2288 (HB-957 addendum 19): WebP bytes carrying a
    // definitive refusal field take the audio judgement
    // above — no stamp lands on material declared failed.
    if (!isBytes(webp) || hasDefinitiveRefusal(webp) || !(0, sticker_exif_js_1.isWebPBuffer)(webp)) {
        return invalid('sound sticker EXIF can only be written into a WebP image');
    }
    if (typeof soundSha256Hex !== 'string' || !/^[0-9a-f]{64}$/i.test(soundSha256Hex)) {
        return invalid('sound-sha256 must be a hex SHA-256 digest');
    }
    return (0, sticker_exif_js_1.writeWebpExif)(webp, (0, sticker_exif_js_1.buildExifChunkData)({ 'sound-sha256': soundSha256Hex.toLowerCase() }));
};
exports.stampSoundSha256IntoWebP = stampSoundSha256IntoWebP;
const resolveSoundStickerOptions = (input) => {
    if (input === undefined) {
        return { portTimeoutMs: DEFAULT_PORT_TIMEOUT_MS };
    }
    if (!isRecord(input)) {
        return invalid('sound sticker options must be an object when present');
    }
    const record = input;
    rejectUnknownSoundKeys(record, SOUND_STICKER_OPTION_KEYS, 'sound sticker options');
    const resolved = { portTimeoutMs: DEFAULT_PORT_TIMEOUT_MS };
    // HB-1004 addendum 152: the option reads are guarded — a
    // throwing seconds getter escaped raw instead of the
    // structured sound-sticker verdict (the plain sticker
    // surface has read this way since addendum 130).
    const read = (key) => {
        try {
            return record[key];
        }
        catch {
            return invalid(`stickerAudio.${key} could not be read`);
        }
    };
    const seconds = read('seconds');
    if (seconds !== undefined) {
        // HB-974 addenda 6 + 12: seconds rides the encoder's
        // count field, so it takes the count shape here — a
        // fractional value used to be truncated silently by
        // the encoder, and a value past the safe-integer
        // bound failed only after both uploads had landed.
        if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 0) {
            return invalid('stickerAudio.seconds must be a non-negative safe integer');
        }
        resolved.seconds = seconds;
    }
    const ptt = read('ptt');
    if (ptt !== undefined) {
        if (typeof ptt !== 'boolean') {
            return invalid('stickerAudio.ptt must be a boolean');
        }
        resolved.ptt = ptt;
    }
    const maxSeconds = read('maxSeconds');
    if (maxSeconds !== undefined) {
        // HB-974 addendum 12: the cap is compared against the
        // integer seconds above, so it takes the same shape —
        // a fractional cap silently widened or narrowed the
        // comparison the caller configured.
        if (typeof maxSeconds !== 'number' || !Number.isSafeInteger(maxSeconds) || maxSeconds <= 0) {
            return invalid('stickerAudio.maxSeconds must be a positive safe integer');
        }
        resolved.maxSeconds = maxSeconds;
    }
    if (resolved.maxSeconds !== undefined && resolved.seconds !== undefined && resolved.seconds > resolved.maxSeconds) {
        return invalid(`stickerAudio.seconds (${resolved.seconds}) exceeds stickerAudio.maxSeconds (${resolved.maxSeconds})`);
    }
    const mentions = read('mentions');
    if (mentions !== undefined) {
        // fix2400 (HB-957 addendum 25): a mentions list
        // carrying a definitive refusal field states its
        // own failure — its lawful JIDs must not ride
        // into the proto, the invalid-request verdict an
        // error-only list already earns.
        if (!isArrayValue(mentions) || hasDefinitiveRefusal(mentions)) {
            return invalid('stickerAudio.mentions must be an array of JID strings');
        }
        let mentionLength;
        try {
            mentionLength = mentions.length;
        }
        catch {
            return invalid('stickerAudio.mentions could not be read');
        }
        // HB-676 addendum 111: the pinned length is judged
        // before the walk — a length trap answering a
        // non-number read as an empty list and resolved
        // with the mentions silently dropped.
        if (!Number.isSafeInteger(mentionLength) || mentionLength < 0) {
            return invalid('stickerAudio.mentions could not be read');
        }
        if (mentionLength > MAX_MENTIONS * 64) {
            return invalid('stickerAudio.mentions must be an array of JID strings');
        }
        // HB-1004 addendum 31: snapshot before validating, as
        // on the plain sticker surface.
        // HB-982 addendum 63: validation and dedupe run during
        // the walk and the cap counts unique mentions — capping
        // the raw length first refused 257 copies of one mention
        // although the sticker names one. A separate examined
        // budget keeps a lying iterator bounded (HB-974
        // addendum 6: the walk, not a pinned length, is what
        // the cap binds; HB-982 addendum 11: the list is never
        // spread whole).
        const snapshot = [];
        const seenMentions = new Set();
        let examinedMentions = 0;
        try {
            for (const jid of mentions) {
                examinedMentions++;
                if (examinedMentions > MAX_MENTIONS * 64) {
                    return invalid('stickerAudio.mentions must be an array of JID strings');
                }
                // HB-1018 addendum 47: a mention is an identifier —
                // whitespace/control/invisible characters name nobody.
                if (typeof jid !== 'string' || jid.length === 0 || CONTROL_OR_SPACE.test(jid)) {
                    return invalid('stickerAudio.mentions must be an array of JID strings');
                }
                // HB-974 addendum 27: a mention names a user, so
                // it takes the encoder's digit-user binding here
                // — a clean ghost string used to pass this guard,
                // land both uploads, and only then fail in the
                // encoder with a content/* code.
                if (!(0, message_proto_js_1.isDigitUserAddress)(jid)) {
                    return invalid('stickerAudio.mentions entries must be user JIDs');
                }
                if (seenMentions.has(jid)) {
                    continue;
                }
                if (snapshot.length >= MAX_MENTIONS) {
                    return invalid('stickerAudio.mentions must be an array of JID strings');
                }
                seenMentions.add(jid);
                snapshot.push(jid);
            }
            if (examinedMentions !== mentionLength) {
                return invalid('stickerAudio.mentions could not be read');
            }
        }
        catch {
            return invalid('stickerAudio.mentions could not be read');
        }
        resolved.mentions = snapshot;
    }
    resolved.portTimeoutMs = sanitizePortTimeoutMs(read('portTimeoutMs'), 'stickerAudio.portTimeoutMs');
    return resolved;
};
const reqMediaBytes = (value, what, maxBytes) => {
    if (!isBytes(value)) {
        return invalid(`a sound sticker requires ${what} as a non-empty Uint8Array`);
    }
    // HB-1004 addendum 75: judge the intrinsic length (see above) —
    // the copy below carries the real length either way.
    // HB-1004 addendum 152: an unmeasurable (Proxy-wrapped)
    // view reports -1 and is refused here — the copy below
    // used to throw raw on it.
    const length = trueByteLength(value);
    if (length <= 0) {
        return invalid(`a sound sticker requires ${what} as a non-empty Uint8Array`);
    }
    if (length > maxBytes) {
        return invalid(`a sound sticker's ${what} is capped at ${maxBytes} bytes`, { length });
    }
    // HB-1004 addendum 8: return a copy — the sound hash is
    // stamped before the upload await, so uploading the
    // caller's live audio buffer let a mid-upload mutation
    // make the uploaded audio disagree with its stamped hash.
    return new Uint8Array(value);
};
// HB-878 addendum 10: the explicit extra-host path, as on
// the plain sticker surface — plain hostnames, snapshotted
// and lowercased once.
const sanitizeAllowedUploadHosts = (value) => {
    if (value === undefined) {
        return undefined;
    }
    // HB-1004 addendum 166: the shape probe is guarded —
    // Array.isArray itself throws on a revoked proxy. The
    // probed value is pinned into hostList so the length pin
    // and the walk below judge one snapshot.
    let hostList;
    try {
        if (!Array.isArray(value)) {
            return invalid('sound sticker uploadOptions.allowedUploadHosts must be an array of at most 64 hostnames when present');
        }
        hostList = value;
    }
    catch (error) {
        if (isKernelError(error)) {
            throw error;
        }
        return invalid('sound sticker uploadOptions.allowedUploadHosts could not be read');
    }
    // HB-982 addendum 74: validation and dedupe run during the
    // walk and the cap counts unique hostnames, as on the plain
    // sticker surface — a lying iterator walked 200 hosts past
    // the pre-read length cap, and 65 copies of one host were
    // refused although the list names one.
    // fix2400 (HB-957 addendum 25): an allowedUploadHosts
    // list carrying a definitive refusal field states its
    // own failure — its lawful hosts must not widen the
    // upload allowlist, as on the plain sticker surface.
    if (hasDefinitiveRefusal(hostList)) {
        return invalid('sound sticker uploadOptions.allowedUploadHosts carried a definitive refusal');
    }
    let pinnedLength;
    try {
        pinnedLength = hostList.length;
    }
    catch {
        return invalid('sound sticker uploadOptions.allowedUploadHosts could not be read');
    }
    // HB-676 addendum 111: the pinned length is judged
    // before the walk — a length trap answering a
    // non-number read as an empty host list and the
    // named hosts silently vanished.
    if (!Number.isSafeInteger(pinnedLength) || pinnedLength < 0) {
        return invalid('sound sticker uploadOptions.allowedUploadHosts could not be read');
    }
    if (pinnedLength > 64 * 64) {
        return invalid('sound sticker uploadOptions.allowedUploadHosts must be an array of at most 64 hostnames when present');
    }
    const hosts = [];
    const seenHosts = new Set();
    let examinedHosts = 0;
    try {
        for (const entry of hostList) {
            examinedHosts++;
            if (examinedHosts > 64 * 64) {
                return invalid('sound sticker uploadOptions.allowedUploadHosts must be an array of at most 64 hostnames when present');
            }
            if (typeof entry !== 'string' || entry.length === 0 || entry.length > 253 || CONTROL_OR_SPACE.test(entry)) {
                return invalid('sound sticker uploadOptions.allowedUploadHosts entries must be plain hostname strings');
            }
            let parsed;
            try {
                parsed = new URL(`https://${entry}`);
            }
            catch {
                return invalid('sound sticker uploadOptions.allowedUploadHosts entries must be plain hostname strings');
            }
            if (parsed.hostname !== entry.toLowerCase() || parsed.port.length > 0 || parsed.pathname !== '/') {
                return invalid('sound sticker uploadOptions.allowedUploadHosts entries must be plain hostname strings');
            }
            if (seenHosts.has(parsed.hostname)) {
                continue;
            }
            if (hosts.length >= 64) {
                return invalid('sound sticker uploadOptions.allowedUploadHosts must be an array of at most 64 hostnames when present');
            }
            seenHosts.add(parsed.hostname);
            hosts.push(parsed.hostname);
        }
        if (examinedHosts !== pinnedLength) {
            return invalid('sound sticker uploadOptions.allowedUploadHosts could not be read');
        }
    }
    catch (error) {
        if (isKernelError(error)) {
            throw error;
        }
        return invalid('sound sticker uploadOptions.allowedUploadHosts could not be read');
    }
    return hosts;
};
const validateUploadedMedia = (raw, what, allowedUploadHosts, uploadedBytes, mediaType) => {
    if (!isRecord(raw)) {
        return invalid(`the sound sticker upload port must answer a ${what} media descriptor object`);
    }
    // HB-1004 addendum 21: snapshot every field exactly once
    // (byte fields copied), then validate and use the snapshot,
    // as on the plain sticker surface.
    // HB-1004 addendum 152: the descriptor reads are guarded —
    // a throwing url getter escaped raw instead of this
    // verdict (the plain sticker surface has read this way
    // since addendum 130).
    const record = raw;
    const read = (key) => {
        try {
            return record[key];
        }
        catch {
            return invalid(`the sound sticker upload port answered a ${what} descriptor that could not be read`);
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
    // was never stored, as on the plain sticker surface.
    if (hasDefinitiveRefusal(raw) ||
        hasDefinitiveRefusal(fileSha256) ||
        hasDefinitiveRefusal(fileEncSha256) ||
        hasDefinitiveRefusal(mediaKey)) {
        return invalid(`the sound sticker upload port answered a ${what} descriptor carrying a definitive refusal`);
    }
    // HB-1018 addendum 15: whitespace anywhere in the locator
    // is refused, not carried verbatim into the content.
    // HB-974 addendum 27: the locator cap binds here too —
    // an overlong descriptor url used to pass this guard and
    // fail only in the encoder, after both uploads, with a
    // content/* code instead of this verdict.
    if (typeof url !== 'string' || url.length === 0 || url.length > media_js_1.MAX_MEDIA_LOCATOR_LENGTH || CONTROL_OR_SPACE.test(url)) {
        return invalid(`the sound sticker upload port must answer a ${what} descriptor with a non-empty url`);
    }
    // HB-974 addendum 5: the byte fields take the encoder's
    // exact 32-byte shape here, as on the plain sticker
    // surface — a short hash or key used to pass after both
    // uploads had landed, then fail in the encoder with a
    // content/* code instead of this verdict.
    // HB-1004 addendum 152: the gate reads the intrinsic
    // length — a Proxy-wrapped 1-byte hash claiming 32 passed
    // the ordinary length read, then threw raw from the copy
    // below. An unmeasurable view reports -1 and is refused
    // here, before any copy.
    if (!isBytes(fileSha256) || trueByteLength(fileSha256) !== 32) {
        return invalid(`the sound sticker upload port must answer a ${what} descriptor with 32-byte fileSha256 bytes`);
    }
    const descriptor = {
        url,
        fileSha256: new Uint8Array(fileSha256)
    };
    // HB-957 addendum 2: the descriptor hash is verified
    // against the bytes actually handed to the port, as on
    // the plain sticker surface — the shape check alone
    // let a port answer another blob's hash and the proto
    // went out carrying it.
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
        return invalid(`the sound sticker upload port answered a ${what} descriptor whose fileSha256 does not match the uploaded bytes`);
    }
    if (fileEncSha256 !== undefined) {
        if (!isBytes(fileEncSha256) || trueByteLength(fileEncSha256) !== 32) {
            return invalid(`the sound sticker upload port answered a ${what} descriptor with a fileEncSha256 that is not 32 bytes`);
        }
        descriptor.fileEncSha256 = new Uint8Array(fileEncSha256);
    }
    if (mediaKey !== undefined) {
        if (!isBytes(mediaKey) || trueByteLength(mediaKey) !== 32) {
            return invalid(`the sound sticker upload port answered a ${what} descriptor with a mediaKey that is not 32 bytes`);
        }
        descriptor.mediaKey = new Uint8Array(mediaKey);
    }
    // HB-1018 addendum 86: the encoder refuses media with
    // neither a media key nor the plaintext hash pair
    // (fileEncSha256 equalling fileSha256). That verdict
    // belongs here, with the other encoder-shape checks
    // (HB-974 addendum 5), as on the plain sticker
    // surface — a descriptor carrying neither used to
    // pass this guard after both uploads had landed and
    // fail in the encoder with a content/* code instead
    // of this verdict.
    const plaintextPair = descriptor.fileEncSha256 !== undefined &&
        descriptor.fileEncSha256.every((byte, index) => byte === descriptor.fileSha256[index]);
    if (descriptor.mediaKey === undefined && !plaintextPair) {
        return invalid(`the sound sticker upload port answered a ${what} descriptor with neither a mediaKey nor the plaintext hash pair`);
    }
    // HB-957 addendum 4: with a media key present the
    // encrypted hash is exactly derivable under the
    // upload's media type (sticker→Image, audio/ptt→
    // Audio) — verify it instead of trusting its shape,
    // as on the plain sticker surface.
    if (descriptor.mediaKey !== undefined && descriptor.fileEncSha256 !== undefined) {
        const expectedEncSha256 = (0, media_js_1.computeMediaEncSha256)(descriptor.mediaKey, mediaType, uploadedBytes);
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
            return invalid(`the sound sticker upload port answered a ${what} descriptor whose fileEncSha256 does not match the uploaded bytes under its mediaKey`);
        }
    }
    if (directPath !== undefined) {
        // HB-1021: same locator rule as the downloader.
        // HB-878 addendum 34 (fix1674): that rule is the
        // server-issued domain — the plain predicate refused
        // the auth-query locator the uploads themselves
        // return, after both had landed. The normalised
        // form is what the descriptor carries.
        const normalizedDirectPath = (0, media_js_1.normalizeServerIssuedDirectPath)(directPath);
        if (normalizedDirectPath === undefined) {
            return invalid(`the sound sticker upload port answered a ${what} descriptor with a malformed directPath`);
        }
        descriptor.directPath = normalizedDirectPath;
    }
    // HB-878 addendum 10: the url is bound like every other
    // locator this tree embeds into protos, as on the plain
    // sticker surface — https only, no embedded userinfo or
    // explicit port, and pathname equal to the directPath
    // it rides beside.
    // HB-974 addendum 28: the host binding matches the
    // encoder in every case — a directPath beside the url
    // used to free a custom host here while the encoder
    // still refused it, so the build failed with a
    // content/* code only after both uploads had landed. A
    // custom host passes only when the caller named it in
    // allowedUploadHosts.
    let parsedUrl;
    try {
        parsedUrl = new URL(url);
    }
    catch {
        return invalid(`the sound sticker upload port answered a ${what} descriptor with a malformed url`);
    }
    if (parsedUrl.protocol !== 'https:' || parsedUrl.port.length > 0 || parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
        return invalid(`the sound sticker upload port answered a ${what} descriptor with a url that is not a plain https media url`);
    }
    // HB-974 addendum 37: the pathname is judged on its
    // own, as on the plain sticker surface — a root or
    // empty-segment pathname passed here when no
    // directPath rode along, and the encoder refused it
    // only after both uploads had landed.
    if (!(0, media_js_1.isValidMediaDirectPath)(parsedUrl.pathname)) {
        return invalid(`the sound sticker upload port answered a ${what} descriptor with a url carrying no usable direct path`);
    }
    // HB-878 addendum 34 (fix1674): agreement reads the
    // normalised directPath's pathname — the raw comparison
    // could never match a query-carrying directPath.
    if (descriptor.directPath !== undefined) {
        const directPathname = descriptor.directPath.includes('?')
            ? descriptor.directPath.slice(0, descriptor.directPath.indexOf('?'))
            : descriptor.directPath;
        if (parsedUrl.pathname !== directPathname) {
            return invalid(`the sound sticker upload port answered a ${what} descriptor whose url path disagrees with its directPath`);
        }
    }
    if (!(0, media_js_1.isAllowedMediaHost)(parsedUrl.hostname) && !(allowedUploadHosts ?? []).includes(parsedUrl.hostname)) {
        return invalid(`the sound sticker upload port answered a ${what} descriptor with a url outside the media host allowlist`);
    }
    // HB-878 addendum 26: a caller-allowed url standing
    // alone encodes a proto the parse cannot relay, so
    // the encoder refuses it without its directPath. A
    // url-only descriptor on a caller-named host derives
    // that directPath from the pathname judged above —
    // the same derivation the media upload response
    // takes (HB-878 addendum 9) — instead of passing
    // this guard and failing in the encoder after both
    // uploads had landed.
    if (!(0, media_js_1.isAllowedMediaHost)(parsedUrl.hostname) && descriptor.directPath === undefined) {
        // HB-878 addendum 34 (fix1674): the derivation keeps
        // the url's search — a pathname-only directPath
        // loses the auth query the host demands.
        descriptor.directPath = (0, media_js_1.normalizeServerIssuedDirectPath)(`${parsedUrl.pathname}${parsedUrl.search}`) ?? parsedUrl.pathname;
    }
    if (mediaKeyTimestamp !== undefined) {
        // HB-974 addendum 5: the timestamp takes the encoder's
        // count shape (a non-negative safe integer), as on
        // the plain sticker surface.
        // HB-974 addendum 41: the guard takes the encoder's
        // whole domain, ceiling included, as on the plain
        // sticker surface.
        if (typeof mediaKeyTimestamp !== 'number' ||
            !Number.isSafeInteger(mediaKeyTimestamp) ||
            mediaKeyTimestamp < 0 ||
            mediaKeyTimestamp > MAX_EPOCH_SECONDS) {
            return invalid(`the sound sticker upload port answered a ${what} descriptor with an invalid mediaKeyTimestamp`);
        }
        descriptor.mediaKeyTimestamp = mediaKeyTimestamp;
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
    // fix2400 (HB-957 addendum 25): an upload port
    // carrying a definitive refusal field states its own
    // failure — nothing uploads through it, the
    // sound-sticker-no-upload verdict an error-only port
    // already earns.
    if (typeof upload !== 'function' || !isLiveCallable(upload) || hasDefinitiveRefusal(upload)) {
        return fail('sound-sticker-no-upload', 'buildSoundSticker requires an upload port function');
    }
    const options = resolveSoundStickerOptions(optionsInput);
    // HB-975 addendum 31: validate uploadOptions and hand the
    // port a snapshot instead of the caller's live value.
    if (uploadOptions !== undefined && !isRecord(uploadOptions)) {
        return invalid('sound sticker uploadOptions must be an object when present');
    }
    if (uploadOptions !== undefined) {
        rejectUnknownSoundKeys(uploadOptions, SOUND_UPLOAD_OPTION_KEYS, 'sound sticker uploadOptions');
    }
    // HB-1004 addendum 166: the uploadOptions reads are
    // guarded like the build options above — a throwing
    // newsletter/allowedUploadHosts getter escaped raw
    // instead of the structured sound-sticker verdict.
    let uploadNewsletter;
    let allowedUploadHostsInput;
    try {
        uploadNewsletter = uploadOptions?.newsletter;
        allowedUploadHostsInput = uploadOptions?.allowedUploadHosts;
    }
    catch {
        return invalid('sound sticker uploadOptions could not be read');
    }
    if (uploadNewsletter !== undefined && typeof uploadNewsletter !== 'boolean') {
        return invalid('sound sticker uploadOptions.newsletter must be a boolean when present');
    }
    const allowedUploadHosts = sanitizeAllowedUploadHosts(allowedUploadHostsInput);
    const uploadOptionsSnapshot = uploadOptions === undefined
        ? undefined
        : {
            ...(uploadNewsletter !== undefined ? { newsletter: uploadNewsletter } : {}),
            ...(allowedUploadHosts !== undefined ? { allowedUploadHosts: [...allowedUploadHosts] } : {})
        };
    const stickerBytes = reqMediaBytes(stickerInput, 'sticker', exports.SOUND_STICKER_MAX_STICKER_BYTES);
    const audioBytes = reqMediaBytes(audioInput, 'audio', exports.SOUND_STICKER_MAX_AUDIO_BYTES);
    if (!(0, sticker_exif_js_1.isWebPBuffer)(stickerBytes)) {
        return invalid('stickerAudio.sticker must be a WebP image (the sound-sha256 EXIF is written into the WebP)');
    }
    // HB-1041: probe the sticker's own bytes for its canvas
    // and animation facts, as the plain sticker surface
    // does — the animation flag used to be stamped true
    // unconditionally and the canvas never stamped at all,
    // so every static sound sticker encoded a false
    // animation claim with no dimensions.
    const stickerCanvas = (0, sticker_exif_js_1.webpCanvasSize)(stickerBytes);
    if (!stickerCanvas || stickerCanvas.width < 1 || stickerCanvas.height < 1) {
        return invalid('stickerAudio.sticker WebP canvas size could not be determined');
    }
    const stickerIsAnimated = (0, sticker_exif_js_1.webpIsAnimated)(stickerBytes);
    // HB-1041 addendum 2: the audio is probed like the
    // sticker — the mimetype below claims Ogg/Opus and
    // the seconds field claims a duration, and both used
    // to be stamped onto unexamined bytes (any garbage
    // uploaded as 'audio/ogg; codecs=opus' with a
    // caller-invented 9999-second duration). The bytes
    // must parse as a complete Ogg/Opus stream, a
    // caller-claimed duration may not exceed the probed
    // one, and the stamped duration is the probed one
    // when the caller claims none.
    const audioSamples = (0, ogg_opus_js_1.oggOpusDurationSamples)(audioBytes);
    if (audioSamples === undefined) {
        return invalid('stickerAudio.audio must be a complete Ogg/Opus stream');
    }
    const probedSeconds = Math.ceil(audioSamples / 48000);
    if (options.seconds !== undefined && options.seconds > probedSeconds) {
        return invalid('stickerAudio.seconds exceeds the duration of the supplied audio');
    }
    // HB-1041 addendum 6: a positive claim below the probed
    // duration stamps a false duration just as an over-claim
    // does — the probed sample count is exact, so the only
    // honest claims are its rounding band. A zero claim keeps
    // the addendum-4 reading (it takes the probed duration).
    if (options.seconds !== undefined && options.seconds > 0 && options.seconds < Math.floor(audioSamples / 48000)) {
        return invalid('stickerAudio.seconds is below the duration of the supplied audio');
    }
    // HB-1041 addendum 4: maxSeconds caps the audio duration
    // itself, so it binds the probed duration — comparing it
    // only against an explicit claim let a 2-second audio
    // build under maxSeconds:1 with seconds:2 stamped.
    if (options.maxSeconds !== undefined && probedSeconds > options.maxSeconds) {
        return invalid(`stickerAudio audio duration (${probedSeconds}s) exceeds stickerAudio.maxSeconds (${options.maxSeconds})`);
    }
    // HB-1041 addendum 4: an explicit seconds:0 claims no
    // duration for audio that plainly has one — it takes
    // the probed duration like an absent claim, instead of
    // stamping the false 0 the no-claim floor exists to
    // avoid.
    const resolvedSeconds = options.seconds !== undefined && options.seconds > 0 ? options.seconds : Math.max(1, probedSeconds);
    const soundSha256 = (0, exports.computeSoundSha256)(audioBytes);
    const stampedSticker = (0, exports.stampSoundSha256IntoWebP)(stickerBytes, soundSha256);
    // HB-807 add. 1: the cap is re-checked AFTER the stamp —
    // reqMediaBytes only saw the source bytes, and the stamp adds
    // a fixed 136 bytes (VP8X header + EXIF chunk) when the source
    // carries neither, so an input within 136 bytes of the cap
    // was uploaded over it. Mirrors buildSticker's recheck.
    if (stampedSticker.length > exports.SOUND_STICKER_MAX_STICKER_BYTES) {
        return invalid(`a sound sticker is capped at ${exports.SOUND_STICKER_MAX_STICKER_BYTES} bytes`, { length: stampedSticker.length });
    }
    // HB-676 addendum 20: each upload start is wrapped so a
    // SYNCHRONOUS throw from the port becomes a rejection before
    // Promise.all is constructed — evaluating the argument array
    // bare meant a sync throw from the second upload left the
    // first upload's promise with no handler anywhere, and its
    // late rejection became an unhandled rejection. Adopting the
    // return with Promise.resolve also covers a port that answers
    // a plain value instead of a promise.
    const startUpload = (start) => {
        try {
            const answer = start();
            // fix2611: judge the upload answer carrier
            // before adopting it — a definitive Promise
            // becomes the error-only descriptor
            // validateUploadedMedia already refuses, and
            // its settlement is swallowed so a late
            // rejection cannot orphan. The sibling upload
            // still settles and rides the verdict as before.
            if (isDefinitiveThenableAnswer(answer)) {
                void (0, thenable_js_1.adoptThenable)(answer).then(() => undefined, () => undefined);
                return Promise.resolve({ error: 'the sound sticker upload port answered a definitive refusal' });
            }
            return (0, thenable_js_1.adoptThenable)(answer);
        }
        catch (error) {
            return Promise.reject(error);
        }
    };
    // HB-1004 addendum 167: each upload hands the port its
    // own copy, as the plain sticker surface does — the
    // sound hash is stamped from audioBytes before the
    // upload, so a port mutating the live buffer made the
    // uploaded audio disagree with its stamped hash while
    // the build still succeeded.
    // HB-1043 addendum 11: each upload await is
    // time-bounded — one never-settling upload hung
    // the pair (and the caller) forever.
    // HB-676 addendum 161 (fix1695): both uploads settle
    // before either verdict is taken — Promise.all
    // rejected on the first failure and discarded the
    // sibling descriptor that had already landed, so a
    // host retry re-uploaded both blobs and orphaned
    // the first. A descriptor that landed and validates
    // rides the failure's context (uploadedSticker /
    // uploadedAudio, the builtSticker/packDirectPath
    // carry), so the retry reuses it instead of
    // uploading the same bytes again. The same carry
    // covers a landed pair whose one descriptor fails
    // validation.
    const settled = await Promise.allSettled([
        awaitPortBounded(() => startUpload(() => upload(new Uint8Array(stampedSticker), 'sticker', uploadOptionsSnapshot)), options.portTimeoutMs, 'the sound sticker upload port'),
        awaitPortBounded(() => startUpload(() => upload(new Uint8Array(audioBytes), options.ptt === true ? 'ptt' : 'audio', uploadOptionsSnapshot)), options.portTimeoutMs, 'the sound sticker upload port')
    ]);
    let stickerUpload;
    let audioUpload;
    let stickerError;
    let audioError;
    if (settled[0]?.status === 'fulfilled') {
        try {
            stickerUpload = validateUploadedMedia(settled[0].value, 'sticker', allowedUploadHosts, stampedSticker, 'sticker');
        }
        catch (error) {
            stickerError = error;
        }
    }
    else {
        stickerError = settled[0]?.status === 'rejected' ? settled[0].reason : undefined;
    }
    if (settled[1]?.status === 'fulfilled') {
        try {
            audioUpload = validateUploadedMedia(settled[1].value, 'audio', allowedUploadHosts, audioBytes, options.ptt === true ? 'ptt' : 'audio');
        }
        catch (error) {
            audioError = error;
        }
    }
    else {
        audioError = settled[1]?.status === 'rejected' ? settled[1].reason : undefined;
    }
    if (stickerUpload === undefined || audioUpload === undefined) {
        const carry = {
            ...(stickerUpload !== undefined ? { uploadedSticker: stickerUpload } : {}),
            ...(audioUpload !== undefined ? { uploadedAudio: audioUpload } : {})
        };
        const primary = stickerError ?? audioError;
        if (isKernelError(primary) && primary.code === 'service/sound-sticker-port-timeout') {
            throw new errors_js_1.KernelError(primary.code, primary.message, { ...primary.context, ...carry });
        }
        if (isKernelError(primary)) {
            throw new errors_js_1.KernelError(primary.code, primary.message, { ...primary.context, ...carry });
        }
        return fail('sound-sticker-upload-failed', 'the sound sticker upload port failed', {
            reason: (0, errors_js_1.safeErrorMessage)(primary),
            ...carry
        });
    }
    const sticker = {
        url: stickerUpload.url,
        mimetype: 'image/webp',
        fileSha256: stickerUpload.fileSha256,
        ...(stickerUpload.fileEncSha256 !== undefined ? { fileEncSha256: stickerUpload.fileEncSha256 } : {}),
        ...(stickerUpload.mediaKey !== undefined ? { mediaKey: stickerUpload.mediaKey } : {}),
        ...(stickerUpload.directPath !== undefined ? { directPath: stickerUpload.directPath } : {}),
        fileLength: stampedSticker.length,
        ...(stickerUpload.mediaKeyTimestamp !== undefined ? { mediaKeyTimestamp: stickerUpload.mediaKeyTimestamp } : {}),
        // HB-1041: the canvas and animation facts probed from
        // the sticker bytes above — the animation flag rides
        // only when the bytes carry it, exactly as the plain
        // sticker surface stamps it.
        width: stickerCanvas.width,
        height: stickerCanvas.height,
        ...(stickerIsAnimated ? { isAnimated: true } : {})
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
        seconds: resolvedSeconds,
        ...(options.ptt !== undefined ? { ptt: options.ptt } : {})
    };
    // HB-1004 addendum 50: content carries its own sticker/audio
    // copies — mutating the returned objects must not rewrite the
    // content the proto bytes were built from.
    // HB-1004 addendum 190: the byte fields are copied too, as on
    // the plain sticker surface — the spreads alone shared the
    // hash/key arrays between the returned objects and content.
    const stickerAudio = {
        sticker: {
            ...sticker,
            fileSha256: (0, safe_render_js_1.copyIntrinsicBytes)(stickerUpload.fileSha256),
            ...(sticker.fileEncSha256 !== undefined ? { fileEncSha256: (0, safe_render_js_1.copyIntrinsicBytes)(sticker.fileEncSha256) } : {}),
            ...(sticker.mediaKey !== undefined ? { mediaKey: (0, safe_render_js_1.copyIntrinsicBytes)(sticker.mediaKey) } : {})
        },
        audio: {
            ...audio,
            fileSha256: (0, safe_render_js_1.copyIntrinsicBytes)(audioUpload.fileSha256),
            ...(audio.fileEncSha256 !== undefined ? { fileEncSha256: (0, safe_render_js_1.copyIntrinsicBytes)(audio.fileEncSha256) } : {}),
            ...(audio.mediaKey !== undefined ? { mediaKey: (0, safe_render_js_1.copyIntrinsicBytes)(audio.mediaKey) } : {})
        },
        soundSha256,
        ...(options.mentions !== undefined && options.mentions.length > 0 ? { mentions: [...options.mentions] } : {})
    };
    const content = { stickerAudio };
    const protoBytes = (0, message_proto_js_1.buildMessageProto)(content, allowedUploadHosts === undefined ? {} : { allowedMediaHosts: allowedUploadHosts });
    return { content, protoBytes, soundSha256, sticker, audio };
};
exports.buildSoundSticker = buildSoundSticker;
/**
 * HB-858 addendum 3: a send target is an address in a recorded
 * chat domain with a digit user part (the sender's own binding),
 * as on the plain sticker surface: a user or channel id is
 * digits, a group id is digits with an optional
 * creator-timestamp pair, and the one named broadcast is
 * `status`. The recorded interop form binds through its own
 * parse.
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
 * Convenience sender mirroring the recorded sendSoundSticker surface:
 * builds the sound sticker through buildSoundSticker and delivers it
 * through the sender port's normal content path.
 */
const sendSoundSticker = async (sender, jidInput, stickerInput, audioInput, upload, optionsInput) => {
    // HB-1004 addendum 61: pin sender.send exactly once —
    // validating it and re-reading it for the call let a getter
    // flip to an unvalidated function (or throw raw).
    // HB-1004 addendum 152: a throwing send getter is the
    // no-sender verdict, never a raw escape (the plain sticker
    // surface has read this way since addendum 130).
    let send;
    try {
        send = sender !== null && sender !== undefined && typeof sender === 'object' ? sender.send : undefined;
    }
    catch {
        send = undefined;
    }
    // fix2401 (HB-975 addendum 118): a sender record or
    // its send function carrying a definitive refusal
    // field states its own failure — refused before any
    // upload lands, the sound-sticker-no-sender verdict
    // an error-only sender already earns.
    if (typeof send !== 'function' || !isLiveCallable(send) || hasDefinitiveRefusal(sender) || hasDefinitiveRefusal(send)) {
        return fail('sound-sticker-no-sender', 'sendSoundSticker requires a sender port with a send() method');
    }
    if (typeof jidInput !== 'string' || jidInput.length === 0 || CONTROL_OR_SPACE.test(jidInput)) {
        return invalid('sendSoundSticker requires the target chat JID as a non-empty string');
    }
    // HB-858 addendum 3: bind the target to a recorded chat
    // domain before anything is built or uploaded — a ghost
    // JID used to land both uploads and only then earn the
    // sender's address verdict, orphaning the blobs. The
    // length cap matches the send path's own identifier bound.
    if (jidInput.length > 256 || !isDigitChatAddress(jidInput)) {
        return invalid('sendSoundSticker requires the target chat JID to name a recorded chat address');
    }
    // Channel parity (D-1768-A): a newsletter target uploads both
    // media through the newsletter paths; a chat target passes no
    // flag, exactly as before.
    const uploadOptions = (0, identity_js_1.classifyAddress)(jidInput) === 'newsletter' ? { newsletter: true } : undefined;
    // HB-1004 addendum 334: the options resolve exactly
    // once, here — the plain snapshot goes to the build
    // and its portTimeoutMs bounds the send, as on the
    // plain sticker surface. Resolving again after the
    // uploads let a flipping portTimeoutMs getter
    // convict a healthy send (or abort it before it
    // was tried) although both blobs had landed.
    const resolvedOptions = resolveSoundStickerOptions(optionsInput);
    const optionsSnapshot = {
        ...(resolvedOptions.seconds !== undefined ? { seconds: resolvedOptions.seconds } : {}),
        ...(resolvedOptions.ptt !== undefined ? { ptt: resolvedOptions.ptt } : {}),
        ...(resolvedOptions.maxSeconds !== undefined ? { maxSeconds: resolvedOptions.maxSeconds } : {}),
        ...(resolvedOptions.mentions !== undefined ? { mentions: [...resolvedOptions.mentions] } : {}),
        portTimeoutMs: resolvedOptions.portTimeoutMs
    };
    const built = await (0, exports.buildSoundSticker)(upload, stickerInput, audioInput, optionsSnapshot, uploadOptions);
    // HB-676 addendum 86: a sender-port failure is wrapped
    // like the upload port's — a raw throw (synchronous or
    // rejected) used to escape this surface with no code. A
    // structured port failure keeps its own code.
    // HB-1043 addendum 11: the send await is time-bounded
    // like the upload awaits.
    try {
        const ack = await awaitPortBounded(() => send.call(sender, jidInput, built.content), resolvedOptions.portTimeoutMs, 'the sound sticker sender port');
        // HB-676 addendum 172 (fix1866): a false/null ack is
        // the sender's definitive "not sent" verdict — it
        // resolved as landed and orphaned both uploads. It
        // takes the throw path below; a void or object ack
        // stays lawful.
        // HB-676 addendum 210 (fix1996): every other
        // primitive/array ack is the same refusal.
        // fix2137 (HB-676 addendum 256): a definitive-refusal
        // record (acknowledged:false or a non-empty error)
        // too — both uploads still ride the verdict.
        if (isRefusedAck(ack)) {
            return fail('sound-sticker-send-failed', 'the sound sticker sender port refused the send', { builtSoundSticker: built });
        }
    }
    catch (error) {
        // HB-676 addendum 146: the verdict carries the
        // built sound sticker — the build already
        // encrypted and uploaded both blobs, so
        // discarding it on a send failure orphaned
        // them and a host retry re-uploaded second
        // copies. The caller retries the send with
        // the carried content, no second upload.
        if (isKernelError(error)) {
            throw new errors_js_1.KernelError(error.code, error.message, { ...error.context, builtSoundSticker: built });
        }
        return fail('sound-sticker-send-failed', 'the sound sticker sender port failed', {
            reason: (0, errors_js_1.safeErrorMessage)(error),
            builtSoundSticker: built
        });
    }
    return built;
};
exports.sendSoundSticker = sendSoundSticker;
//# sourceMappingURL=sound-sticker.js.map