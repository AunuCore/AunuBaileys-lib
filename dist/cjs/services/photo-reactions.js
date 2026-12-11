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
const errors_js_1 = require("../kernel/errors.js");
const bounded_map_js_1 = require("../store/bounded-map.js");
const media_js_1 = require("./media.js");
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`runtime/${code}`, message, context);
};
/** Recorded cap: at most 30 distinct reactions on one message. */
exports.MAX_PHOTO_REACTIONS = 30;
/** Recorded upload reuse window: 6 hours. */
exports.PHOTO_REACTION_CACHE_TTL_MS = 6 * 60 * 60 * 1_000;
/** Recorded tap freshness window: reactions older than 60 seconds are ignored. */
exports.REACTION_TAP_MAX_AGE_MS = 60_000;
const MAX_UPLOAD_CACHE_ENTRIES = 500;
const MAX_COOLDOWN_ENTRIES = 1_000;
const MAX_DELAY_MS = 60_000;
// HB-974 addendum 3 + HB-1018 addendum 25: whitespace or C0/DEL
// control anywhere in an identifier/locator is refused — padded
// values used to be sent verbatim and cached for the reuse window.
const CONTROL_OR_SPACE = /[\s\u0000-\u001f\u007f]/;
const CONTROL = /[\u0000-\u001f\u007f]/;
// ---- webp inspection ---------------------------------------------------------
/**
 * Whether the bytes are a webp image at all: the RIFF container with
 * the WEBP form type. A pure format check — never throws.
 */
const isWebp = (bytes) => {
    if (!(bytes instanceof Uint8Array) || bytes.length < 12) {
        return false;
    }
    return (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
        bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50);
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
    const data = bytes;
    // Walk the RIFF chunks: FourCC + little-endian size, padded to even.
    let offset = 12;
    while (offset + 8 <= data.length) {
        const fourCc = String.fromCharCode(data[offset], data[offset + 1], data[offset + 2], data[offset + 3]);
        const size = data[offset + 4] | (data[offset + 5] << 8) | (data[offset + 6] << 16) | (data[offset + 7] << 24);
        if (fourCc === 'ANIM') {
            return true;
        }
        if (fourCc === 'VP8X' && size >= 1) {
            const flags = data[offset + 8];
            if ((flags & 0x02) !== 0) {
                return true;
            }
        }
        if (size < 0) {
            return false;
        }
        offset += 8 + size + (size % 2);
    }
    return false;
};
exports.isAnimatedWebp = isAnimatedWebp;
const sanitizeCount = (value, fallback) => {
    if (value === undefined) {
        return fallback;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) {
        fail('photo-reaction-invalid-options', 'count must be a finite number of at least 1', { count: String(value) });
    }
    return Math.min(exports.MAX_PHOTO_REACTIONS, Math.floor(value));
};
const sanitizeDelay = (value) => {
    if (value === undefined) {
        return 0;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        fail('photo-reaction-invalid-options', 'delayMs must be a finite non-negative number', { delayMs: String(value) });
    }
    return Math.min(MAX_DELAY_MS, Math.floor(value));
};
const requireKey = (key) => {
    if (!key || typeof key !== 'object') {
        fail('photo-reaction-invalid-key', 'a sticker reaction needs the target message key object');
    }
    // HB-1004 addendum 1: snapshot the key fields exactly once
    // and return the snapshot. Returning the caller's live
    // object let a mutation during the prepare await retarget
    // the reaction to a chat that was never validated.
    const record = key;
    const chat = record['chat'];
    const id = record['id'];
    const fromMe = record['fromMe'];
    const participant = record['participant'];
    // HB-1018 addendum 17: whitespace-only is empty — a blank
    // chat used to receive the reaction as a false success,
    // and a blank participant names no sender either.
    if (typeof chat !== 'string' ||
        chat.trim().length === 0 ||
        CONTROL.test(chat) ||
        typeof id !== 'string' ||
        id.trim().length === 0 ||
        CONTROL.test(id) ||
        (typeof participant === 'string' && (participant.trim().length === 0 || CONTROL.test(participant)))) {
        fail('photo-reaction-invalid-key', 'the target message key needs a non-empty chat and id');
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
const snapshotDescriptor = (descriptor) => {
    const record = descriptor;
    const copy = {};
    for (const field of DESCRIPTOR_FIELDS) {
        const value = record[field];
        if (value === undefined) {
            continue;
        }
        copy[field] =
            value instanceof Uint8Array ? new Uint8Array(value) : Array.isArray(value) ? value.slice(0, 256) : value;
    }
    return copy;
};
/**
 * HB-974 addendum 2: the exact shape the proto encoder's
 * optional-count fields accept (finite, non-negative, within
 * the safe-integer bound) — the descriptor guard mirrors it
 * so nothing the encoder would refuse enters the cache.
 */
const isCountShape = (value) => value === undefined ||
    (typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER);
const defaultSleep = (ms) => new Promise((resolve) => {
    setTimeout(resolve, ms);
});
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
    disposed = false;
    constructor(options) {
        // HB-1004 addendum 1: snapshot the ports exactly once;
        // retaining the caller's options object let a later
        // mutation swap the upload/send ports mid-flight.
        const upload = options && typeof options === 'object' ? options.upload : undefined;
        const send = options && typeof options === 'object' ? options.send : undefined;
        const convertToSticker = options && typeof options === 'object' ? options.convertToSticker : undefined;
        const sleepOption = options && typeof options === 'object' ? options.sleep : undefined;
        const nowOption = options && typeof options === 'object' ? options.now : undefined;
        if (typeof upload !== 'function' || typeof send !== 'function') {
            fail('photo-reaction-invalid-options', 'PhotoReactions requires upload and send ports');
        }
        // HB-676 addendum 7: the injected sleep is validated like
        // the upload/send ports — a truthy non-function sleep used
        // to pass construction and escape the send loop as a raw
        // "sleep is not a function" TypeError with no code.
        if (sleepOption !== undefined && typeof sleepOption !== 'function') {
            fail('photo-reaction-invalid-options', 'PhotoReactions sleep must be a function when supplied');
        }
        if (convertToSticker !== undefined && typeof convertToSticker !== 'function') {
            fail('photo-reaction-invalid-options', 'PhotoReactions convertToSticker must be a function when supplied');
        }
        if (nowOption !== undefined && typeof nowOption !== 'function') {
            fail('photo-reaction-invalid-options', 'PhotoReactions now must be a function when supplied');
        }
        this.options = {
            upload: upload,
            send: send,
            ...(convertToSticker !== undefined ? { convertToSticker } : {}),
            ...(sleepOption !== undefined ? { sleep: sleepOption } : {}),
            ...(nowOption !== undefined ? { now: nowOption } : {})
        };
        this.uploadCache = new bounded_map_js_1.BoundedMap({
            maxEntries: MAX_UPLOAD_CACHE_ENTRIES,
            ttlMs: exports.PHOTO_REACTION_CACHE_TTL_MS,
            ...(nowOption !== undefined ? { now: nowOption } : {})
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
        const rawOptions = opts ?? {};
        const countOption = rawOptions.count;
        const delayOption = rawOptions.delayMs;
        const options = {
            ...(countOption !== undefined ? { count: countOption } : {}),
            ...(delayOption !== undefined ? { delayMs: delayOption } : {})
        };
        const target = requireKey(key);
        // HB-982 addendum 11: iterate the caller's list in place
        // (the loop is synchronous, so nothing can mutate it
        // mid-scan) instead of spreading thousands of buffers
        // before the distinct cap is even consulted.
        const list = Array.isArray(stickers) ? stickers : [stickers];
        if (list.length === 0) {
            fail('photo-reaction-invalid-input', 'sendStickerReaction needs at least one sticker buffer');
        }
        // Distinct stickers only, in first-seen order, capped at the
        // recorded 30.
        const distinct = [];
        const seen = new Set();
        for (const item of list) {
            if (!(item instanceof Uint8Array) || item.length === 0) {
                fail('photo-reaction-invalid-input', 'every sticker must be a non-empty Uint8Array');
            }
            // HB-1004 addendum 1: copy the bytes the distinct
            // verdict was computed from. Keeping the caller's
            // buffer let a mutation during the first prepare
            // await turn the second sticker into a copy of the
            // first, sent twice from cache as if distinct.
            const snapshot = new Uint8Array(item);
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
        const capped = distinct;
        const count = sanitizeCount(options.count, capped.length);
        const delayMs = sanitizeDelay(options.delayMs);
        const sleep = this.options.sleep ?? defaultSleep;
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
                // never the raw host throw.
                try {
                    await sleep(delayMs);
                }
                catch (error) {
                    throw new errors_js_1.KernelError('service/photo-reaction-sleep-failed', 'the photo-reaction sleep port failed', {
                        reason: error instanceof Error ? error.message : String(error)
                    });
                }
            }
            // HB-698 addendum 25: re-checked before every send,
            // which is after the sleep await above and after the
            // previous send await — a dispose landing in either
            // stops the next reaction instead of letting it go.
            this.assertNotDisposed();
            const sticker = prepared[index % prepared.length];
            await this.options.send(target.chat, { sticker });
            sent += 1;
        }
        return sent;
    }
    /** Clear the upload cache and refuse further sends. */
    dispose() {
        this.disposed = true;
        this.uploadCache.clear();
        this.prepareInFlight.clear();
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
                webp = await this.options.convertToSticker(bytes);
            }
            catch (error) {
                throw new errors_js_1.KernelError('service/sticker-conversion-failed', 'the sticker converter port failed', {
                    reason: error instanceof Error ? error.message : String(error)
                });
            }
            // HB-698 addendum 25: a dispose during the converter
            // await stops before the upload is even started.
            this.assertNotDisposed();
            if (!(0, exports.isWebp)(webp)) {
                fail('photo-reaction-conversion-failed', 'the converter port did not return webp bytes');
            }
        }
        // HB-868: same wrap for the upload port — its rejection used
        // to escape raw while a malformed upload RESULT was already
        // guarded just below.
        let uploaded;
        try {
            uploaded = await this.options.upload(webp);
        }
        catch (error) {
            throw new errors_js_1.KernelError('service/sticker-upload-failed', 'the sticker upload port failed', {
                reason: error instanceof Error ? error.message : String(error)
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
        if (!(descriptor.fileSha256 instanceof Uint8Array) || descriptor.fileSha256.length !== 32) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying no 32-byte fileSha256');
        }
        if (descriptor.fileEncSha256 !== undefined &&
            (!(descriptor.fileEncSha256 instanceof Uint8Array) || descriptor.fileEncSha256.length !== 32)) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying a fileEncSha256 that is not 32 bytes');
        }
        if (descriptor.mediaKey !== undefined && (!(descriptor.mediaKey instanceof Uint8Array) || descriptor.mediaKey.length !== 32)) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying a mediaKey that is not 32 bytes');
        }
        // HB-974 addendum 2: the locator is held to the same
        // rule the sibling descriptor guards and the downloader
        // enforce, not a bare typeof check.
        if (descriptor.directPath !== undefined && !(0, media_js_1.isValidMediaDirectPath)(descriptor.directPath)) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying a malformed directPath');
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
            (!(descriptor.jpegThumbnail instanceof Uint8Array) || descriptor.jpegThumbnail.length === 0)) {
            fail('photo-reaction-invalid-upload', 'the upload port answered with a sticker input carrying a jpegThumbnail that is not non-empty bytes');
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
        const onReaction = source && typeof source === 'object' ? source.onReaction : undefined;
        if (typeof onReaction !== 'function' || typeof handler !== 'function') {
            fail('reaction-tap-invalid-options', 'ReactionTapWatcher requires an event source and a handler');
        }
        // HB-831: the options argument is validated like the source
        // and handler — null used to throw a raw TypeError reading
        // .now below (the default only covers undefined).
        if (!options || typeof options !== 'object') {
            fail('reaction-tap-invalid-options', 'ReactionTapWatcher options must be an object when present');
        }
        // HB-1004 addendum 61: snapshot the options exactly once.
        // Retaining the caller's object let a later mutation of
        // allow/cooldownMs rewrite admission after construction,
        // and a flipping allow getter escaped handle() raw.
        const allow = options.allow;
        const cooldownMs = options.cooldownMs;
        const nowOption = options.now;
        if (allow !== undefined && typeof allow !== 'function') {
            fail('reaction-tap-invalid-options', 'ReactionTapWatcher allow must be a function when present');
        }
        // HB-831 add. 1: a present-but-non-function `now` passed
        // the HB-831 object guard and then threw a raw TypeError
        // out of the first tap event; validate it like the other
        // options. A now that returns garbage is hardened at the
        // call site (see safeNow).
        if (nowOption !== undefined && typeof nowOption !== 'function') {
            fail('reaction-tap-invalid-options', 'ReactionTapWatcher now must be a function when present');
        }
        this.allow = allow;
        this.cooldownMs = sanitizeDelay(cooldownMs);
        this.now = nowOption ?? Date.now;
        const subscribe = onReaction;
        let subscribed;
        try {
            subscribed = subscribe.call(source, (event) => {
                this.handle(event, handler);
            });
        }
        catch (error) {
            throw new errors_js_1.KernelError('runtime/reaction-tap-subscribe-failed', 'the reaction tap source failed to subscribe', {
                reason: error instanceof Error ? error.message : String(error)
            });
        }
        // HB-676 addendum 34: an async source answers with a
        // promise of the unsubscribe. Adopt it: a rejection is
        // counted, never orphaned, and a stop() landing before
        // it resolves still unsubscribes the moment it lands.
        if (typeof subscribed === 'function') {
            this.unsubscribe = subscribed;
        }
        else if (subscribed !== undefined &&
            subscribed !== null &&
            (typeof subscribed === 'object' || typeof subscribed === 'function') &&
            typeof subscribed.then === 'function') {
            void Promise.resolve(subscribed).then((resolved) => {
                if (typeof resolved !== 'function') {
                    if (resolved !== undefined) {
                        this.handlerErrorCount += 1;
                    }
                    return;
                }
                if (this.stopped) {
                    try {
                        ;
                        resolved();
                    }
                    catch {
                        // Unsubscribe failures are isolated.
                    }
                }
                else {
                    this.unsubscribe = resolved;
                }
            }, () => {
                this.handlerErrorCount += 1;
            });
        }
        else if (subscribed !== undefined) {
            this.handlerErrorCount += 1;
        }
    }
    stop() {
        if (this.stopped) {
            return;
        }
        this.stopped = true;
        try {
            this.unsubscribe?.();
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
        return Number.isFinite(value) ? value : Date.now();
    }
    handle(event, handler) {
        if (this.stopped || !event || typeof event !== 'object') {
            return;
        }
        if (event.removed === true) {
            return;
        }
        if (typeof event.timestampMs !== 'number' || !Number.isFinite(event.timestampMs)) {
            return;
        }
        if (this.safeNow() - event.timestampMs > exports.REACTION_TAP_MAX_AGE_MS) {
            return;
        }
        if (this.allow === undefined || !this.safeAllow(event)) {
            return;
        }
        const cooldownMs = this.cooldownMs;
        if (cooldownMs > 0) {
            const tapKey = `${event.reactor}\u0000${event.key?.chat ?? ''}\u0000${event.key?.id ?? ''}`;
            const last = this.lastTapAt.get(tapKey);
            const now = this.safeNow();
            if (last !== undefined && now - last < cooldownMs) {
                return;
            }
            this.lastTapAt.set(tapKey, now);
        }
        try {
            // Adopt any thenable through Promise.resolve: a
            // thenable without catch, or a catch returning a
            // rejected promise, must not orphan a rejection.
            void Promise.resolve(handler(event)).catch(() => {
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