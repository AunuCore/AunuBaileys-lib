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
const media_inspect_js_1 = require("./media-inspect.js");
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
// HB-1004 addendum 350: typeof alone answers 'function' for a
// revoked callable Proxy, yet every call on it throws — a dead
// upload/convert port reported a port failure where an absent
// port takes the invalid-request / invalid-sticker verdict.
const isLiveFunction = (value) => {
    if (typeof value !== 'function') {
        return false;
    }
    try {
        Object.getPrototypeOf(value);
        return true;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 350: the shape probes ran unguarded —
// Array.isArray and instanceof run a revoked proxy's
// getPrototypeOf trap and throw raw, past every structured
// verdict this builder owes.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
const isBytesValue = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
// fix2188 (HB-957 addendum 15): a record or bytes value
// carrying a definitive refusal field — acknowledged:false
// or a present, non-empty error/errors — states its own
// failure, so lawful material riding beside it (a
// descriptor, converted bytes, a thumbnail) must not be
// read as success. A throwing accessor is unreadable,
// hence refused, never a raw escape.
const hasDefinitiveRefusal = (value) => {
    try {
        // fix2348 (HB-957 addendum 24): a port function is a
        // record for this judgement too — an upload, convert,
        // thumbnail, or clock function carrying the field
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
// HB-1004 addendum 363: a bare instanceof on a thrown
// revoked proxy throws afresh inside the catch — the
// guarded probe the sibling media surfaces carry.
const isKernelError = (value) => {
    try {
        return value instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
/** One host-object field read under guard: a throwing accessor answers the site's structured refusal, never a raw throw (HB-1004 addendum 350). */
const hostRead = (read, what) => {
    try {
        return read();
    }
    catch (error) {
        if (isKernelError(error)) {
            throw error;
        }
        return fail('invalid-request', `${what} could not be read (an accessor threw)`);
    }
};
/**
 * HB-729 addendum 57 (fix1763): a typo'd key on the pack
 * request, ports, or a sticker source (`captin`, `thumbail`,
 * `emojies`, `portTimeout`) was silently dropped and the pack
 * built and uploaded without the facet the host named — keys
 * outside the recorded set refuse before the first upload,
 * the sibling sticker surfaces' closed-keys discipline.
 */
const rejectUnknownPackKeys = (record, known, what) => {
    let keys;
    try {
        keys = Object.keys(record);
    }
    catch {
        return fail('invalid-request', `${what} could not be read`);
    }
    for (const key of keys) {
        if (!known.has(key)) {
            const echoedKey = (0, safe_render_js_1.sliceWellFormed)(key, 512);
            return fail('invalid-request', `${what} received an unrecognised key: ${echoedKey}`, { key: echoedKey });
        }
    }
};
const STICKER_PACK_REQUEST_KEYS = new Set([
    'name',
    'publisher',
    'stickerPackId',
    'packDescription',
    'caption',
    'stickers',
    'cover'
]);
const STICKER_PACK_PORT_KEYS = new Set(['upload', 'convert', 'thumbnail', 'nowSeconds', 'portTimeoutMs']);
const STICKER_PACK_SOURCE_KEYS = new Set(['bytes', 'emojis']);
/**
 * HB-775 addendum 3 (fix1792): bind a live host port to the
 * ports object that carried it — a method port using `this`
 * otherwise received undefined (convert/thumbnail) or the
 * wrong owner and its failure was swallowed as a skipped
 * sticker. A dead (revoked) port passes through unbound so
 * the existing liveness verdicts keep their codes.
 */
const bindPackPort = (port, owner) => {
    // fix2348 (HB-957 addendum 24): a convert, thumbnail,
    // or clock port carrying a definitive refusal field
    // states its own failure — it is not bound or called,
    // the invalid-request verdict an error-only port earns.
    if (hasDefinitiveRefusal(port)) {
        return fail('invalid-request', 'a stickerPack port carried a definitive refusal');
    }
    if (!isLiveFunction(port)) {
        return port;
    }
    try {
        return port.bind(owner);
    }
    catch {
        return fail('invalid-request', 'stickerPack ports could not be bound to their owner');
    }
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
// fix2613-fix2616 (HB-957 addenda 31-34): the answer carrier
// itself takes the definitive judgement before adoption sheds
// its fields — a lawful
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
                const answer = start();
                // fix2613-fix2616: judge the answer carrier
                // before adopting it — a definitive Promise
                // resolves here as the error-only answer its
                // slot already judges (unusable conversion,
                // invalid upload descriptor, or the soft
                // no-thumbnail degradation), and its
                // settlement is swallowed so a late rejection
                // cannot orphan.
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
    catch (error) {
        if (isKernelError(error)) {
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
/** Plain-file-name domain ceiling for a ZIP entry name, the tree's shared file-name bound. */
const MAX_ENTRY_NAME_LENGTH = 255;
/** General-purpose bit 11: the entry name is UTF-8, not CP437 (HB-982 addendum 184). */
const ZIP_UTF8_NAME_FLAG = 0x0800;
/**
 * HB-982 addendum 183: an entry name takes the
 * plain-file-name domain the pack id already takes — an
 * empty, duplicate, separator-bearing or control-bearing
 * name used to ride into the archive, where a naive
 * extractor writes a traversal entry outside its target
 * directory or picks one of two same-named entries. A
 * lone surrogate is not well-formed text a file name can
 * carry (the run-3047 note absorbed here).
 */
const isPlainEntryName = (name) => name.trim().length > 0 &&
    name.length <= MAX_ENTRY_NAME_LENGTH &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !FILE_NAME_CONTROL.test(name) &&
    !(0, safe_render_js_1.hasLoneSurrogate)(name);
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
    // fix2236 (HB-957 addendum 18): an entries array
    // carrying a definitive refusal field states its own
    // failure — no pack archive is built from a list the
    // caller declared failed, with the invalid-zip
    // verdict an error-only entry already earns.
    if (hasDefinitiveRefusal(entries)) {
        return fail('invalid-zip', 'a stored ZIP entry list carried a definitive refusal');
    }
    // HB-982 addendum 197: the entry count is pinned and
    // judged once, before the walk — the gate used to read
    // a live length the walk's own entry getters could
    // grow past 65535 mid-walk, and the end record then
    // re-read that grown length into a uint16 count that
    // truncated (65537 read back as 1) beside a central
    // directory of 65537 records: a corrupt ZIP returned
    // as success. The walk runs by index under the pin
    // and the end record carries the walked count.
    let pinnedCount;
    try {
        pinnedCount = isArrayValue(entries) ? entries.length : undefined;
    }
    catch {
        return fail('invalid-zip', 'a stored ZIP carries at most 65535 entries', { count: 'unknown' });
    }
    if (!Number.isSafeInteger(pinnedCount) || pinnedCount < 0 || pinnedCount > 0xffff) {
        return fail('invalid-zip', 'a stored ZIP carries at most 65535 entries', {
            count: typeof pinnedCount === 'number' ? pinnedCount : 'unknown'
        });
    }
    const entryCount = pinnedCount;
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
    const seenNames = new Set();
    let examined = 0;
    for (let index = 0; index < entryCount; index++) {
        examined += 1;
        if (examined > entryCount) {
            return fail('invalid-zip', 'a stored ZIP entry list changed length while it was read');
        }
        // HB-1004 addendum 350: entry fields are read under
        // guard — a revoked entry or bytes proxy threw raw
        // out of the name/bytes probes. The pinned index
        // read joins the same guard (HB-982 addendum 197):
        // a hostile entry list must not throw raw from
        // the slot read either.
        let entryRaw;
        let entryNameRaw;
        let entryBytesRaw;
        try {
            const entry = entries[index];
            entryRaw = entry;
            entryNameRaw = entry?.name;
            entryBytesRaw = entry?.bytes;
        }
        catch {
            return fail('invalid-zip', 'stored ZIP entries need a name and bytes');
        }
        // fix2236 (HB-957 addendum 18): an entry record or
        // its bytes carrying a definitive refusal field
        // states its own failure — the intrinsic copy below
        // would shed the field and bundle the entry as
        // stored pack material.
        if (hasDefinitiveRefusal(entryRaw) || hasDefinitiveRefusal(entryBytesRaw)) {
            return fail('invalid-zip', 'a stored ZIP entry carried a definitive refusal');
        }
        if (typeof entryNameRaw !== 'string' || !isBytesValue(entryBytesRaw)) {
            return fail('invalid-zip', 'stored ZIP entries need a name and bytes');
        }
        const entryName = entryNameRaw;
        if (!isPlainEntryName(entryName) || seenNames.has(entryName)) {
            return fail('invalid-zip', 'a stored ZIP entry name must be a distinct plain file name');
        }
        seenNames.add(entryName);
        const nameBytes = encoder.encode(entryName);
        if (nameBytes.byteLength > 0xffff) {
            return fail('invalid-zip', 'a stored ZIP entry name exceeds the uint16 header domain', {
                nameBytes: nameBytes.byteLength
            });
        }
        // HB-982 addendum 184: without bit 11 a ZIP reader
        // decodes the name as CP437 — a UTF-8 name written
        // without the flag surfaced as mojibake, so the
        // tray entry the proto names was never found. The
        // flag is per entry: a pure-ASCII name keeps the
        // plain header its bytes already describe.
        const nameFlags = nameBytes.some((byte) => byte >= 0x80) ? ZIP_UTF8_NAME_FLAG : 0;
        const entryBytes = (0, safe_render_js_1.copyIntrinsicBytes)(entryBytesRaw);
        if (entryBytes.byteLength > 0xffffffff) {
            return fail('invalid-zip', 'a stored ZIP entry exceeds the uint32 header domain');
        }
        const crc = crc32(entryBytes);
        const local = new DataView(new ArrayBuffer(30));
        local.setUint32(0, 0x04034b50, true);
        local.setUint16(4, 20, true);
        local.setUint16(6, nameFlags, true);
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
        header.setUint16(8, nameFlags, true);
        header.setUint16(12, 0x21, true);
        header.setUint32(16, crc, true);
        header.setUint32(20, entryBytes.byteLength, true);
        header.setUint32(24, entryBytes.byteLength, true);
        header.setUint16(28, nameBytes.byteLength, true);
        header.setUint32(42, localOffset, true);
        central.push(new Uint8Array(header.buffer), nameBytes);
    }
    if (examined !== entryCount) {
        return fail('invalid-zip', 'a stored ZIP entry list changed length while it was read');
    }
    const centralOffset = offset;
    for (const chunk of central) {
        push(chunk);
    }
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, examined, true);
    end.setUint16(10, examined, true);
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
/** Encoder string domain ceiling for pack name/publisher (the reqString cap). */
const MAX_PACK_TEXT_LENGTH = 262_144;
/** Encoder media-text domain for caption/packDescription (the optMediaText cap + control refusal). */
const MAX_PACK_MEDIA_TEXT_LENGTH = 65_536;
const PACK_MEDIA_TEXT_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]/;
/** Encoder emoji caps: unique entries per sticker, and across the pack. */
const MAX_PACK_STICKER_EMOJIS = 64;
const MAX_PACK_EMOJIS_TOTAL = 1024;
const reqPackText = (value, what) => {
    // HB-1043 addendum 51: name/publisher take the
    // encoder's string domain (non-empty, well-formed,
    // capped) here, before any upload — a lone
    // surrogate or an over-cap name used to build and
    // upload whole, then meet the encoder's refusal
    // with the blob already orphaned.
    if (typeof value !== 'string' ||
        value.trim().length === 0 ||
        value.length > MAX_PACK_TEXT_LENGTH ||
        (0, safe_render_js_1.hasLoneSurrogate)(value)) {
        return fail('invalid-request', `${what} must be a non-blank well-formed string of at most ${MAX_PACK_TEXT_LENGTH} characters`);
    }
    return value;
};
/**
 * HB-1043 addendum 51: caption/packDescription take
 * the encoder's media-text domain (well-formed,
 * capped, no control or bidi marks) at request
 * snapshot time — they were read after the upload
 * and stamped verbatim, so an out-of-domain caption
 * orphaned the uploaded blob and a caller mutation
 * during the upload swapped the returned text.
 */
const reqPackMediaText = (value, what) => {
    if (value === undefined) {
        return undefined;
    }
    if (typeof value !== 'string' ||
        value.length > MAX_PACK_MEDIA_TEXT_LENGTH ||
        (0, safe_render_js_1.hasLoneSurrogate)(value) ||
        PACK_MEDIA_TEXT_CONTROL.test(value)) {
        return fail('invalid-request', `${what} must be display text within the media text cap, without control or bidi marks`);
    }
    return value;
};
/**
 * HB-1043 addendum 51: one sticker's emojis are
 * snapshotted into a fresh array under the
 * encoder's domain (well-formed strings, the
 * per-sticker unique cap) — the caller's array rode
 * by reference into the returned input, so a
 * mutation during or after the build changed the
 * pack, and a non-string entry met the encoder's
 * refusal only after the upload landed. The length
 * is pinned once and entries are read by index, so
 * a length that changes between reads cannot widen
 * the snapshot past the judgement.
 */
const snapshotPackEmojis = (value, what) => {
    if (value === undefined) {
        return undefined;
    }
    if (!isArrayValue(value) || hasDefinitiveRefusal(value)) {
        return fail('invalid-request', `${what} must be an array of strings`);
    }
    const pinnedLength = value.length;
    // HB-982 addendum 208 (fix1794): the examined budget binds
    // before the walk, as on the sibling mention/emoji
    // snapshots — 50000 copies of one emoji passed the distinct
    // cap and materialised whole into the uploaded pack input.
    if (!Number.isSafeInteger(pinnedLength) ||
        pinnedLength < 0 ||
        pinnedLength > MAX_PACK_STICKER_EMOJIS * 64) {
        return fail('invalid-request', `${what} carries at most ${MAX_PACK_STICKER_EMOJIS * 64} examined entries`);
    }
    const snapshot = [];
    const seen = new Set();
    for (let index = 0; index < pinnedLength; index += 1) {
        const emoji = value[index];
        if (typeof emoji !== 'string' || (0, safe_render_js_1.hasLoneSurrogate)(emoji)) {
            return fail('invalid-request', `${what} entries must be well-formed strings`);
        }
        // Dedupe during the walk (first-wins): the snapshot
        // carries unique emojis only.
        if (!seen.has(emoji)) {
            seen.add(emoji);
            if (seen.size > MAX_PACK_STICKER_EMOJIS) {
                return fail('invalid-request', `${what} carries at most ${MAX_PACK_STICKER_EMOJIS} distinct emojis`);
            }
            snapshot.push(emoji);
        }
    }
    return snapshot;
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
const toWebP = async (snapshot, convert, timeoutMs, what, maxConvertedBytes, overCapCode) => {
    if ((0, sticker_exif_js_1.isWebPBuffer)(snapshot)) {
        return snapshot;
    }
    // HB-1004 addendum 350: a present-but-dead conversion
    // port is no conversion port — it used to surface as a
    // port failure instead of the absent-port verdict.
    if (!isLiveFunction(convert)) {
        return fail('invalid-sticker', `${what} is not WebP and no conversion port was supplied`);
    }
    const convertedRaw = await awaitPortBounded(() => convert((0, safe_render_js_1.copyIntrinsicBytes)(snapshot)), timeoutMs, `${what} conversion`);
    if (!isBytesValue(convertedRaw)) {
        return fail('invalid-sticker', `${what} conversion did not produce WebP bytes`);
    }
    // fix2188 (HB-957 addendum 15): converted bytes
    // carrying a definitive refusal field are a failed
    // conversion, however lawful the WebP beside it reads.
    if (hasDefinitiveRefusal(convertedRaw)) {
        return fail('invalid-sticker', `${what} conversion carried a definitive refusal`);
    }
    // fix2123 (HB-982 addendum 250): the converted cap is
    // judged from the intrinsic length before the snapshot
    // copy — an over-cap conversion used to be copied whole
    // only for the caller's cap to refuse it.
    if ((0, safe_render_js_1.intrinsicByteLength)(convertedRaw) > maxConvertedBytes) {
        return fail(overCapCode, `${what} conversion exceeds the ${maxConvertedBytes}-byte cap`);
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
    if (!isBytesValue(value) || (0, safe_render_js_1.intrinsicByteLength)(value) !== 32) {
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
    // HB-1004 addendum 364: the descriptor fields are
    // snapshotted exactly once under guard — the raw
    // reads let a getter answer a valid directPath to
    // the judgement and an unvalidated one to the
    // return (the encoder only optStrings it), and a
    // throwing getter escaped raw instead of the
    // invalid-upload verdict. Judgement and return
    // share the one snapshot.
    let mediaKeyRaw;
    let fileSha256Raw;
    let fileEncSha256Raw;
    let directPathRaw;
    try {
        if (!uploaded || typeof uploaded !== 'object') {
            return fail('invalid-upload', `${what} upload returned no descriptor`);
        }
        mediaKeyRaw = uploaded.mediaKey;
        fileSha256Raw = uploaded.fileSha256;
        fileEncSha256Raw = uploaded.fileEncSha256;
        directPathRaw = uploaded.directPath;
    }
    catch (error) {
        if (isKernelError(error)) {
            throw error;
        }
        return fail('invalid-upload', `${what} upload descriptor could not be read`);
    }
    // fix2188 (HB-957 addendum 15): a descriptor (or its
    // hash/key bytes) carrying a definitive refusal field
    // states the upload failed — it must not stamp a pack
    // pointing at a blob the port says was never stored.
    if (hasDefinitiveRefusal(uploaded) ||
        hasDefinitiveRefusal(mediaKeyRaw) ||
        hasDefinitiveRefusal(fileSha256Raw) ||
        hasDefinitiveRefusal(fileEncSha256Raw)) {
        return fail('invalid-upload', `${what} upload descriptor carried a definitive refusal`);
    }
    const mediaKey = reqUploadBytes(mediaKeyRaw, `${what}.mediaKey`);
    const fileSha256 = reqUploadBytes(fileSha256Raw, `${what}.fileSha256`);
    const fileEncSha256 = reqUploadBytes(fileEncSha256Raw, `${what}.fileEncSha256`);
    // HB-878 addendum 34 (fix1674): the descriptor directPath
    // is a server-issued locator — the plain predicate
    // refused its auth query after the upload had landed.
    // The normalised form is what the pack stamps.
    const normalizedDirectPath = (0, media_js_1.normalizeServerIssuedDirectPath)(directPathRaw);
    if (normalizedDirectPath === undefined) {
        return fail('invalid-upload', `${what}.directPath is not a valid media direct path`);
    }
    if (!bytesEqual(fileSha256, sha256(plaintext))) {
        return fail('invalid-upload', `${what}.fileSha256 does not match the uploaded bytes`);
    }
    if (!bytesEqual(fileEncSha256, (0, media_js_1.computeMediaEncSha256)(mediaKey, mediaType, plaintext))) {
        return fail('invalid-upload', `${what}.fileEncSha256 does not match the uploaded bytes under its media key`);
    }
    return { directPath: normalizedDirectPath, mediaKey, fileSha256, fileEncSha256 };
};
/** Encoder pixel domain ceiling (HB-1022 addendum 1): a dimension past uint32 truncates mod 2^32 in a conformant parser. */
const MAX_THUMBNAIL_DIMENSION = 0xff_ff_ff_ff;
const reqThumbnailDimension = (value, what) => {
    // HB-974 addendum 80: the dimension takes the
    // encoder's uint32 pixel domain — a safe integer
    // past it was stamped whole and read back
    // truncated, so the stamped value was never the
    // sent one.
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > MAX_THUMBNAIL_DIMENSION) {
        return fail('invalid-sticker', `${what} must be a positive integer within the uint32 pixel domain`);
    }
    return value;
};
/**
 * HB-974 addendum 80: the dimensions a thumbnail's
 * own header proves — the JPEG SOF segment or the
 * WebP canvas. The port's stated dimensions were
 * stamped for bytes never judged as an image, so a
 * dimension claim for non-image bytes published as
 * thumbnail fact. Bytes proving no readable header
 * answer undefined and the thumbnail facets stay
 * absent (the non-fatal thumbnail shape).
 */
const thumbnailHeaderDimensions = (bytes) => 
// HB-1073 addendum 27 (fix1698): the JPEG SOF walk
// lives in media-inspect now, shared with the image
// builder's dimension judgement — one parser, one
// verdict for the same bytes. fix2119 (HB-1073
// addendum 29): the PNG IHDR joins it — a PNG
// thumbnail's proven dimensions were never read.
(0, sticker_exif_js_1.webpCanvasSize)(bytes) ?? (0, media_inspect_js_1.jpegFrameDimensions)(bytes) ?? (0, media_inspect_js_1.pngImageDimensions)(bytes);
/**
 * Build and upload a sticker pack, returning the content
 * input ready to send. Stickers that fail validation or
 * conversion are skipped (the donor shape); a pack with
 * no surviving sticker refuses. The tray icon is
 * required and capped; its thumbnail uploads under the
 * pack's media key when the host supplies the port.
 */
const buildStickerPack = async (request, ports) => {
    if (!request || typeof request !== 'object' || hasDefinitiveRefusal(request)) {
        return fail('invalid-request', 'buildStickerPack requires a request object');
    }
    rejectUnknownPackKeys(request, STICKER_PACK_REQUEST_KEYS, 'stickerPack request');
    if (ports && typeof ports === 'object') {
        rejectUnknownPackKeys(ports, STICKER_PACK_PORT_KEYS, 'stickerPack ports');
    }
    // HB-1004 addendum 350: the port and request fields are
    // snapshotted under guard and the upload method pinned
    // once — a revoked ports object threw raw out of the
    // typeof gate, and a revoked uploadMedia passed typeof
    // only to report a port failure at call time. A dead
    // upload callable is no upload port.
    const uploadPort = hostRead(() => ports?.upload, 'stickerPack ports');
    const uploadMedia = hostRead(() => (uploadPort && typeof uploadPort === 'object' ? uploadPort.uploadMedia : undefined), 'stickerPack ports');
    // fix2348 (HB-957 addendum 24): the ports record, the
    // upload object, or its uploadMedia function carrying
    // a definitive refusal field states its own failure —
    // no pack is built or uploaded through it.
    if (!ports ||
        typeof ports !== 'object' ||
        hasDefinitiveRefusal(ports) ||
        hasDefinitiveRefusal(uploadPort) ||
        !isLiveFunction(uploadMedia) ||
        hasDefinitiveRefusal(uploadMedia)) {
        return fail('invalid-request', 'buildStickerPack requires an upload port');
    }
    const pinnedUpload = uploadMedia;
    const convertPort = bindPackPort(hostRead(() => ports.convert, 'stickerPack ports'), ports);
    const thumbnailPort = bindPackPort(hostRead(() => ports.thumbnail, 'stickerPack ports'), ports);
    const nowSecondsPort = bindPackPort(hostRead(() => ports.nowSeconds, 'stickerPack ports'), ports);
    const timeoutMs = sanitizePortTimeoutMs(hostRead(() => ports.portTimeoutMs, 'stickerPack ports'));
    const name = reqPackText(hostRead(() => request.name, 'stickerPack request'), 'stickerPack.name');
    const publisher = reqPackText(hostRead(() => request.publisher, 'stickerPack request'), 'stickerPack.publisher');
    // HB-1043 addendum 51: caption/packDescription
    // are snapshotted and judged with the other
    // request fields, before the first upload — the
    // post-upload reads let a caller mutation during
    // the upload swap the returned text.
    const packDescription = reqPackMediaText(hostRead(() => request.packDescription, 'stickerPack request'), 'stickerPack.packDescription');
    const caption = reqPackMediaText(hostRead(() => request.caption, 'stickerPack request'), 'stickerPack.caption');
    const stickersInput = hostRead(() => request.stickers, 'stickerPack request');
    if (!isArrayValue(stickersInput) || hasDefinitiveRefusal(stickersInput)) {
        return fail('invalid-request', 'stickerPack.stickers must be a non-empty array');
    }
    // HB-982 addendum 191: the sticker count is
    // pinned from one length read and the sources are
    // walked by index under it — re-reading length
    // for the cap and again inside map let a
    // length-swap array answer 1 to the cap and 300
    // to the walk, processing and uploading 300
    // stickers the encoder then refused.
    const pinnedStickerCount = hostRead(() => stickersInput.length, 'stickerPack request');
    if (pinnedStickerCount === 0) {
        return fail('invalid-request', 'stickerPack.stickers must be a non-empty array');
    }
    if (pinnedStickerCount > exports.STICKER_PACK_MAX_STICKERS) {
        return fail('invalid-request', `a sticker pack carries at most ${exports.STICKER_PACK_MAX_STICKERS} stickers`, {
            count: pinnedStickerCount
        });
    }
    const coverInput = hostRead(() => request.cover, 'stickerPack request');
    // fix2403 (HB-957 addendum 27): cover bytes carrying
    // a definitive refusal field state their own failure
    // — judged before the snapshot sheds the field, the
    // invalid-request verdict an error-only cover earns.
    if (!isBytesValue(coverInput) || (0, safe_render_js_1.intrinsicByteLength)(coverInput) === 0 || hasDefinitiveRefusal(coverInput)) {
        return fail('invalid-request', 'stickerPack.cover (the tray icon) is required');
    }
    // HB-1004 addendum 342: every source is snapshotted
    // before the first judgement or await — caller or
    // port mutation during a later lane cannot split a
    // sticker's sha256 name from its ZIP entry.
    // HB-982 addendum 221 (fix1975): judge the cap from
    // the intrinsic length before copying — an over-cap
    // cover used to be copied whole only to be refused.
    if ((0, safe_render_js_1.intrinsicByteLength)(coverInput) > exports.STICKER_PACK_MAX_COVER_BYTES) {
        return fail('invalid-request', `the tray icon exceeds the ${exports.STICKER_PACK_MAX_COVER_BYTES}-byte cap`);
    }
    const coverSnapshot = (0, safe_render_js_1.copyIntrinsicBytes)(coverInput);
    // HB-982 addendum 191: sources are read by index
    // under the pinned count, never through a fresh
    // length read — examined equals pinned by
    // construction.
    const stickerSources = [];
    for (let index = 0; index < pinnedStickerCount; index += 1) {
        // HB-1004 addendum 350: a revoked sticker source reads
        // as an unusable sticker (skipped), never a raw throw.
        let sourceBytes;
        let sourceEmojis;
        try {
            const source = stickersInput[index];
            if (source !== null && typeof source === 'object' && !isArrayValue(source)) {
                rejectUnknownPackKeys(source, STICKER_PACK_SOURCE_KEYS, 'stickerPack.stickers[]');
            }
            sourceBytes = source?.bytes;
            // HB-1043 addendum 51: emojis snapshot under
            // the encoder domain with the source — a
            // readable but out-of-domain emojis value
            // refuses the build here, before any
            // upload; an unreadable source keeps the
            // skip shape above.
            sourceEmojis = snapshotPackEmojis(source?.emojis, 'stickerPack.stickers[].emojis');
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            stickerSources.push({ bytes: undefined, emojis: undefined });
            continue;
        }
        // fix2123 (HB-982 addendum 250): a sticker source is
        // capped from its intrinsic length before the
        // snapshot copy, aligned with the cover cap — up to
        // 60 uncapped sources used to be copied and retained
        // whole, then handed entire to the conversion port,
        // with only the post-conversion 1 MiB cap behind
        // them. An over-cap source is an unusable sticker
        // (skipped, like an over-cap conversion), never a
        // whole-pack refusal.
        // fix2403 (HB-957 addendum 27): source bytes
        // carrying a definitive refusal field are an
        // unusable sticker, like error-only bytes — the
        // snapshot copy must not shed the field and bundle
        // the source as sound pack material.
        stickerSources.push({
            bytes: isBytesValue(sourceBytes) &&
                !hasDefinitiveRefusal(sourceBytes) &&
                (0, safe_render_js_1.intrinsicByteLength)(sourceBytes) <= exports.STICKER_PACK_MAX_COVER_BYTES
                ? (0, safe_render_js_1.copyIntrinsicBytes)(sourceBytes)
                : undefined,
            emojis: sourceEmojis
        });
    }
    const stickerPackIdInput = hostRead(() => request.stickerPackId, 'stickerPack request');
    const stickerPackId = stickerPackIdInput === undefined ? (0, messages_js_1.generateMessageId)() : reqPackId(stickerPackIdInput);
    const trayIconFileName = `${stickerPackId}.webp`;
    // HB-1043 addendum 47: the clock is read and judged
    // before the first upload — a throwing or
    // out-of-domain clock used to explode after the pack
    // blob landed, orphaning it without a retry input.
    let mediaKeyTimestamp;
    try {
        mediaKeyTimestamp = nowSecondsPort !== undefined ? nowSecondsPort() : Math.floor(Date.now() / 1000);
    }
    catch (error) {
        return fail('port-failed', 'the sticker pack clock failed', { reason: (0, errors_js_1.safeErrorMessage)(error) });
    }
    if (!Number.isSafeInteger(mediaKeyTimestamp) || mediaKeyTimestamp < 0 || mediaKeyTimestamp > MAX_EPOCH_SECONDS) {
        return fail('invalid-request', 'stickerPack.nowSeconds must return epoch seconds in the encoder domain');
    }
    const cover = await toWebP(coverSnapshot, convertPort, timeoutMs, 'stickerPack.cover', exports.STICKER_PACK_MAX_COVER_BYTES, 'invalid-request');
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
                const webp = await toWebP(source.bytes, convertPort, timeoutMs, 'stickerPack.stickers[]', exports.STICKER_PACK_MAX_STICKER_BYTES, 'invalid-sticker');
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
                // fix1417 (HB-795 addendum 86): dedupe by fileName
                // first-wins, matching the wire encoder, so the ZIP
                // never carries two entries under one name.
                // HB-795 addendum 134 (fix1831): the duplicate
                // completes facets the kept entry left undeclared
                // (emojis) before it is dropped — a sparse first
                // copy used to shadow the second copy's emojis.
                const kept = prepared.find((candidate) => candidate.fileName === entry.fileName);
                if (kept === undefined) {
                    prepared.push(entry);
                }
                else if (kept.emojis === undefined && entry.emojis !== undefined) {
                    kept.emojis = entry.emojis;
                }
            }
        }
    }
    if (prepared.length === 0) {
        return fail('invalid-sticker', 'no sticker survived validation or conversion');
    }
    // HB-1043 addendum 51: the pack-wide emoji cap
    // binds the prepared stickers before the ZIP is
    // built or uploaded — the encoder counts unique
    // emojis across the pack, and meeting its refusal
    // after the upload orphaned the blob.
    let emojiTotal = 0;
    for (const entry of prepared) {
        emojiTotal += new Set(entry.emojis ?? []).size;
        if (emojiTotal > MAX_PACK_EMOJIS_TOTAL) {
            return fail('invalid-request', `a sticker pack carries at most ${MAX_PACK_EMOJIS_TOTAL} distinct emojis in total`);
        }
    }
    // fix1417 (HB-795 addendum 86): a tray icon named like a
    // sticker would make the archive ambiguous on extraction.
    if (prepared.some((entry) => entry.fileName === trayIconFileName)) {
        return fail('invalid-sticker', 'sticker pack tray icon name collides with a sticker file name');
    }
    const zip = (0, exports.buildStoredZip)([
        ...prepared.map((entry) => ({ name: entry.fileName, bytes: entry.bytes })),
        { name: trayIconFileName, bytes: cover }
    ]);
    const uploadedRaw = await awaitPortBounded(() => pinnedUpload.call(uploadPort, (0, safe_render_js_1.copyIntrinsicBytes)(zip), { mediaType: 'sticker-pack' }), timeoutMs, 'sticker pack upload');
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
    if (packDescription !== undefined) {
        input.packDescription = packDescription;
    }
    if (caption !== undefined) {
        input.caption = caption;
    }
    // HB-1004 addendum 350: a present-but-dead thumbnail port
    // is no thumbnail port (the soft-absent outcome, judged
    // up front instead of by a failed call).
    if (isLiveFunction(thumbnailPort)) {
        // The recorded builder treats thumbnail failure as
        // non-fatal: the pack ships without thumbnail
        // facets rather than refusing whole. The port
        // await is still bounded (HB-1043 addendum 47),
        // and a descriptor that fails verification is a
        // failure like any other — never stamped.
        try {
            const thumbnailRaw = await awaitPortBounded(() => thumbnailPort((0, safe_render_js_1.copyIntrinsicBytes)(cover)), timeoutMs, 'sticker pack thumbnail');
            // fix2188 (HB-957 addendum 15): a thumbnail
            // record (or its bytes) carrying a definitive
            // refusal field takes the soft degradation an
            // error-only answer already took — the pack
            // ships without thumbnail facets.
            if (thumbnailRaw &&
                !hasDefinitiveRefusal(thumbnailRaw) &&
                isBytesValue(thumbnailRaw.bytes) &&
                !hasDefinitiveRefusal(thumbnailRaw.bytes) &&
                (0, safe_render_js_1.intrinsicByteLength)(thumbnailRaw.bytes) > 0) {
                // HB-982 addendum 221 (fix1975): the port's
                // thumbnail answer is capped from its intrinsic
                // length before copying — an over-cap answer
                // used to be copied whole, then discarded.
                if ((0, safe_render_js_1.intrinsicByteLength)(thumbnailRaw.bytes) > exports.STICKER_PACK_MAX_THUMBNAIL_BYTES) {
                    return fail('invalid-sticker', `the pack thumbnail exceeds the ${exports.STICKER_PACK_MAX_THUMBNAIL_BYTES}-byte cap`);
                }
                const thumbnailBytes = (0, safe_render_js_1.copyIntrinsicBytes)(thumbnailRaw.bytes);
                const height = reqThumbnailDimension(thumbnailRaw.height, 'stickerPack.thumbnailHeight');
                const width = reqThumbnailDimension(thumbnailRaw.width, 'stickerPack.thumbnailWidth');
                // HB-974 addendum 80: the stated dimensions
                // are bound to the header the thumbnail
                // bytes themselves prove, before the
                // second upload — bytes with no readable
                // image header stamp no dimension claim.
                const headerDimensions = thumbnailHeaderDimensions(thumbnailBytes);
                if (headerDimensions === undefined) {
                    return fail('invalid-sticker', 'the pack thumbnail bytes carry no readable JPEG, WebP or PNG header');
                }
                if (headerDimensions.height !== height || headerDimensions.width !== width) {
                    return fail('invalid-sticker', 'the pack thumbnail dimensions contradict its image header', {
                        headerHeight: headerDimensions.height,
                        headerWidth: headerDimensions.width
                    });
                }
                const thumbUploadedRaw = await awaitPortBounded(() => pinnedUpload.call(uploadPort, (0, safe_render_js_1.copyIntrinsicBytes)(thumbnailBytes), {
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
            if (isKernelError(error) && error.code === 'sticker-pack/invalid-upload') {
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