"use strict";
// Photo / sticker reactions (D-1487-F) — LOCAL surface.
//
// Recorded facts this module implements (spec fragment
// spec/catalog-fragments/p2-runtime.md, entry F, written before this
// code; sourced from the recorded surface description):
// - sendStickerReaction(key, stickers, { count, delayMs }) puts up to
//   30 sticker or photo reactions on one message;
// - every distinct sticker is uploaded once and reused for 6 hours;
// - an animated webp is detected on its own;
// - the emoji tap shortcut: an emoji on a message triggers the photo
//   reactions for that message; removed reactions, reactions older
//   than 60 seconds and taps inside the cooldown are ignored; by
//   default only the linked account's own emoji triggers it.
//
// NOT recorded, and therefore NOT invented here: a dedicated
// sticker-reaction stanza shape (reactions are sent as ordinary
// sticker messages through the caller's send port), and the
// photo/GIF/video-to-webp conversion pipeline (it needs external
// converters this tree does not record). Conversion runs only
// through a caller-injected converter port; without one, non-webp
// input is refused with
// 'runtime/photo-reaction-conversion-unavailable'.
//
// All state lives in class instances (no module singleton). The
// upload cache is a BoundedMap with the recorded 6-hour TTL.
Object.defineProperty(exports, "__esModule", { value: true });
exports.ReactionTapWatcher = exports.PhotoReactions = exports.isAnimatedWebp = exports.isWebp = exports.REACTION_TAP_MAX_AGE_MS = exports.PHOTO_REACTION_CACHE_TTL_MS = exports.MAX_PHOTO_REACTIONS = void 0;
const node_crypto_1 = require("node:crypto");
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const bounded_map_js_1 = require("../store/bounded-map.js");
const interop_js_1 = require("./interop.js");
const media_js_1 = require("./media.js");
const message_proto_js_1 = require("./message-proto.js");
const sticker_exif_js_1 = require("./sticker-exif.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`runtime/${code}`, message, context);
};
/**
 * HB-729 addendum 24: a typo'd option key (`counts`,
 * `delayMS`) was silently dropped on the photo-reaction
 * surfaces — keys outside the recorded set refuse at
 * the boundary, the rejectUnknownThemeKeys discipline.
 */
const rejectUnknownPhotoKeys = (record, known, what) => {
    let keys = [];
    try {
        keys = Object.keys(record);
    }
    catch {
        fail('photo-reaction-invalid-options', `${what} could not be read (an accessor threw)`);
    }
    for (const key of keys) {
        if (!known.has(key)) {
            // HB-982 addendum 180: the unrecognised key
            // echoes capped at 512 well-formed code
            // units, in the message and the context.
            const echoedKey = (0, safe_render_js_1.sliceWellFormed)(key, 512);
            fail('photo-reaction-invalid-options', `${what} received an unrecognised key: ${echoedKey}`, { key: echoedKey });
        }
    }
};
const PHOTO_REACTIONS_OPTION_KEYS = new Set(['upload', 'send', 'convertToSticker', 'sleep', 'now', 'portTimeoutMs']);
const STICKER_REACTION_OPTION_KEYS = new Set(['count', 'delayMs']);
/** HB-1043 addendum 11: default bound on one host-port await on the photo-reaction surface, the MediaService timeout class. */
const DEFAULT_PORT_TIMEOUT_MS = 120_000;
const MAX_PORT_TIMEOUT_MS = 2_147_483_647;
const sanitizePortTimeoutMs = (value) => {
    if (value === undefined) {
        return DEFAULT_PORT_TIMEOUT_MS;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        fail('photo-reaction-invalid-options', 'portTimeoutMs must be a finite positive number of milliseconds');
    }
    return Math.max(1, Math.min(MAX_PORT_TIMEOUT_MS, Math.round(value)));
};
/** Recorded cap: at most 30 distinct reactions on one message. */
exports.MAX_PHOTO_REACTIONS = 30;
/** HB-982 addendum 25: ceiling on sticker list entries examined per call, duplicates included. */
const MAX_STICKER_REACTION_INPUT = 1024;
/** Recorded upload reuse window: 6 hours. */
exports.PHOTO_REACTION_CACHE_TTL_MS = 6 * 60 * 60 * 1_000;
/** Recorded tap freshness window: reactions older than 60 seconds are ignored. */
exports.REACTION_TAP_MAX_AGE_MS = 60_000;
// HB-974 addendum 40: the epoch-ms domain the media clocks share.
const MAX_EPOCH_MS = 4_102_444_800_000;
const MAX_UPLOAD_CACHE_ENTRIES = 500;
const MAX_COOLDOWN_ENTRIES = 1_000;
const MAX_DELAY_MS = 60_000;
// HB-982 addendum 95: one photo sticker carries the same
// 5 MiB byte ceiling the sticker surfaces enforce — the
// reaction path uploaded unbounded bytes.
const MAX_PHOTO_STICKER_BYTES = 5 * 1024 * 1024;
// HB-831 addendum 2: a tap stamped far in the future is
// as unusable as a stale one — the age check only ever
// looked backwards, so a future tap stayed "fresh" until
// its stamp aged past the window.
const REACTION_TAP_MAX_FUTURE_SKEW_MS = 60_000;
// HB-974 addendum 3 + HB-1018 addendum 25: whitespace or C0/DEL
// control anywhere in an identifier/locator is refused — padded
// values used to be sent verbatim and cached for the reuse window.
// HB-1018 addendum 68: a lone surrogate in a key part is not
// an identifier either — it keyed the reaction verbatim.
// HB-858 addendum 4: the set is the full invisible set the
// sibling sticker surfaces refuse — C1 controls, bidi
// overrides, and zero-width characters rode a target chat
// verbatim through the narrower local set.
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
// HB-858 addendum 27: the tap-emoji domain is not the
// identifier domain — ZWNJ (U+200C) and ZWJ (U+200D) are
// legitimate emoji joiners (family, rainbow-flag and
// technologist sequences), the class HB-1018 addendum 74
// already admits on the reaction surfaces. The identifier
// set above refused them, so a ZWJ tap never fired. The
// emoji set keeps every other control refusal.
const EMOJI_CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b\u200e-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
// HB-676 addendum 45: an unsubscribe typed () => void may still be
// async — discarding its promise orphaned the rejection, and a
// foreign then() may itself return a rejected promise. Settle the
// result and isolate whatever then() returns (the settleThenable
// pattern); synchronous failures stay isolated by the callers.
// HB-1004 addendum 175: reading .then is itself a host
// read — a throwing then getter (or a revoked proxy)
// escaped as a raw throw wherever the value was judged a
// thenable. The read is guarded once, here.
const tryReadThen = (value) => {
    try {
        return { ok: true, then: value.then };
    }
    catch {
        return { ok: false, then: undefined };
    }
};
// HB-1004 addenda 212/217/234/235/236: the shape probes
// themselves throw on a revoked proxy — a value that cannot
// answer its own shape is simply not that shape, so the
// caller's structured verdict speaks instead of the raw
// TypeError.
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
// fix2140 (HB-676 addendum 259): a record ack carrying a
// definitive refusal field — acknowledged:false or a
// present, non-empty error — is the same "not sent" verdict
// false/null already were; only a void ack or a record
// without those fields is lawful. A throwing accessor is
// unreadable, hence refused, never a raw escape.
const isRefusedAck = (ack) => {
    if (ack === undefined) {
        return false;
    }
    try {
        if (typeof ack !== 'object' || ack === null || isArrayValue(ack)) {
            return true;
        }
        const record = ack;
        if (record['acknowledged'] === false) {
            return true;
        }
        const error = record['error'];
        return Boolean(error) && !(Array.isArray(error) && error.length === 0);
    }
    catch {
        return true;
    }
};
// fix2235 (HB-957 addendum 17): the same definitive
// judgement for byte material, including the errors
// envelope — WebP bytes carrying acknowledged:false or a
// present, non-empty error/errors state their own
// failure, so lawful container bytes beside it must not
// classify as a WebP. A throwing accessor is unreadable,
// hence refused, never a raw escape.
const hasDefinitiveRefusal = (value) => {
    try {
        // fix2291 (HB-975 addendum 101): a port function is a
        // record for this judgement too — an upload/send/
        // convert/sleep/now function carrying the field
        // states its own failure exactly as bytes do.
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
// HB-1004 addenda 218/235 + HB-899 addendum 12: typeof answers
// 'function' for a revoked callable, yet every call throws — a
// dead port or unsubscribe handle must fail its verdict at
// construction/resolution, not at first use.
const isLiveCallable = (value) => {
    try {
        Object.getPrototypeOf(value);
        return true;
    }
    catch {
        return false;
    }
};
const isThenableValue = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    const read = tryReadThen(value);
    return read.ok && typeof read.then === 'function';
};
// fix2617-fix2620 (HB-957 addenda 35/36, HB-676
// addenda 292/293): the answer carrier itself takes
// the definitive judgement before adoption sheds its
// fields — a lawful value inside a Promise/thenable
// carrying a definitive refusal field is the port
// stating its own failure, so the slot verdict below
// must not read the value as success. A plain
// (non-thenable) definitive value keeps the downstream
// judgement it already had; only the carrier needs
// judging here. A throwing `then` getter beside
// definitive fields is unreadable, hence definitive.
const isDefinitiveThenableAnswer = (value) => {
    if (!hasDefinitiveRefusal(value)) {
        return false;
    }
    const read = tryReadThen(value);
    return !read.ok || typeof read.then === 'function';
};
// A refused carrier's settlement is swallowed so a
// late rejection cannot orphan behind the verdict.
const swallowAnswerSettlement = (value) => {
    void (0, thenable_js_1.adoptThenable)(value).then(() => undefined, () => undefined);
};
const isolateUnsubscribeResult = (result) => {
    try {
        if (!isThenableValue(result)) {
            return;
        }
        const returned = result.then(undefined, () => { });
        if (isThenableValue(returned)) {
            void Promise.resolve(returned).then(undefined, () => { });
        }
    }
    catch {
        // An unreadable unsubscribe result is isolated like
        // a failed one.
    }
};
// ---- webp inspection ---------------------------------------------------------
/**
 * Whether the bytes are a webp image at all: a sound RIFF/WEBP
 * container whose canvas the shared container inspection can
 * determine. A pure format check — never throws.
 */
const isWebp = (bytes) => {
    // HB-1037 addendum 2: the magic alone used to answer — a
    // bare 12-byte RIFF/WEBP header with no image chunk was
    // uploaded and sent as a sticker. The verdict now takes
    // the same container inspection the sticker surface
    // applies: the whole-container canvas walk (chunk
    // overruns, VP8X consistency, RIFF bounds), which a
    // header-only container cannot pass.
    // HB-1004 addendum 171: the reads are guarded — a
    // Proxy-wrapped view whose length trap throws broke
    // this predicate's never-throws contract.
    try {
        // fix2235 (HB-957 addendum 17): bytes carrying a
        // definitive refusal field are not a WebP, however
        // lawful the container beside the field reads.
        return !hasDefinitiveRefusal(bytes) && (0, sticker_exif_js_1.isWebPBuffer)(bytes) && (0, sticker_exif_js_1.webpCanvasSize)(bytes) !== undefined;
    }
    catch {
        return false;
    }
};
exports.isWebp = isWebp;
/**
 * Whether a webp is animated, detected from the file itself: the
 * VP8X extended header carries an animation flag (bit 0x02 of its
 * flags byte), and animated files carry an ANIM chunk. Non-webp
 * input is simply not an animated webp (false, never a throw).
 */
const isAnimatedWebp = (bytes) => {
    if (!(0, exports.isWebp)(bytes)) {
        return false;
    }
    // HB-1004 addendum 213: one container analysis backs the
    // animation verdict — the local walk read the view's own
    // (shadowable) length, so a shadow length flipped the
    // verdict and an inflated one unbound the walk past the
    // true end. The sticker-exif analysis measures the
    // intrinsic length and judges the whole container.
    try {
        return (0, sticker_exif_js_1.webpIsAnimated)(bytes);
    }
    catch {
        return false;
    }
};
exports.isAnimatedWebp = isAnimatedWebp;
// HB-1004 addendum 137: a throwing host getter takes the
// structured refusal of the site that read it.
const hostRead = (read, code, message) => {
    try {
        return read();
    }
    catch (error) {
        if (isKernelError(error)) {
            throw error;
        }
        return fail(code, message);
    }
};
// HB-775 addenda 23/24 (fix1868/fix1869): a host port
// defined as a method on its options object keeps its
// state on `this` — snapshotting it bare ran it against
// the snapshot/watcher, where the host could never read
// the state back. Bind at snapshot; a bind that throws
// is this surface's invalid-options verdict.
const bindToOwner = (fn, owner, code, message) => {
    try {
        return fn.bind(owner);
    }
    catch {
        return fail(code, message);
    }
};
const sanitizeCount = (value, fallback) => {
    if (value === undefined) {
        return fallback;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
        // HB-982 addendum 180: the rejected value echoes
        // capped — a 100k-char count rode whole into
        // the context.
        fail('photo-reaction-invalid-options', 'count must be a finite number of at least 1', {
            count: (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(value), 512)
        });
    }
    return Math.min(exports.MAX_PHOTO_REACTIONS, Math.floor(value));
};
const sanitizeDelay = (value) => {
    if (value === undefined) {
        return 0;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        // HB-982 addendum 180: the rejected cooldown
        // value echoes capped, as the count above.
        fail('photo-reaction-invalid-options', 'delayMs must be a finite non-negative number', {
            delayMs: (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(value), 512)
        });
    }
    return Math.min(MAX_DELAY_MS, Math.floor(value));
};
/**
 * HB-858 addendum 4: a reaction target is an address in a
 * recorded chat domain with a digit user part, as on the
 * sticker send surfaces (HB-858 addendum 3): a user or
 * channel id is digits, a group id is digits with an
 * optional creator-timestamp pair, and the one named
 * broadcast is `status`. The recorded interop form binds
 * through its own parse.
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
const requireKey = (key) => {
    // HB-1004 addendum 175: Array.isArray on a revoked
    // proxy throws — the shape check itself is guarded.
    let keyIsArray = false;
    try {
        keyIsArray = Array.isArray(key);
    }
    catch {
        fail('photo-reaction-invalid-key', 'the target message key could not be read (an accessor threw)');
    }
    if (!key || typeof key !== 'object' || keyIsArray) {
        fail('photo-reaction-invalid-key', 'a sticker reaction needs the target message key object');
    }
    // fix2349 (HB-676 addendum 267): a key record carrying
    // a definitive refusal field states its own failure —
    // its lawful chat/id must not target a reaction, the
    // photo-reaction-invalid-key verdict an error-only
    // record already earns.
    if (hasDefinitiveRefusal(key)) {
        fail('photo-reaction-invalid-key', 'the target message key carried a definitive refusal');
    }
    // HB-1004 addendum 1: snapshot the key fields exactly once
    // and return the snapshot. Returning the caller's live
    // object let a mutation during the prepare await retarget
    // the reaction to a chat that was never validated.
    const record = key;
    const chat = hostRead(() => record['chat'], 'photo-reaction-invalid-key', 'the target message key could not be read (an accessor threw)');
    const id = hostRead(() => record['id'], 'photo-reaction-invalid-key', 'the target message key could not be read (an accessor threw)');
    const fromMe = hostRead(() => record['fromMe'], 'photo-reaction-invalid-key', 'the target message key could not be read (an accessor threw)');
    const participant = hostRead(() => record['participant'], 'photo-reaction-invalid-key', 'the target message key could not be read (an accessor threw)');
    // HB-1018 addendum 17: whitespace-only is empty — a blank
    // chat used to receive the reaction as a false success,
    // and a blank participant names no sender either.
    // HB-858 addendum 9: a present field of the wrong type
    // is refused, not silently dropped — a numeric
    // participant or a string fromMe used to vanish from
    // the snapshot and the reaction went out keyed
    // differently than the caller named. The id takes the
    // full invisible set and the identifier cap its
    // sibling surfaces apply.
    if (participant !== undefined && typeof participant !== 'string') {
        fail('photo-reaction-invalid-key', 'the target message key participant must name a user address');
    }
    if (fromMe !== undefined && typeof fromMe !== 'boolean') {
        fail('photo-reaction-invalid-key', 'the target message key fromMe must be a boolean when present');
    }
    if (typeof chat !== 'string' ||
        chat.trim().length === 0 ||
        CONTROL.test(chat) ||
        typeof id !== 'string' ||
        id.trim().length === 0 ||
        id.length > 1024 ||
        CONTROL_OR_SPACE.test(id) ||
        (typeof participant === 'string' && (participant.trim().length === 0 || CONTROL.test(participant)))) {
        fail('photo-reaction-invalid-key', 'the target message key needs a non-empty chat and id');
    }
    // HB-858 addendum 4: bind the target like the sticker
    // send surfaces bind theirs, BEFORE any sticker is
    // prepared or uploaded — a ghost chat ('abc'), a
    // bidi-bearing chat, and a 315-character chat used to
    // land the upload and only then earn the sender's
    // address verdict, orphaning the blob. The length cap
    // matches the send path's own identifier bound; a
    // participant names a user, so it takes the digit-user
    // binding.
    if (chat.length > 256 || CONTROL_OR_SPACE.test(chat) || !isDigitChatAddress(chat)) {
        fail('photo-reaction-invalid-key', 'the target message key chat must name a recorded chat address');
    }
    if (typeof participant === 'string' && (participant.length > 256 || CONTROL_OR_SPACE.test(participant) || !(0, message_proto_js_1.isDigitUserAddress)(participant))) {
        fail('photo-reaction-invalid-key', 'the target message key participant must name a user address');
    }
    return {
        chat: chat,
        id: id,
        ...(typeof fromMe === 'boolean' ? { fromMe } : {}),
        ...(typeof participant === 'string' ? { participant } : {})
    };
};
/**
 * HB-1004 addendum 1: a descriptor snapshot with byte fields
 * copied, so neither the upload port's later mutation nor a
 * consumer's can poison the cached entry.
 */
// HB-982 addendum 18: only the recorded StickerInput fields are
// copied. Object.entries materialised every extra field a host
// descriptor carried (tens of thousands) into the 6-hour cache.
const DESCRIPTOR_FIELDS = [
    'spoiler',
    'url',
    'mimetype',
    'fileSha256',
    'fileEncSha256',
    'mediaKey',
    'fileLength',
    'directPath',
    'mediaKeyTimestamp',
    'jpegThumbnail',
    'caption',
    'height',
    'width',
    'isAnimated',
    'isAvatar',
    'isLottie',
    'emojis',
    'mentions',
    'quoted',
    'forwardedNewsletter',
    'groupStatus'
];
// HB-1004 addendum 176: descriptor values that are
// objects or arrays (quoted, forwardedNewsletter,
// mentions) were copied by reference — a consumer
// mutating the sent sticker's quoted stub rewrote the
// cached descriptor every later send reused. The snapshot
// deep-copies them, depth-capped, with byte fields copied
// by intrinsic length (HB-1004 addendum 175: a byte field
// whose intrinsic length cannot be read is refused
// structured, never a raw throw).
const MAX_DESCRIPTOR_CLONE_DEPTH = 8;
const MAX_DESCRIPTOR_CLONE_KEYS = 256;
const MAX_MENTIONS = 256;
const MAX_MENTIONS_EXAMINED = MAX_MENTIONS * 64;
// HB-982 addendum 116: descriptor byte fields are judged
// by intrinsic length before any copy — the largest byte
// field a sticker descriptor legitimately carries is its
// jpegThumbnail (capped at 256 KiB by the encoder), and
// the whole snapshot shares one byte budget, so a giant
// hash or nested byte field is refused before it is
// copied instead of after.
const MAX_DESCRIPTOR_BYTE_FIELD_BYTES = 256 * 1024;
const MAX_DESCRIPTOR_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const cloneDescriptorValue = (value, depth, budget) => {
    if (isBytes(value)) {
        const byteLength = (0, safe_render_js_1.intrinsicByteLength)(value);
        if (byteLength < 0) {
            fail('photo-reaction-invalid-input', 'the sticker descriptor carried an unreadable byte field');
        }
        if (byteLength > MAX_DESCRIPTOR_BYTE_FIELD_BYTES) {
            fail('photo-reaction-invalid-input', 'the sticker descriptor carried a byte field past the snapshot cap');
        }
        budget.bytes += byteLength;
        if (budget.bytes > MAX_DESCRIPTOR_SNAPSHOT_BYTES) {
            fail('photo-reaction-invalid-input', 'the sticker descriptor carried more bytes than one snapshot may hold');
        }
        return (0, safe_render_js_1.copyIntrinsicBytes)(value);
    }
    if (value === null || typeof value !== 'object') {
        return value;
    }
    if (depth > MAX_DESCRIPTOR_CLONE_DEPTH) {
        fail('photo-reaction-invalid-input', 'the sticker descriptor nested too deeply to snapshot');
    }
    if (isArrayValue(value)) {
        // HB-676 addendum 111: the array length is judged
        // before it bounds the clone — a length trap
        // answering a non-number made the take NaN and
        // silently cloned the list as empty.
        const length = value.length;
        if (!Number.isSafeInteger(length) || length < 0) {
            fail('photo-reaction-invalid-input', 'the sticker descriptor carried an unreadable array length');
        }
        // HB-982 addendum 134: an array past the clone cap
        // refuses like a record past it — Math.min used
        // to truncate it silently, so the encoder judged
        // a shape the port never described.
        if (length > MAX_DESCRIPTOR_CLONE_KEYS) {
            fail('photo-reaction-invalid-input', 'the sticker descriptor carried an array past the snapshot cap');
        }
        const out = [];
        for (let i = 0; i < length; i++) {
            out.push(cloneDescriptorValue(value[i], depth + 1, budget));
        }
        return out;
    }
    const out = {};
    const keys = Object.keys(value);
    if (keys.length > MAX_DESCRIPTOR_CLONE_KEYS) {
        fail('photo-reaction-invalid-input', 'the sticker descriptor carried too many fields to snapshot');
    }
    for (const key of keys) {
        // HB-507 addendum 5: an own `__proto__` key assigned
        // plainly installs the snapshot's prototype instead
        // of landing as a field — the encoder then read an
        // inherited `id` the descriptor never owned, the
        // next copy dropped it, and the id-less descriptor
        // poisoned the upload cache. Define every key as
        // an own data property, like the view-once copy.
        Object.defineProperty(out, key, {
            value: cloneDescriptorValue(value[key], depth + 1, budget),
            enumerable: true,
            writable: true,
            configurable: true
        });
    }
    return out;
};
// HB-795 add. 20: a mentions list naming one peer twice
// rode the sent sticker twice. Mentions are a set of
// addresses — dedupe first-wins in the snapshot every
// send path shares. HB-982 addendum 95: the dedupe runs
// over the whole examined list before the cap — slicing
// to 256 first truncated a 300-entry list of 200 unique
// addresses to a silent partial set, and 300 unique
// addresses passed as 256 instead of refusing.
const snapshotMentions = (value, budget) => {
    if (!isArrayValue(value)) {
        return cloneDescriptorValue(value, 0, budget);
    }
    // HB-676 addendum 111: the mentions length is pinned
    // and judged before iteration — the iterator reads a
    // non-number length as zero, so a lying mentions list
    // silently snapshot as no mentions at all.
    const pinnedLength = value.length;
    if (!Number.isSafeInteger(pinnedLength) || pinnedLength < 0) {
        fail('photo-reaction-invalid-input', 'the sticker descriptor mentions list carried an unreadable length');
    }
    const seen = new Set();
    const out = [];
    let examined = 0;
    for (const entry of value) {
        examined += 1;
        if (examined > MAX_MENTIONS_EXAMINED) {
            fail('photo-reaction-invalid-input', 'the sticker descriptor mentions list could not be read within its budget');
        }
        const cloned = cloneDescriptorValue(entry, 1, budget);
        if (seen.has(cloned)) {
            continue;
        }
        if (out.length >= MAX_MENTIONS) {
            fail('photo-reaction-invalid-input', 'the sticker descriptor named more mentions than one sticker may carry');
        }
        seen.add(cloned);
        out.push(cloned);
    }
    if (examined !== pinnedLength) {
        fail('photo-reaction-invalid-input', 'the sticker descriptor mentions list changed length while it was read');
    }
    return out;
};
// fix2404 (HB-957 addendum 28): a descriptor field value
// — bytes, an array, or a nested record — carrying a
// definitive refusal field states the upload failed,
// however lawful the locator beside it reads. The walk
// mirrors the snapshot clone's own bounds (depth, keys,
// byte fields judged whole, never by index); a value past
// those bounds answers false here and takes the clone's
// refusal instead. An unreadable nested value is not
// judged here either — the snapshot's guarded reads keep
// their verdict.
const descriptorValueCarriesDefinitiveRefusal = (value, depth, seen) => {
    if (value === null || typeof value !== 'object') {
        return false;
    }
    if (hasDefinitiveRefusal(value)) {
        return true;
    }
    if (isBytes(value) || depth > MAX_DESCRIPTOR_CLONE_DEPTH || seen.has(value)) {
        return false;
    }
    seen.add(value);
    try {
        const keys = Object.keys(value);
        if (keys.length > MAX_DESCRIPTOR_CLONE_KEYS) {
            return false;
        }
        for (const key of keys) {
            if (descriptorValueCarriesDefinitiveRefusal(value[key], depth + 1, seen)) {
                return true;
            }
        }
    }
    catch {
        return false;
    }
    return false;
};
const snapshotDescriptor = (descriptor) => {
    const record = descriptor;
    const copy = {};
    const budget = { bytes: 0 };
    for (const field of DESCRIPTOR_FIELDS) {
        const value = hostRead(() => record[field], 'photo-reaction-invalid-input', 'the sticker descriptor could not be read (an accessor threw)');
        if (value === undefined) {
            continue;
        }
        // HB-1004 addendum 175: every per-field judgement
        // (instanceof, Array.isArray, length, iteration)
        // is a host read on a possibly-hostile value — a
        // throw anywhere in it is the structured refusal,
        // never the raw host error.
        try {
            copy[field] = field === 'mentions' ? snapshotMentions(value, budget) : cloneDescriptorValue(value, 0, budget);
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            fail('photo-reaction-invalid-input', 'the sticker descriptor could not be read (an accessor threw)');
        }
    }
    return copy;
};
/**
 * HB-974 addendum 2: the exact shape the proto encoder's
 * optional-count fields accept (finite, non-negative, within
 * the safe-integer bound) — the descriptor guard mirrors it
 * so nothing the encoder would refuse enters the cache.
 */
const isCountShape = (value) => value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
// HB-996 addendum 1: the pacing sleep is owned by the
// instance (see PhotoReactions.sleepInterruptible) — a
// module-level timer outlived dispose(), holding the
// caller's promise (and the process) for the rest of the
// delay while the post-sleep recheck could only refuse
// after it expired.
/**
 * Sends sticker/photo reactions onto a message through injected
 * upload/send ports. Distinct stickers are uploaded once and the
 * upload is reused for the recorded 6 hours (per instance).
 */
class PhotoReactions {
    uploadCache;
    /** In-flight prepares by sticker hash (HB-998), cleaned up as each settles. */
    prepareInFlight = new Map();
    options;
    portTimeoutMs;
    disposed = false;
    /** HB-996 addendum 1: pacing sleeps in flight, owned by this instance — dispose() clears their timers and settles them at once. The dispose signal races an injected sleep the instance cannot cancel. */
    pendingSleeps = new Set();
    /** HB-1043 addendum 26: dispose waiters are registrations each await removes as it settles — the previous shared disposedSignal promise kept every await's .then reaction (and its reject closure) for the instance's whole life. */
    disposedWaiters = new Set();
    constructor(options) {
        // HB-1004 addendum 1: snapshot the ports exactly once;
        // retaining the caller's options object let a later
        // mutation swap the upload/send ports mid-flight.
        // HB-975 addendum 26: an array is not an options record.
        const optionsRecord = options && typeof options === 'object' && !isArrayValue(options) ? options : undefined;
        if (optionsRecord !== undefined) {
            rejectUnknownPhotoKeys(optionsRecord, PHOTO_REACTIONS_OPTION_KEYS, 'PhotoReactions options');
        }
        const upload = hostRead(() => (optionsRecord ? optionsRecord.upload : undefined), 'photo-reaction-invalid-options', 'PhotoReactions options could not be read (an accessor threw)');
        const send = hostRead(() => (optionsRecord ? optionsRecord.send : undefined), 'photo-reaction-invalid-options', 'PhotoReactions options could not be read (an accessor threw)');
        const convertToSticker = hostRead(() => (optionsRecord ? optionsRecord.convertToSticker : undefined), 'photo-reaction-invalid-options', 'PhotoReactions options could not be read (an accessor threw)');
        const sleepOption = hostRead(() => (optionsRecord ? optionsRecord.sleep : undefined), 'photo-reaction-invalid-options', 'PhotoReactions options could not be read (an accessor threw)');
        const nowOption = hostRead(() => (optionsRecord ? optionsRecord.now : undefined), 'photo-reaction-invalid-options', 'PhotoReactions options could not be read (an accessor threw)');
        const portTimeoutOption = hostRead(() => (optionsRecord ? optionsRecord.portTimeoutMs : undefined), 'photo-reaction-invalid-options', 'PhotoReactions options could not be read (an accessor threw)');
        // fix2291 (HB-975 addendum 101): a port function
        // carrying a definitive refusal field states its own
        // failure — lawful wiring beside it must not
        // construct, the same invalid-options verdict an
        // error-only port already earns.
        if (typeof upload !== 'function' ||
            !isLiveCallable(upload) ||
            hasDefinitiveRefusal(upload) ||
            typeof send !== 'function' ||
            !isLiveCallable(send) ||
            hasDefinitiveRefusal(send)) {
            fail('photo-reaction-invalid-options', 'PhotoReactions requires upload and send ports');
        }
        // HB-676 addendum 7: the injected sleep is validated like
        // the upload/send ports — a truthy non-function sleep used
        // to pass construction and escape the send loop as a raw
        // "sleep is not a function" TypeError with no code.
        if (sleepOption !== undefined && (typeof sleepOption !== 'function' || !isLiveCallable(sleepOption) || hasDefinitiveRefusal(sleepOption))) {
            fail('photo-reaction-invalid-options', 'PhotoReactions sleep must be a function when supplied');
        }
        if (convertToSticker !== undefined && (typeof convertToSticker !== 'function' || !isLiveCallable(convertToSticker) || hasDefinitiveRefusal(convertToSticker))) {
            fail('photo-reaction-invalid-options', 'PhotoReactions convertToSticker must be a function when supplied');
        }
        // HB-1004 addendum 315: a revoked clock passed the
        // typeof gate and failed inside BoundedMap with
        // config/invalid-clock — the construction verdict
        // takes the liveness probe the sibling ports take,
        // so the failure is this surface's invalid-options.
        if (nowOption !== undefined && (typeof nowOption !== 'function' || !isLiveCallable(nowOption) || hasDefinitiveRefusal(nowOption))) {
            fail('photo-reaction-invalid-options', 'PhotoReactions now must be a function when supplied');
        }
        this.portTimeoutMs = sanitizePortTimeoutMs(portTimeoutOption);
        // HB-775 addendum 23 (fix1868): every port binds to
        // the options object that carried it; the bound
        // clock is also the one the upload cache receives.
        const owner = optionsRecord;
        const boundNow = nowOption === undefined
            ? undefined
            : bindToOwner(nowOption, owner, 'photo-reaction-invalid-options', 'PhotoReactions now could not be bound to its options');
        this.options = {
            upload: bindToOwner(upload, owner, 'photo-reaction-invalid-options', 'PhotoReactions upload could not be bound to its options'),
            send: bindToOwner(send, owner, 'photo-reaction-invalid-options', 'PhotoReactions send could not be bound to its options'),
            ...(convertToSticker !== undefined
                ? { convertToSticker: bindToOwner(convertToSticker, owner, 'photo-reaction-invalid-options', 'PhotoReactions convertToSticker could not be bound to its options') }
                : {}),
            ...(sleepOption !== undefined
                ? { sleep: bindToOwner(sleepOption, owner, 'photo-reaction-invalid-options', 'PhotoReactions sleep could not be bound to its options') }
                : {}),
            ...(boundNow !== undefined ? { now: boundNow } : {}),
            portTimeoutMs: this.portTimeoutMs
        };
        this.uploadCache = new bounded_map_js_1.BoundedMap({
            maxEntries: MAX_UPLOAD_CACHE_ENTRIES,
            ttlMs: exports.PHOTO_REACTION_CACHE_TTL_MS,
            ...(boundNow !== undefined ? { now: boundNow } : {})
        });
    }
    /** Number of distinct sticker uploads currently cached. */
    get cachedUploads() {
        return this.uploadCache.size;
    }
    /**
     * Place sticker reactions on the message named by `key`. Accepts
     * one buffer or an array of buffers (recorded surface). Returns
     * how many reactions were sent.
     */
    async sendStickerReaction(key, stickers, opts = {}) {
        this.assertNotDisposed();
        // HB-869: the {} default only covers undefined — an explicit
        // null from a JS caller used to reach the opts.count deref
        // below as a raw TypeError. Normalise it to the same empty
        // options the default stands for.
        // HB-1004 addendum 175: Array.isArray on a revoked
        // proxy throws — the shape checks are guarded.
        let optsIsArray = false;
        try {
            optsIsArray = Array.isArray(opts);
        }
        catch {
            fail('photo-reaction-invalid-options', 'sendStickerReaction options could not be read (an accessor threw)');
        }
        if (opts !== undefined && opts !== null && (typeof opts !== 'object' || optsIsArray)) {
            fail('photo-reaction-invalid-options', 'sticker reaction options must be an object when present');
        }
        const rawOptions = opts ?? {};
        rejectUnknownPhotoKeys(rawOptions, STICKER_REACTION_OPTION_KEYS, 'sendStickerReaction options');
        const countOption = hostRead(() => rawOptions.count, 'photo-reaction-invalid-options', 'sendStickerReaction options could not be read (an accessor threw)');
        const delayOption = hostRead(() => rawOptions.delayMs, 'photo-reaction-invalid-options', 'sendStickerReaction options could not be read (an accessor threw)');
        const options = {
            ...(countOption !== undefined ? { count: countOption } : {}),
            ...(delayOption !== undefined ? { delayMs: delayOption } : {})
        };
        const target = requireKey(key);
        // HB-982 addendum 11: iterate the caller's list in place
        // (the loop is synchronous, so nothing can mutate it
        // mid-scan) instead of spreading thousands of buffers
        // before the distinct cap is even consulted.
        let stickersIsArray = false;
        try {
            stickersIsArray = Array.isArray(stickers);
        }
        catch {
            fail('photo-reaction-invalid-input', 'the sticker list could not be read (an accessor threw)');
        }
        // fix2349 (HB-676 addendum 267): a sticker list
        // carrying a definitive refusal field states its
        // own failure — its lawful buffers must not be
        // prepared or sent, the photo-reaction-invalid-input
        // verdict an error-only list already earns.
        if (stickersIsArray && hasDefinitiveRefusal(stickers)) {
            fail('photo-reaction-invalid-input', 'the sticker list carried a definitive refusal');
        }
        const list = stickersIsArray ? stickers : [stickers];
        // HB-1004 addendum 173: the sticker list is read under
        // a guard — a Proxy list whose length or iterator
        // throws used to escape as that raw throw with no
        // code, and each entry is judged and copied by its
        // intrinsic length like the sibling sticker surfaces
        // judge theirs.
        const listLength = (() => {
            let pinned;
            try {
                pinned = list.length;
            }
            catch {
                return fail('photo-reaction-invalid-input', 'the sticker list could not be read (an accessor threw)');
            }
            // HB-676 addendum 111: the pinned length is
            // judged, not only read — a length trap
            // answering a non-number slipped past both
            // the empty check and the cap, and the walk
            // then read the list as empty and resolved
            // with nothing sent.
            if (!Number.isSafeInteger(pinned) || pinned < 0) {
                return fail('photo-reaction-invalid-input', 'the sticker list carried an unreadable length');
            }
            return pinned;
        })();
        if (listLength === 0) {
            fail('photo-reaction-invalid-input', 'sendStickerReaction needs at least one sticker buffer');
        }
        // HB-982 addendum 25: cap the list itself, duplicates
        // included — the distinct cap below never fires on a
        // duplicate flood, so every duplicate used to pay a copy
        // plus a SHA-256 before the seen check discarded it.
        if (listLength > MAX_STICKER_REACTION_INPUT) {
            fail('photo-reaction-too-many-stickers', `at most ${MAX_STICKER_REACTION_INPUT} sticker entries may be examined per call`, { count: listLength, max: MAX_STICKER_REACTION_INPUT });
        }
        // Distinct stickers only, in first-seen order, capped at the
        // recorded 30.
        const distinct = [];
        const seen = new Set();
        let examined = 0;
        try {
            for (const item of list) {
                examined += 1;
                if (examined > MAX_STICKER_REACTION_INPUT) {
                    fail('photo-reaction-too-many-stickers', `at most ${MAX_STICKER_REACTION_INPUT} sticker entries may be examined per call`, { count: examined, max: MAX_STICKER_REACTION_INPUT });
                }
                const itemByteLength = isBytes(item) ? (0, safe_render_js_1.intrinsicByteLength)(item) : -1;
                if (itemByteLength <= 0) {
                    fail('photo-reaction-invalid-input', 'every sticker must be a non-empty Uint8Array');
                }
                // HB-982 addendum 95: the byte ceiling is
                // judged before the copy and hash the
                // distinct verdict pays for.
                if (itemByteLength > MAX_PHOTO_STICKER_BYTES) {
                    fail('photo-reaction-invalid-input', 'a photo sticker exceeded the sticker byte cap', {
                        bytes: itemByteLength,
                        max: MAX_PHOTO_STICKER_BYTES
                    });
                }
                // HB-1004 addendum 1: copy the bytes the distinct
                // verdict was computed from. Keeping the caller's
                // buffer let a mutation during the first prepare
                // await turn the second sticker into a copy of the
                // first, sent twice from cache as if distinct.
                const snapshot = (0, safe_render_js_1.copyIntrinsicBytes)(item);
                const hash = (0, node_crypto_1.createHash)('sha256').update(snapshot).digest('hex');
                if (!seen.has(hash)) {
                    // HB-982 addendum 11: refuse the moment the cap is
                    // crossed, inside the loop — copying and hashing
                    // every distinct sticker first made the cap a
                    // verdict after unbounded work. The recorded cap
                    // is a boundary, not a silent truncation.
                    if (distinct.length >= exports.MAX_PHOTO_REACTIONS) {
                        fail('photo-reaction-too-many-stickers', `at most ${exports.MAX_PHOTO_REACTIONS} distinct stickers may react to one message`, { count: distinct.length + 1, max: exports.MAX_PHOTO_REACTIONS });
                    }
                    seen.add(hash);
                    distinct.push(snapshot);
                }
            }
            // HB-676 addendum 111: the walk must account
            // for the pinned length — an iterator that
            // yields fewer entries than the length
            // promised silently dropped the rest.
            if (examined !== listLength) {
                fail('photo-reaction-invalid-input', 'the sticker list changed length while it was read');
            }
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            fail('photo-reaction-invalid-input', 'the sticker list could not be read (an accessor threw)');
        }
        const capped = distinct;
        const count = sanitizeCount(options.count, capped.length);
        const delayMs = sanitizeDelay(options.delayMs);
        const prepared = [];
        for (const bytes of capped) {
            prepared.push(await this.prepare(bytes));
            // HB-698 addendum 25: dispose during a prepare await
            // must stop the run here, not only at entry — the
            // remaining stickers are not prepared or sent.
            this.assertNotDisposed();
        }
        let sent = 0;
        for (let index = 0; index < count; index += 1) {
            if (index > 0 && delayMs > 0) {
                // HB-676 addendum 7: a sleep port that throws (or
                // rejects) surfaces as a structured error, wrapped
                // like the converter/upload port failures (HB-868) —
                // never the raw host throw. HB-996 addendum 1:
                // the wait itself is dispose-interruptible, so a
                // dispose mid-delay settles this call at once
                // (the recheck below then refuses) instead of
                // after the timer.
                try {
                    await this.sleepInterruptible(delayMs);
                }
                catch (error) {
                    if (this.disposed) {
                        this.assertNotDisposed();
                    }
                    // HB-676 addendum 141: the partial
                    // progress rides the failure — a
                    // caller retrying blind would
                    // duplicate the reactions already
                    // sent.
                    throw new errors_js_1.KernelError('service/photo-reaction-sleep-failed', 'the photo-reaction sleep port failed', {
                        reason: (0, errors_js_1.safeErrorMessage)(error),
                        sent,
                        attempted: sent
                    });
                }
            }
            // HB-698 addendum 25: re-checked before every send,
            // which is after the sleep await above and after the
            // previous send await — a dispose landing in either
            // stops the next reaction instead of letting it go.
            this.assertNotDisposed();
            // HB-1004 addendum 259: each send cycle hands
            // the port its own snapshot — the prepared
            // object used to be shared across cycles, so
            // a send port writing into its content
            // argument poisoned every later send of the
            // same call.
            const sticker = snapshotDescriptor(prepared[index % prepared.length]);
            // HB-676 addendum 90: a send-port failure is wrapped
            // like the upload, converter and sleep ports in this
            // file (and the sticker sender of addendum 86) — a
            // raw throw, synchronous or rejected, used to escape
            // with no code. A structured port failure keeps its
            // own code.
            // HB-676 addendum 141: a mid-loop failure carries
            // the partial progress (sent so far, attempts
            // made including this one) in its context — the
            // bare failure used to discard the count, so a
            // caller retrying the whole call duplicated the
            // reactions already sent. A structured failure
            // keeps its code and message; only its context
            // gains the counts.
            try {
                const ack = await this.awaitPortBounded(() => this.options.send(target.chat, { sticker }), 'the photo-reaction send port');
                // HB-676 addendum 173 (fix1867): a false/null
                // ack is the send port's definitive "not
                // sent" verdict — the count still rose and
                // the call resolved full. It takes the
                // throw path below, partial progress and
                // all; a void or object ack stays lawful.
                // HB-676 addendum 211 (fix1997): every other
                // primitive/array ack is the same refusal.
                // fix2140 (HB-676 addendum 259): a
                // definitive-refusal record
                // (acknowledged:false or a non-empty
                // error) is refused too, partial
                // progress and all.
                if (isRefusedAck(ack)) {
                    throw new errors_js_1.KernelError('service/photo-reaction-send-failed', 'the photo-reaction send port refused the send', {});
                }
            }
            catch (error) {
                if (isKernelError(error)) {
                    throw new errors_js_1.KernelError(error.code, error.message, { ...error.context, sent, attempted: sent + 1 });
                }
                throw new errors_js_1.KernelError('service/photo-reaction-send-failed', 'the photo-reaction send port failed', {
                    reason: (0, errors_js_1.safeErrorMessage)(error),
                    sent,
                    attempted: sent + 1
                });
            }
            sent += 1;
        }
        return sent;
    }
    /** Clear the upload cache and refuse further sends. */
    dispose() {
        this.disposed = true;
        this.uploadCache.clear();
        this.prepareInFlight.clear();
        // HB-996 addendum 1: pacing sleeps settle now — their
        // timers are cleared so none outlives the instance,
        // and the dispose signal releases any injected sleep
        // the instance cannot cancel.
        for (const pending of this.pendingSleeps) {
            clearTimeout(pending.timer);
            pending.resolve();
        }
        this.pendingSleeps.clear();
        const waiters = [...this.disposedWaiters];
        this.disposedWaiters.clear();
        for (const waiter of waiters) {
            waiter();
        }
    }
    /**
     * HB-996 addendum 1: one pacing wait owned by this
     * instance. The default wait is an instance timer
     * dispose() clears; an injected sleep cannot be
     * cancelled from here, so it races the dispose signal
     * (its own timer stays the injector's to own) and the
     * caller settles immediately either way.
     */
    /**
     * HB-1043 addendum 11: one host-port await under a
     * time bound, racing the dispose signal — a port
     * that never settles used to hang the caller
     * forever, and a dispose landing mid-await settled
     * nothing. The timer is owned here and cleared as
     * the port settles; a late settlement is consumed
     * by the race handlers, never orphaned.
     */
    async awaitPortBounded(start, what) {
        let timer;
        let onDisposed;
        try {
            return await new Promise((resolve, reject) => {
                timer = setTimeout(() => {
                    reject(new errors_js_1.KernelError('service/photo-reaction-port-timeout', `${what} did not settle within ${this.portTimeoutMs} ms`, {
                        timeoutMs: this.portTimeoutMs
                    }));
                }, this.portTimeoutMs);
                // HB-1043 addendum 26: a removable waiter
                // registration, deleted in the finally
                // below as this await settles — never a
                // reaction parked on a shared signal.
                onDisposed = () => {
                    reject(new errors_js_1.KernelError('runtime/photo-reaction-disposed', 'this PhotoReactions instance has been disposed', {}));
                };
                if (this.disposed) {
                    onDisposed();
                    return;
                }
                this.disposedWaiters.add(onDisposed);
                let started;
                try {
                    const answer = start();
                    // fix2617-fix2619: judge the answer
                    // carrier before adopting it — a
                    // definitive Promise resolves here as
                    // the error-only answer its slot
                    // already refuses (converted bytes,
                    // upload descriptor, or send ack).
                    if (isDefinitiveThenableAnswer(answer)) {
                        swallowAnswerSettlement(answer);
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
            if (onDisposed !== undefined) {
                this.disposedWaiters.delete(onDisposed);
            }
        }
    }
    async sleepInterruptible(ms) {
        if (this.options.sleep !== undefined) {
            // HB-1043 addendum 26: the dispose side of the
            // race is a per-wait promise whose waiter
            // registration is removed as the race settles.
            let onDisposed;
            const disposedPromise = new Promise((resolve) => {
                onDisposed = resolve;
                if (this.disposed) {
                    resolve();
                    return;
                }
                this.disposedWaiters.add(onDisposed);
            });
            try {
                const answer = this.options.sleep(ms);
                // fix2620: judge the answer carrier
                // before adopting it — a definitive
                // Promise never waited, whatever void
                // it settles with, so it takes the
                // refused-wait throw below.
                if (isDefinitiveThenableAnswer(answer)) {
                    swallowAnswerSettlement(answer);
                    throw new Error('the photo-reaction sleep port refused the wait');
                }
                const ack = await Promise.race([(0, thenable_js_1.adoptThenable)(answer), disposedPromise]);
                // HB-676 addendum 228 (fix2027): only a void
                // sleep ack is a slept wait — a non-void answer
                // (false/null included) never waited, so the
                // pacing gap it was meant to enforce did not
                // happen. It takes the throw path the caller
                // wraps as photo-reaction-sleep-failed with the
                // partial progress; a dispose winning the race
                // still settles void and keeps its own verdict.
                if (ack !== undefined) {
                    throw new Error('the photo-reaction sleep port refused the wait');
                }
            }
            finally {
                if (onDisposed !== undefined) {
                    this.disposedWaiters.delete(onDisposed);
                }
            }
            return;
        }
        return new Promise((resolve) => {
            const pending = {
                timer: setTimeout(() => {
                    this.pendingSleeps.delete(pending);
                    resolve();
                }, ms),
                resolve
            };
            this.pendingSleeps.add(pending);
        });
    }
    /**
     * HB-698 addendum 25: the disposed verdict is re-asserted
     * after every await in the send path, not only at entry —
     * a dispose landing mid-upload, mid-sleep or mid-send used
     * to let the remaining reactions go out anyway.
     */
    assertNotDisposed() {
        if (this.disposed) {
            fail('photo-reaction-disposed', 'this PhotoReactions instance has been disposed');
        }
    }
    async prepare(bytes) {
        const hash = (0, node_crypto_1.createHash)('sha256').update(bytes).digest('hex');
        const cached = this.uploadCache.get(hash);
        if (cached !== undefined) {
            return snapshotDescriptor(cached);
        }
        // HB-998: concurrent prepares of the same sticker share one
        // in-flight upload — check-then-await-then-set without this
        // map let two simultaneous sends of identical bytes both
        // miss the cache and upload twice, against the recorded
        // uploaded-once fact. The entry is removed as it settles
        // (success leaves the cached descriptor behind; failure
        // leaves nothing, so a retry uploads again).
        const inFlight = this.prepareInFlight.get(hash);
        if (inFlight !== undefined) {
            const shared = await inFlight;
            this.assertNotDisposed();
            return snapshotDescriptor(shared);
        }
        const pending = this.prepareOnce(bytes, hash);
        this.prepareInFlight.set(hash, pending);
        try {
            return await pending;
        }
        finally {
            if (this.prepareInFlight.get(hash) === pending) {
                this.prepareInFlight.delete(hash);
            }
        }
    }
    async prepareOnce(bytes, hash) {
        let webp = bytes;
        if (!(0, exports.isWebp)(bytes)) {
            if (this.options.convertToSticker === undefined) {
                fail('photo-reaction-conversion-unavailable', 'the supplied buffer is not a webp sticker and no converter port is configured: photo/GIF/video conversion is not recorded in this tree and stays deferred');
            }
            // HB-868: a converter port rejection used to escape as a
            // raw Error with no code (the malformed-OUTPUT guard
            // below was structured, the rejection was not). Wrap it
            // like buildSticker wraps its upload failure, so callers
            // can branch on the code.
            try {
                // HB-1004 addendum 173: ports receive copies —
                // the converter must not rewrite the snapshot
                // the cache hash was computed from.
                webp = await this.awaitPortBounded(() => this.options.convertToSticker(new Uint8Array(bytes)), 'the sticker converter port');
            }
            catch (error) {
                if (isKernelError(error) && (error.code === 'service/photo-reaction-port-timeout' || error.code === 'runtime/photo-reaction-disposed')) {
                    throw error;
                }
                throw new errors_js_1.KernelError('service/sticker-conversion-failed', 'the sticker converter port failed', {
                    reason: (0, errors_js_1.safeErrorMessage)(error)
                });
            }
            // HB-698 addendum 25: a dispose during the converter
            // await stops before the upload is even started.
            this.assertNotDisposed();
            // HB-982 addendum 115: the byte ceiling is
            // judged on the converter's answer before it
            // is copied — the snapshot used to be taken
            // first, so a giant webp paid a full copy
            // before the cap refused it.
            if (isBytes(webp) && (0, safe_render_js_1.intrinsicByteLength)(webp) > MAX_PHOTO_STICKER_BYTES) {
                fail('photo-reaction-conversion-failed', 'the converter port returned webp bytes over the sticker byte cap');
            }
            if (!(0, exports.isWebp)(webp)) {
                fail('photo-reaction-conversion-failed', 'the converter port did not return webp bytes');
            }
            // The converted bytes are snapshotted before any
            // further port sees them (HB-1004 addendum 173).
            webp = (0, safe_render_js_1.copyIntrinsicBytes)(webp);
        }
        // HB-868: same wrap for the upload port — its rejection used
        // to escape raw while a malformed upload RESULT was already
        // guarded just below.
        let uploaded;
        try {
            // HB-1004 addendum 173: the upload port receives a
            // copy, like the sticker surfaces hand theirs — it
            // used to receive the live buffer the fileSha256
            // verification below hashes, so a port mutating
            // the buffer after uploading it made a correct
            // descriptor fail verification and orphaned the
            // uploaded blob. Verification hashes the pristine
            // bytes, byte-equal to the copy at handoff.
            uploaded = await this.awaitPortBounded(() => this.options.upload(new Uint8Array(webp)), 'the sticker upload port');
        }
        catch (error) {
            if (isKernelError(error) && (error.code === 'service/photo-reaction-port-timeout' || error.code === 'runtime/photo-reaction-disposed')) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/sticker-upload-failed', 'the sticker upload port failed', {
                reason: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
        // HB-698 addendum 25: a dispose during the upload await
        // refuses the descriptor outright — it is neither sent
        // nor cached into the cache dispose just cleared.
        this.assertNotDisposed();
        // HB-974: the descriptor is validated with the same
        // discipline the sticker builders apply
        // (validateUploadedMedia) BEFORE it enters the cache —
        // a url-only answer used to be cached for the full
        // 6-hour reuse window, so every send of those bytes
        // failed at encode time on the missing fileSha256 and
        // every retry reused the same poisoned entry instead of
        // uploading again.
        if (!uploaded || typeof uploaded !== 'object') {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a malformed sticker input');
        }
        // fix2404 (HB-957 addendum 28): a descriptor — or
        // a nested byte/array/record field of it — carrying
        // a definitive refusal field states the upload
        // failed; it is refused before the snapshot, so
        // the credentials beside the field are neither
        // sent nor cached for the reuse window, the
        // invalid-upload verdict an error-only answer
        // already earns.
        const descriptorSeen = new Set();
        if (hasDefinitiveRefusal(uploaded) ||
            DESCRIPTOR_FIELDS.some((field) => {
                let fieldValue;
                try {
                    fieldValue = uploaded[field];
                }
                catch {
                    return false;
                }
                return descriptorValueCarriesDefinitiveRefusal(fieldValue, 0, descriptorSeen);
            })) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying a definitive refusal');
        }
        // HB-1004 addendum 1: validate and cache a snapshot, so
        // the port's object cannot change under the cache.
        uploaded = snapshotDescriptor(uploaded);
        // HB-974 addendum 2: whitespace-only is not a locator —
        // it used to pass the length check, go out verbatim and
        // sit in the cache for the full reuse window.
        // HB-974 addendum 3: whitespace/control anywhere in the
        // url is refused, as the sibling descriptor guards do —
        // a padded url was sent verbatim and cached.
        if (typeof uploaded.url !== 'string' || CONTROL_OR_SPACE.test(uploaded.url) || uploaded.url.length === 0) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a malformed sticker input');
        }
        // HB-974 addendum 1: the guard must be as strict as the
        // encoder that consumes the descriptor (writeMediaCore):
        // a non-empty mimetype, the three byte fields exactly 32
        // bytes when present, and a non-negative mediaKeyTimestamp.
        // Anything looser still cached a descriptor every send
        // then failed to encode, for the full 6-hour window.
        const descriptor = uploaded;
        if (typeof descriptor.mimetype !== 'string' ||
            descriptor.mimetype.length === 0 ||
            CONTROL_OR_SPACE.test(descriptor.mimetype)) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying no mimetype');
        }
        const descriptorSha256 = isBytes(descriptor.fileSha256) && descriptor.fileSha256.length === 32
            ? descriptor.fileSha256
            : fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying no 32-byte fileSha256');
        // HB-957 addendum 2: the hash is verified against the
        // bytes actually uploaded — a port answering another
        // blob's hash used to be sent as fact and cached for
        // the full reuse window, so every later reaction
        // repeated the wrong hash without uploading again.
        const actualSha256 = (0, node_crypto_1.createHash)('sha256').update(webp).digest();
        let sha256Matches = actualSha256.length === descriptorSha256.length;
        if (sha256Matches) {
            for (let i = 0; i < actualSha256.length; i++) {
                if (actualSha256[i] !== descriptorSha256[i]) {
                    sha256Matches = false;
                    break;
                }
            }
        }
        if (!sha256Matches) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input whose fileSha256 does not match the uploaded bytes');
        }
        if (descriptor.fileEncSha256 !== undefined &&
            (!isBytes(descriptor.fileEncSha256) || descriptor.fileEncSha256.length !== 32)) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying a fileEncSha256 that is not 32 bytes');
        }
        if (descriptor.mediaKey !== undefined && (!isBytes(descriptor.mediaKey) || descriptor.mediaKey.length !== 32)) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying a mediaKey that is not 32 bytes');
        }
        // HB-957 addendum 4: with a media key present the
        // encrypted hash is exactly derivable — a wrong
        // fileEncSha256 used to be cached for the full
        // 6-hour reuse window, failing every recipient.
        if (descriptor.mediaKey !== undefined && descriptor.fileEncSha256 !== undefined) {
            const expectedEncSha256 = (0, media_js_1.computeMediaEncSha256)(descriptor.mediaKey, 'sticker', webp);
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
                fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input whose fileEncSha256 does not match the uploaded bytes under its mediaKey');
            }
        }
        // HB-974 addendum 2: the locator is held to the same
        // rule the sibling descriptor guards and the downloader
        // enforce, not a bare typeof check.
        // HB-878 addendum 34 (fix1674): that rule is the
        // server-issued domain — the plain predicate refused
        // the auth-query locator the upload itself returns.
        // The normalised form is what the descriptor carries.
        if (descriptor.directPath !== undefined) {
            const normalizedDirectPath = (0, media_js_1.normalizeServerIssuedDirectPath)(descriptor.directPath);
            if (normalizedDirectPath === undefined) {
                fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying a malformed directPath');
            }
            else {
                descriptor.directPath = normalizedDirectPath;
            }
        }
        if (!isCountShape(descriptor.mediaKeyTimestamp)) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying an invalid mediaKeyTimestamp');
        }
        if (!isCountShape(descriptor.fileLength)) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying an invalid fileLength');
        }
        // HB-974 addendum 2: the remaining sticker fields the
        // encoder validates were not guarded at all, so a
        // descriptor carrying e.g. a negative width or a string
        // thumbnail was cached for 6 hours and every send and
        // every retry failed at encode time without ever
        // uploading again. Each check mirrors the encoder's
        // optional-field shape for that field.
        if (!isCountShape(descriptor.width)) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying an invalid width');
        }
        if (!isCountShape(descriptor.height)) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying an invalid height');
        }
        if (descriptor.isAnimated !== undefined && typeof descriptor.isAnimated !== 'boolean') {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying a non-boolean isAnimated');
        }
        if (descriptor.isAvatar !== undefined && typeof descriptor.isAvatar !== 'boolean') {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying a non-boolean isAvatar');
        }
        if (descriptor.isLottie !== undefined && typeof descriptor.isLottie !== 'boolean') {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying a non-boolean isLottie');
        }
        if (descriptor.emojis !== undefined && typeof descriptor.emojis !== 'string') {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying a non-string emojis');
        }
        if (descriptor.caption !== undefined && typeof descriptor.caption !== 'string') {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying a non-string caption');
        }
        if (descriptor.jpegThumbnail !== undefined &&
            (!isBytes(descriptor.jpegThumbnail) || descriptor.jpegThumbnail.length === 0)) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying a jpegThumbnail that is not non-empty bytes');
        }
        // HB-957 addendum 3: the descriptor's own claims
        // about the bytes are cross-checked against the
        // bytes — a fileLength, canvas, animation flag, or
        // mimetype naming a different sticker than the one
        // uploaded was cached and sent as fact for the full
        // reuse window (the fileSha256 cross-check above
        // binds only the hash).
        const canvas = (0, sticker_exif_js_1.webpCanvasSize)(webp);
        if (canvas === undefined) {
            fail('photo-reaction-invalid-upload', 'the uploaded bytes carry no readable webp canvas');
        }
        const canvasSize = canvas;
        if (descriptor.fileLength !== undefined && descriptor.fileLength !== webp.length) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input whose fileLength does not match the uploaded bytes');
        }
        if (descriptor.width !== undefined && descriptor.width !== canvasSize.width) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input whose width does not match the uploaded bytes');
        }
        if (descriptor.height !== undefined && descriptor.height !== canvasSize.height) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input whose height does not match the uploaded bytes');
        }
        if (descriptor.isAnimated !== undefined && descriptor.isAnimated !== (0, exports.isAnimatedWebp)(webp)) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input whose isAnimated does not match the uploaded bytes');
        }
        if (descriptor.mimetype.split(';')[0].toLowerCase() !== 'image/webp') {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input whose mimetype does not name the uploaded webp');
        }
        // HB-1073: metadata the descriptor omits is
        // computed from the bytes in-library and stamped
        // before caching — a descriptor without canvas,
        // animation, or length facts used to send (and
        // cache for 6 hours) a sticker missing the
        // metadata its own bytes prove.
        if (descriptor.width === undefined) {
            descriptor.width = canvasSize.width;
        }
        if (descriptor.height === undefined) {
            descriptor.height = canvasSize.height;
        }
        if (descriptor.isAnimated === undefined && (0, exports.isAnimatedWebp)(webp)) {
            descriptor.isAnimated = true;
        }
        if (descriptor.fileLength === undefined) {
            descriptor.fileLength = webp.length;
        }
        // HB-974 addendum 4: the context fields the snapshot
        // copies (spoiler, mentions, quoted,
        // forwardedNewsletter, groupStatus) were never checked
        // here, so a descriptor the encoder refuses on context
        // grounds (a true spoiler, an empty mention, a malformed
        // quoted stub) entered the 6-hour cache and every send
        // and retry failed at encode time without uploading
        // again. The encoder is the one authority on those
        // fields, so the descriptor must survive it before it
        // may be cached.
        try {
            (0, message_proto_js_1.buildMessageProto)({ sticker: descriptor });
        }
        catch {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input the encoder refuses');
        }
        // HB-698 addendum 25: never refill a cache dispose cleared.
        this.assertNotDisposed();
        this.uploadCache.set(hash, snapshotDescriptor(uploaded));
        return uploaded;
    }
}
exports.PhotoReactions = PhotoReactions;
/**
 * Watches reaction taps and runs a handler for the admitted ones,
 * applying the recorded filters: removed reactions ignored, taps
 * older than 60 seconds ignored, taps inside the cooldown ignored.
 */
class ReactionTapWatcher {
    /** Handler failures observed (isolated and counted). */
    handlerErrorCount = 0;
    lastTapAt = new bounded_map_js_1.BoundedMap({ maxEntries: MAX_COOLDOWN_ENTRIES });
    unsubscribe;
    allow;
    cooldownMs;
    now;
    stopped = false;
    constructor(source, handler, options = {}) {
        // HB-1004 addendum 61: pin onReaction exactly once —
        // validating source.onReaction and then re-reading it
        // for the call let a getter flip to a non-function and
        // escape as a raw TypeError.
        // HB-1004 addendum 175: Array.isArray on a revoked
        // proxy throws — the shape checks are guarded.
        let sourceIsArray = false;
        try {
            sourceIsArray = Array.isArray(source);
        }
        catch {
            fail('reaction-tap-invalid-options', 'ReactionTapWatcher source could not be read (an accessor threw)');
        }
        const onReaction = source && typeof source === 'object' && !sourceIsArray
            ? hostRead(() => source.onReaction, 'reaction-tap-invalid-options', 'ReactionTapWatcher source could not be read (an accessor threw)')
            : undefined;
        // fix2345 (HB-975 addendum 21): a source record, its
        // onReaction port, or the handler carrying a
        // definitive refusal field states its own failure —
        // lawful wiring beside it must not construct, the
        // reaction-tap-invalid-options verdict an error-only
        // port already earns.
        if (hasDefinitiveRefusal(source) ||
            typeof onReaction !== 'function' ||
            !isLiveCallable(onReaction) ||
            hasDefinitiveRefusal(onReaction) ||
            typeof handler !== 'function' ||
            !isLiveCallable(handler) ||
            hasDefinitiveRefusal(handler)) {
            fail('reaction-tap-invalid-options', 'ReactionTapWatcher requires an event source and a handler');
        }
        // HB-831: the options argument is validated like the source
        // and handler — null used to throw a raw TypeError reading
        // .now below (the default only covers undefined).
        let optionsIsArray = false;
        try {
            optionsIsArray = Array.isArray(options);
        }
        catch {
            fail('reaction-tap-invalid-options', 'ReactionTapWatcher options could not be read (an accessor threw)');
        }
        if (!options || typeof options !== 'object' || optionsIsArray || hasDefinitiveRefusal(options)) {
            fail('reaction-tap-invalid-options', 'ReactionTapWatcher options must be an object when present');
        }
        // HB-1004 addendum 61: snapshot the options exactly once.
        // Retaining the caller's object let a later mutation of
        // allow/cooldownMs rewrite admission after construction,
        // and a flipping allow getter escaped handle() raw.
        const allow = hostRead(() => options.allow, 'reaction-tap-invalid-options', 'ReactionTapWatcher options could not be read (an accessor threw)');
        const cooldownMs = hostRead(() => options.cooldownMs, 'reaction-tap-invalid-options', 'ReactionTapWatcher options could not be read (an accessor threw)');
        const nowOption = hostRead(() => options.now, 'reaction-tap-invalid-options', 'ReactionTapWatcher options could not be read (an accessor threw)');
        if (allow !== undefined && (typeof allow !== 'function' || !isLiveCallable(allow) || hasDefinitiveRefusal(allow))) {
            fail('reaction-tap-invalid-options', 'ReactionTapWatcher allow must be a function when present');
        }
        // HB-831 add. 1: a present-but-non-function `now` passed
        // the HB-831 object guard and then threw a raw TypeError
        // out of the first tap event; validate it like the other
        // options. A now that returns garbage is hardened at the
        // call site (see safeNow).
        // HB-1004 addendum 315: a revoked clock passed the
        // typeof gate and safeNow silently degraded to the
        // wall clock, so the tap dedupe window stopped
        // following the host clock. The liveness probe the
        // allow port takes binds the clock too; a live
        // clock that throws or leaves the domain keeps the
        // safeNow call-site hardening.
        if (nowOption !== undefined && (typeof nowOption !== 'function' || !isLiveCallable(nowOption) || hasDefinitiveRefusal(nowOption))) {
            fail('reaction-tap-invalid-options', 'ReactionTapWatcher now must be a function when present');
        }
        // HB-775 addendum 24 (fix1869): allow/now bind to
        // the options object that carried them — bare, a
        // method predicate/clock read this watcher instead
        // of the host's options state.
        this.allow =
            allow === undefined
                ? undefined
                : bindToOwner(allow, options, 'reaction-tap-invalid-options', 'ReactionTapWatcher allow could not be bound to its options');
        this.cooldownMs = sanitizeDelay(cooldownMs);
        this.now =
            nowOption === undefined
                ? Date.now
                : bindToOwner(nowOption, options, 'reaction-tap-invalid-options', 'ReactionTapWatcher now could not be bound to its options');
        const subscribe = onReaction;
        let subscribed;
        try {
            subscribed = subscribe.call(source, (event) => {
                this.handle(event, handler);
            });
        }
        catch (error) {
            throw new errors_js_1.KernelError('runtime/reaction-tap-subscribe-failed', 'the reaction tap source failed to subscribe', {
                reason: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
        // HB-676 addendum 34: an async source answers with a
        // promise of the unsubscribe. Adopt it: a rejection is
        // counted, never orphaned, and a stop() landing before
        // it resolves still unsubscribes the moment it lands.
        // HB-1004 addendum 175: the .then read judging the
        // answer is guarded — a throwing then getter escaped
        // construction as a raw throw with the handler
        // already registered. An unreadable answer refuses
        // construction like a non-function one.
        const thenRead = subscribed !== null && (typeof subscribed === 'object' || typeof subscribed === 'function')
            ? tryReadThen(subscribed)
            : { ok: true, then: undefined };
        if (!thenRead.ok) {
            this.stopped = true;
            fail('reaction-tap-invalid-options', 'ReactionTapWatcher source onReaction must return an unsubscribe function');
        }
        if (typeof subscribed === 'function') {
            // HB-899 addendum 19: the synchronous branch
            // takes the async branch's liveness verdict —
            // a callable proxy whose getPrototypeOf/apply
            // throws passed tryReadThen, was stored
            // verbatim, and stop() could never release
            // the handler from the source.
            // fix2406 (HB-899 addendum 24): an unsubscribe
            // handle carrying a definitive refusal field
            // states its own failure — it takes the
            // invalid-options path a non-function answer
            // takes, and is never stored or called.
            if (!isLiveCallable(subscribed) || hasDefinitiveRefusal(subscribed)) {
                this.stopped = true;
                fail('reaction-tap-invalid-options', 'ReactionTapWatcher source onReaction must return an unsubscribe function');
            }
            // HB-775 addendum 24 (fix1869): the unsubscribe
            // belongs to the source — bind it there, not
            // to this watcher.
            this.unsubscribe = bindToOwner(subscribed, source, 'reaction-tap-invalid-options', 'ReactionTapWatcher unsubscribe could not be bound to its source');
        }
        else if (typeof thenRead.then === 'function') {
            // HB-676 addendum 130: adopt through
            // adoptThenable — native Promise.resolve
            // assimilation discards whatever the foreign
            // then() returns, orphaning a returned
            // rejection from the subscribe thenable.
            void (0, thenable_js_1.adoptThenable)(subscribed).then((resolved) => {
                // fix2406 (HB-899 addendum 24): the async
                // answer's handle takes the same judgement
                // — a definitive handle leaves the watcher
                // stopped inert, like a non-function one.
                if (typeof resolved !== 'function' || !isLiveCallable(resolved) || hasDefinitiveRefusal(resolved)) {
                    // HB-899 addendum 9: an async answer that is
                    // not an unsubscribe leaves the handler
                    // registered with no way to release it —
                    // stop the watcher so the orphaned handler
                    // stays inert, and count the failure.
                    this.handlerErrorCount += 1;
                    this.stopped = true;
                    return;
                }
                // HB-775 addendum 24 (fix1869): bind the
                // async unsubscribe to its source too.
                let boundUnsubscribe;
                try {
                    boundUnsubscribe = resolved.bind(source);
                }
                catch {
                    this.handlerErrorCount += 1;
                    this.stopped = true;
                    return;
                }
                if (this.stopped) {
                    try {
                        // HB-676 addendum 45: isolate an async
                        // unsubscribe's rejection too, not only a
                        // synchronous throw.
                        isolateUnsubscribeResult(boundUnsubscribe());
                    }
                    catch {
                        // Unsubscribe failures are isolated.
                    }
                }
                else {
                    this.unsubscribe = boundUnsubscribe;
                }
            }, () => {
                // HB-676 addendum 130: adoption can also
                // reject on a fulfilment it cannot
                // assimilate (a revoked callable
                // throws on the then read) — that is
                // the same handle-less subscription
                // as a non-function answer, so the
                // watcher stops inert (HB-899
                // addendum 9) instead of leaking the
                // handler live.
                this.handlerErrorCount += 1;
                this.stopped = true;
            });
        }
        else {
            // HB-899 addendum 9: a synchronous non-function
            // answer (42, undefined, null) used to count one
            // handler error — or pass silently — while the
            // handler stayed registered and stop() could
            // never release it. Refuse construction; the
            // stopped flag keeps the already-registered
            // handler inert, which is the only rollback a
            // handle-less subscription allows.
            this.stopped = true;
            fail('reaction-tap-invalid-options', 'ReactionTapWatcher source onReaction must return an unsubscribe function');
        }
    }
    stop() {
        if (this.stopped) {
            return;
        }
        this.stopped = true;
        try {
            // HB-676 addendum 45: an async unsubscribe's rejection
            // must not orphan — settle whatever it returns.
            isolateUnsubscribeResult(this.unsubscribe?.());
        }
        catch {
            // Unsubscribe failures are isolated.
        }
        this.unsubscribe = undefined;
        this.lastTapAt.clear();
    }
    /**
     * The injected clock, hardened (HB-831 add. 1): a now that
     * THROWS when called escaped handle() raw into the event
     * source, a NaN reading failed the staleness check OPEN, and
     * an infinite reading silently dropped every fresh tap.
     * Degrade to the wall clock, the safeNow pattern.
     */
    safeNow() {
        let value;
        try {
            value = this.now();
        }
        catch {
            return Date.now();
        }
        // HB-974 addendum 40: a finite reading outside the
        // epoch-ms domain made every fresh tap read as stale
        // and drop silently — degrade to the wall clock like
        // a non-finite reading.
        return Number.isFinite(value) && value >= 0 && value <= MAX_EPOCH_MS ? value : Date.now();
    }
    handle(event, handler) {
        // HB-1004 addendum 194: Array.isArray on a revoked
        // proxy throws — the shape check itself is guarded,
        // like the constructor's probes (addendum 175). An
        // unreadable event is dropped, never thrown into
        // the event source.
        let eventIsArray = false;
        try {
            eventIsArray = Array.isArray(event);
        }
        catch {
            return;
        }
        if (this.stopped || !event || typeof event !== 'object' || eventIsArray) {
            return;
        }
        // fix2405 (HB-676 addendum 268): a tap event
        // carrying a definitive refusal field states its
        // own failure — dropped like a malformed event,
        // never forwarded to the handler.
        if (hasDefinitiveRefusal(event)) {
            return;
        }
        // HB-1004 addendum 171: the event fields are host
        // reads — a throwing removed/timestampMs getter
        // escaped handle() raw into the event source. An
        // unreadable event is dropped, like a malformed one.
        let removed;
        let timestampMs;
        let key;
        let reactor;
        let emoji;
        let keyChat;
        let keyId;
        let keyParticipant;
        let keyFromMe;
        try {
            removed = event.removed;
            timestampMs = event.timestampMs;
            key = event.key;
            reactor = event.reactor;
            emoji = event.emoji;
            if (key !== null && typeof key === 'object' && !Array.isArray(key)) {
                const record = key;
                keyChat = record['chat'];
                keyId = record['id'];
                keyParticipant = record['participant'];
                keyFromMe = record['fromMe'];
            }
        }
        catch {
            return;
        }
        // fix2405 (HB-676 addendum 268): the key record
        // takes the same judgement — a definitive key
        // drops the tap like a malformed one.
        if (hasDefinitiveRefusal(key)) {
            return;
        }
        // HB-676 addendum 105: removed is a boolean in the tap
        // contract — a truthy non-boolean is a malformed event,
        // dropped like an unreadable one, not judged a live tap
        // the handler then reacts to after a withdrawal.
        if (removed !== undefined && typeof removed !== 'boolean') {
            return;
        }
        if (removed === true) {
            return;
        }
        if (typeof timestampMs !== 'number' || !Number.isFinite(timestampMs)) {
            return;
        }
        // HB-676 addendum 121: the key, reactor and emoji
        // take the same malformed gate — an event without
        // a key used to share one cooldown bucket with
        // every other keyless tap, a numeric reactor
        // collided with its string spelling, and a
        // non-string emoji reached the handler verbatim.
        // HB-982 addendum 123 + HB-858 addendum 16: the
        // identity is bound and capped like the send
        // path binds its target (requireKey) — a 1 MiB
        // reactor was retained whole as a cooldown key,
        // ghost chats/reactors reached the handler, and
        // a 100.000-char emoji carrying ESC + bidi
        // overrides rode verbatim. Caps are judged
        // before the control scans.
        if (typeof reactor !== 'string' ||
            reactor.length === 0 ||
            reactor.length > 256 ||
            !(0, message_proto_js_1.isDigitUserAddress)(reactor) ||
            typeof emoji !== 'string' ||
            emoji.length === 0 ||
            emoji.length > 256 ||
            EMOJI_CONTROL.test(emoji) ||
            typeof keyChat !== 'string' ||
            keyChat.length === 0 ||
            keyChat.length > 256 ||
            !isDigitChatAddress(keyChat) ||
            typeof keyId !== 'string' ||
            keyId.length === 0 ||
            keyId.length > 1024 ||
            CONTROL_OR_SPACE.test(keyId) ||
            (keyParticipant !== undefined &&
                (typeof keyParticipant !== 'string' ||
                    keyParticipant.length === 0 ||
                    keyParticipant.length > 256 ||
                    !(0, message_proto_js_1.isDigitUserAddress)(keyParticipant))) ||
            (keyFromMe !== undefined && typeof keyFromMe !== 'boolean')) {
            return;
        }
        // HB-1004 addendum 277 + HB-858 addendum 16: the
        // allow predicate and the handler receive the
        // pinned snapshot, never the live event — a
        // flipping getter answered one identity at the
        // gate and another at the handler.
        const pinnedEvent = {
            key: {
                chat: keyChat,
                id: keyId,
                ...(typeof keyFromMe === 'boolean' ? { fromMe: keyFromMe } : {}),
                ...(typeof keyParticipant === 'string' ? { participant: keyParticipant } : {})
            },
            emoji: emoji,
            reactor: reactor,
            ...(removed !== undefined ? { removed: removed } : {}),
            timestampMs: timestampMs
        };
        // HB-831 addendum 2: freshness is judged both ways
        // from one clock reading — a tap stamped beyond the
        // future-skew bound is dropped like a stale one
        // instead of staying fresh until its stamp aged in.
        const now = this.safeNow();
        if (timestampMs - now > REACTION_TAP_MAX_FUTURE_SKEW_MS || now - timestampMs > exports.REACTION_TAP_MAX_AGE_MS) {
            return;
        }
        if (this.allow === undefined || !this.safeAllow(pinnedEvent)) {
            return;
        }
        const cooldownMs = this.cooldownMs;
        if (cooldownMs > 0) {
            // HB-676 addendum 121: the bucket keys on the
            // pinned, judged identity above — re-reading
            // the event here let a flipping getter move
            // the tap into another message's bucket.
            const tapKey = `${reactor}\u0000${keyChat}\u0000${keyId}`;
            const last = this.lastTapAt.get(tapKey);
            if (last !== undefined && now - last < cooldownMs) {
                return;
            }
            this.lastTapAt.set(tapKey, now);
        }
        try {
            // Adopt any thenable through Promise.resolve: a
            // thenable without catch, or a catch returning a
            // rejected promise, must not orphan a rejection.
            void (0, thenable_js_1.adoptThenable)(handler(pinnedEvent)).then(undefined, () => {
                this.handlerErrorCount += 1;
            });
        }
        catch {
            this.handlerErrorCount += 1;
        }
    }
    safeAllow(event) {
        try {
            return this.allow?.(event) === true;
        }
        catch {
            return false;
        }
    }
}
exports.ReactionTapWatcher = ReactionTapWatcher;
//# sourceMappingURL=photo-reactions.js.map