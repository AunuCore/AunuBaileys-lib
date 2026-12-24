"use strict";
// Protocol-level scheduled messages (D-1481-B) — LOCAL surface.
//
// Recorded facts this module implements (spec fragment
// spec/catalog-fragments/p2-scheduled.md, written before this code):
// - the reveal key is 32 bytes and the encryption is AES-256-GCM;
// - the per-chat cap is 30 scheduled entries;
// - at most 1 media attachment per scheduled message;
// - the scheduling window is 600 s .. 14 days for chats and
//   600 s .. 30 days for newsletters;
// - the scheduled surface's NACK code is 419.
//
// NOT recorded, and therefore NOT invented here: the exact wire shape
// of a scheduled stanza (field numbers, attribute names, node layout).
// Everything this module builds is a validated LOCAL surface: a local
// protobuf envelope (fields 1-4 are this module's own layout) whose
// payload is the tree-verified message proto bytes encrypted under
// the reveal key, a local per-instance registry that enforces the
// recorded caps, and structured translations of the recorded limits
// and the 419 NACK. Sending a scheduled stanza to the server stays
// DEFERRED until its wire shape is recorded.
//
// HB-795 addendum 97 (recorded donor form): the SERVER-scheduled
// conditional reveal seals the message proto with AES-256-GCM under
// a one-time server-held reveal key and carries the sealed bytes as
// a secretEncryptedMessage of type SCHEDULED_MESSAGE (secretEncType
// 3, the recorded D-1475-A layout: encIv and encPayload as separate
// fields, revealKeyId as remoteKeyId), dispatched with scheduleAt /
// revealKeyId options. Only conversation/extendedText/image/video
// content schedules this way; hosted, newsletter, broadcast and bot
// targets, edits and view-once content are refused. The send-side
// construction and the parse below allocate exactly that recorded
// form; the stanza slot that carries scheduleAt to the server is
// still unrecorded, so dispatch stays with the caller.
//
// All state lives in class instances (no module singleton). Every
// malformed input is rejected at the boundary with a structured
// KernelError whose code starts with 'scheduled/'. Nothing is
// silently coerced.
Object.defineProperty(exports, "__esModule", { value: true });
exports.ScheduledMessageRegistry = exports.isScheduledNack419 = exports.scheduledErrorFromNack = exports.buildUnscheduleProtocolMessage = exports.buildScheduledMsgMetaNode = exports.parseServerScheduledMessage = exports.buildServerScheduledMessage = exports.openScheduledMessage = exports.sealScheduledMessage = exports.SERVER_SCHEDULED_CONTENT_KINDS = exports.SCHEDULED_SECRET_ENC_TYPE = exports.buildConditionalRevealMessage = exports.decodeScheduledMessage = exports.encodeScheduledMessage = exports.decryptWithRevealKey = exports.encryptWithRevealKey = exports.generateRevealKey = exports.countScheduledMedia = exports.validateScheduleWindow = exports.scheduledTargetKindOf = exports.SCHEDULED_NACK_CODE = exports.SCHEDULED_NEWSLETTER_MAX_DELAY_SECONDS = exports.SCHEDULED_CHAT_MAX_DELAY_SECONDS = exports.SCHEDULED_MIN_DELAY_SECONDS = exports.SCHEDULED_MAX_MEDIA_ATTACHMENTS = exports.SCHEDULED_PER_CHAT_CAP = exports.REVEAL_KEY_LENGTH = void 0;
const node_crypto_1 = require("node:crypto");
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const proto_js_1 = require("../kernel/session/proto.js");
const content_js_1 = require("./content.js");
const iq_js_1 = require("./iq.js");
const message_proto_js_1 = require("./message-proto.js");
// ---- recorded limits ---------------------------------------------------------
exports.REVEAL_KEY_LENGTH = 32;
exports.SCHEDULED_PER_CHAT_CAP = 30;
exports.SCHEDULED_MAX_MEDIA_ATTACHMENTS = 1;
exports.SCHEDULED_MIN_DELAY_SECONDS = 600;
exports.SCHEDULED_CHAT_MAX_DELAY_SECONDS = 14 * 24 * 60 * 60;
exports.SCHEDULED_NEWSLETTER_MAX_DELAY_SECONDS = 30 * 24 * 60 * 60;
/** Recorded NACK code of the scheduled surface. */
exports.SCHEDULED_NACK_CODE = 419;
const GCM_IV_LENGTH = 12;
const GCM_TAG_LENGTH = 16;
/** Registry bound on distinct chats (invariant A: every collection is capped). */
const MAX_REGISTRY_CHATS = 1_000;
// ---- errors and guards ---------------------------------------------------------
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`scheduled/${code}`, message, context);
};
// HB-1004 addendum 225: Array.isArray on a revoked proxy throws a
// raw TypeError; the guarded probe answers false so the site's
// structured refusal runs instead.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 243: the record probe runs Array.isArray
// directly inside its own guard — routing through the
// false-on-throw array probe answered TRUE for a revoked
// proxy, and the first property read after the probe threw
// raw.
const isRecord = (value) => {
    try {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 244: instanceof runs getPrototypeOf on
// the host value — a revoked proxy throws afresh inside
// the shape probe, replacing the structured refusal the
// probe exists to produce.
const isBytes = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 245: instanceof on a revoked thrown
// value throws afresh inside the catch that exists to
// produce the structured verdict.
const isKernelErrorValue = (error) => {
    try {
        return error instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
// fix2367/fix2368 (HB-862 addendum 1, HB-795 addendum 159):
// material carrying a definitive refusal field —
// acknowledged:false or a present, non-empty error/errors —
// states its own failure, so lawful bytes or records riding
// beside it must not encrypt, decrypt, seal or open as
// success. This is the ack judgement applied to the
// scheduled surfaces; an empty refusal (error 0, an empty
// list, an empty string) states nothing, and a throwing
// accessor is unreadable, hence refused, never a raw escape.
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
// HB-1004 addendum 347: one host field read under guard — a
// throwing getter on a schedule input field escaped raw past
// the structured invalid-input verdict every other malformed
// field takes.
const hostRead = (read, what) => {
    try {
        return read();
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        return fail('invalid-input', `${what} could not be read (an accessor threw)`);
    }
};
const reqRecord = (value, what) => {
    if (!isRecord(value)) {
        fail('invalid-input', `${what} must be an object`, { what });
    }
    return value;
};
// HB-729 addendum 22: an unrecognised schedule-input key
// is refused, not dropped — a misspelt sendAt/id/iv key
// used to schedule under defaults in silence. Runs on
// the caller's original record (the registry snapshots
// known fields only, so the gate must precede it).
const rejectUnknownScheduleKeys = (record) => {
    const known = new Set(['chatId', 'content', 'sendAtSeconds', 'nowSeconds', 'id', 'iv']);
    let keys = [];
    try {
        keys = Object.keys(record);
    }
    catch {
        fail('invalid-input', 'schedule input could not be read');
    }
    for (const key of keys) {
        if (!known.has(key)) {
            fail('invalid-input', `schedule input received an unrecognised key: ${key}`, { key });
        }
    }
};
const reqString = (value, what) => {
    if (typeof value !== 'string' || value.length === 0) {
        fail('invalid-input', `${what} must be a non-empty string`, { what });
    }
    return value;
};
/** Local bound on a scheduled identifier (chat id / message id), mirroring the tree's identifier cap. */
const MAX_SCHEDULED_ID_LENGTH = 256;
/** HB-1018 addendum 11: the scheduled id is an identifier — whitespace-only or whitespace-bearing values are ghost ids. */
const reqIdString = (value, what) => {
    const text = reqString(value, what);
    // HB-1031 addendum 1: the identifier is length-capped too —
    // an uncapped chatId/id rode into envelopes and registry keys
    // verbatim on both the encode and decode sides.
    if (text.length > MAX_SCHEDULED_ID_LENGTH || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text)) {
        fail('invalid-input', `${what} must not contain whitespace and must fit the ${MAX_SCHEDULED_ID_LENGTH}-character identifier cap`, { what });
    }
    return text;
};
const reqSafeInt = (value, what) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        fail('invalid-input', `${what} must be a finite non-negative safe integer`, { what });
    }
    return value;
};
const requireRevealKey = (value) => {
    // fix2367: a reveal key carrying definitive failure fields
    // is a key read marked failed, whatever its length.
    if (hasDefinitiveRefusal(value)) {
        fail('reveal-key-invalid', 'a reveal key carrying definitive failure fields cannot be used', {
            length: isBytes(value) ? (0, safe_render_js_1.intrinsicByteLength)(value) : -1
        });
    }
    // HB-1004 addendum 89: judge the intrinsic length — a 16-byte
    // key claiming 32 through a shadowed length passed this gate
    // and died as a raw crypto RangeError at cipher construction.
    if (!isBytes(value) || (0, safe_render_js_1.intrinsicByteLength)(value) !== exports.REVEAL_KEY_LENGTH) {
        fail('reveal-key-invalid', `a reveal key must be exactly ${exports.REVEAL_KEY_LENGTH} bytes`, {
            length: isBytes(value) ? (0, safe_render_js_1.intrinsicByteLength)(value) : -1
        });
    }
    return (0, safe_render_js_1.copyIntrinsicBytes)(value);
};
// ---- target and window validation ----------------------------------------------
/**
 * HB-795 addendum 35: the canonical spelling of a scheduling
 * target — device-stripped, with digit user parts free of
 * leading zeros. Registry keys, envelopes and lookups all
 * carry this form, so one chat has one registry entry set
 * however the caller spelled it: keyed verbatim, '123@…',
 * '00123@…' and '123:5@…' held three per-chat caps for one
 * chat, and a canonical cancel missed ghost-spelled
 * entries. An unparseable value returns unchanged;
 * scheduledTargetKindOf refuses it.
 */
const canonicalScheduledChatId = (chatId) => {
    const parsed = (0, jid_js_1.parseJid)(chatId);
    if (parsed === undefined) {
        return chatId;
    }
    const user = parsed.user
        .split('-')
        .map((part) => (/^\d+$/.test(part) ? part.replace(/^0+(?=\d)/, '') : part))
        .join('-');
    // fix1366 (HB-795 addendum 76): the hosted spellings fold
    // onto their plain class twins — 'hosted' and
    // 's.whatsapp.net' are one phone-number class,
    // 'hosted.lid' and 'lid' one LID class. Keyed verbatim, a
    // hosted spelling of a chat at its per-chat cap scheduled
    // past the cap, and a plain cancel missed the hosted
    // entries.
    const server = parsed.server === 'hosted' ? 's.whatsapp.net' : parsed.server === 'hosted.lid' ? 'lid' : parsed.server;
    return `${user}@${server}`;
};
/** The capped digit segment every send gate binds (HB-1031 addendum 3): at most 32 significant digits, leading zeros stripped first. */
const isCappedDigitSegment = (segment) => /^\d+$/.test(segment) && /^(?:0|[1-9][0-9]{0,31})$/.test(segment.replace(/^0+(?=\d)/, ''));
/** HB-858 addendum 24 (fix1292): user "0" is no account — the send gates took the non-zero segment (HB-688 addendum 4) while this copy stayed capped, so a ghost target scheduled cleanly. */
const isNonZeroDigitSegment = (segment) => isCappedDigitSegment(segment) && segment.replace(/^0+(?=\d)/, '') !== '0';
/** Classify a scheduling target: a newsletter address gets the newsletter window; a user or group address is a chat. Anything else cannot be scheduled to. */
const scheduledTargetKindOf = (chatId) => {
    const id = reqIdString(chatId, 'scheduled chatId');
    const kind = (0, identity_js_1.classifyAddress)(id);
    // HB-1031 addendum 2: the domain alone is not the
    // binding — a non-digit user part ('abc@s.whatsapp.net')
    // classified as a user and scheduled to a ghost peer.
    // The user part takes the digit shape its domain
    // carries everywhere else in the tree.
    // HB-1031 addendum 3: the digit shape takes the
    // significant-segment cap every send gate applies
    // (HB-858 addendum 14: one target, one verdict, at
    // every gate) — a 40-digit user or group scheduled
    // cleanly here while the send path refused the same
    // target.
    const parsed = (0, jid_js_1.parseJid)(id);
    // fix1292: the non-zero segment and the device arms
    // join the cap — a zero-segment ghost, an unkeyable
    // user suffix, or any suffix on a channel/group
    // address scheduled cleanly here while every send
    // gate refused the same target.
    const digitUser = parsed !== undefined && isNonZeroDigitSegment(parsed.user) && (parsed.device === undefined || parsed.device <= 255);
    const digitNewsletter = parsed !== undefined && isNonZeroDigitSegment(parsed.user) && (parsed.device === undefined || parsed.device === 0);
    const digitGroup = parsed !== undefined &&
        (parsed.device === undefined || parsed.device === 0) &&
        (() => {
            const segments = parsed.user.split('-');
            return segments.length <= 2 && segments.every(isNonZeroDigitSegment);
        })();
    if (kind === 'newsletter' && digitNewsletter) {
        return 'newsletter';
    }
    if ((kind === 'user-pn' || kind === 'user-lid') && digitUser) {
        return 'chat';
    }
    if (kind === 'group' && digitGroup) {
        return 'chat';
    }
    return fail('invalid-target', `scheduled messages need a chat or newsletter address, got address kind "${kind}"`, { chatId: id });
};
exports.scheduledTargetKindOf = scheduledTargetKindOf;
/**
 * Validate the scheduling window against the caller's clock: the delay
 * (sendAtSeconds - nowSeconds) must lie inside the recorded window for
 * the target kind — at least 600 s, at most 14 days for a chat and
 * 30 days for a newsletter.
 */
const validateScheduleWindow = (chatId, sendAtSeconds, nowSeconds) => {
    const targetKind = (0, exports.scheduledTargetKindOf)(chatId);
    const sendAt = reqSafeInt(sendAtSeconds, 'scheduled sendAtSeconds');
    const now = reqSafeInt(nowSeconds, 'scheduled nowSeconds');
    const maxDelaySeconds = targetKind === 'newsletter' ? exports.SCHEDULED_NEWSLETTER_MAX_DELAY_SECONDS : exports.SCHEDULED_CHAT_MAX_DELAY_SECONDS;
    const delaySeconds = sendAt - now;
    if (delaySeconds < exports.SCHEDULED_MIN_DELAY_SECONDS || delaySeconds > maxDelaySeconds) {
        fail('invalid-window', `a ${targetKind} schedule must be between ${exports.SCHEDULED_MIN_DELAY_SECONDS} and ${maxDelaySeconds} seconds ahead, got ${delaySeconds}`, { targetKind, delaySeconds, minDelaySeconds: exports.SCHEDULED_MIN_DELAY_SECONDS, maxDelaySeconds });
    }
    return { targetKind, delaySeconds, maxDelaySeconds };
};
exports.validateScheduleWindow = validateScheduleWindow;
// ---- media counting ---------------------------------------------------------------
const SINGLE_MEDIA_KINDS = new Set(['image', 'video', 'audio', 'document', 'sticker']);
/**
 * Count the media attachments of one content value under the recorded
 * rule (at most 1 per scheduled message): a single media shape counts
 * 1, an album counts its items (or its declared expected counts when
 * it carries no items), a product with an image counts 1, every other
 * shape counts 0.
 */
const countScheduledMediaAtDepth = (content, depth) => {
    // The encoder caps content nesting at 32 levels and refuses
    // beyond it; mirroring the cap keeps a cyclic forward chain
    // from recursing forever here before the encoder ever runs.
    if (depth > 32) {
        return 0;
    }
    const kind = (0, message_proto_js_1.contentKindOf)(content);
    if (SINGLE_MEDIA_KINDS.has(kind)) {
        return 1;
    }
    if (kind === 'album') {
        const album = content.album;
        // HB-929: the inner value is host-supplied and only the
        // outer kind is guaranteed — a null/undefined/non-record
        // album derefed into a raw TypeError here, before the
        // encoder's structured 'content/invalid-shape' rejection
        // could ever run (the cap check runs first).
        if (!isRecord(album)) {
            throw new errors_js_1.KernelError('content/invalid-shape', 'album content must be an object', { what: 'album' });
        }
        if (isArrayValue(album['items'])) {
            return album['items'].length;
        }
        const images = typeof album['expectedImageCount'] === 'number' ? album['expectedImageCount'] : 0;
        const videos = typeof album['expectedVideoCount'] === 'number' ? album['expectedVideoCount'] : 0;
        return images + videos;
    }
    // HB-999: a forward encodes its inner content recursively,
    // so media inside it counts toward the cap exactly like
    // top-level media — an album wrapped in a forward used to
    // count 0 and sail past the 1-attachment cap.
    if (kind === 'forward') {
        const forward = content.forward;
        if (!isRecord(forward)) {
            throw new errors_js_1.KernelError('content/invalid-shape', 'forward content must be an object', { what: 'forward' });
        }
        const inner = forward['content'];
        if (inner === null || typeof inner !== 'object') {
            throw new errors_js_1.KernelError('content/invalid-shape', 'forward content must carry an inner content value', { what: 'forward.content' });
        }
        return countScheduledMediaAtDepth(inner, depth + 1);
    }
    // fix1364 (HB-999 addendum 1): a bot-forwarded wrapper
    // encodes its inner message recursively, like a forward —
    // an album wrapped in it used to count 0 and sail past
    // the 1-attachment cap.
    if (kind === 'botForwarded') {
        const botForwarded = content.botForwarded;
        if (!isRecord(botForwarded)) {
            throw new errors_js_1.KernelError('content/invalid-shape', 'botForwarded content must be an object', { what: 'botForwarded' });
        }
        const inner = botForwarded['message'];
        if (inner === null || typeof inner !== 'object') {
            throw new errors_js_1.KernelError('content/invalid-shape', 'botForwarded content must carry an inner message value', { what: 'botForwarded.message' });
        }
        return countScheduledMediaAtDepth(inner, depth + 1);
    }
    // fix1963 (HB-999 addendum 3): the registration-success
    // wrapper encodes its inner message recursively like the
    // bot-forwarded wrapper — media inside it counts toward
    // the cap instead of sailing past at 0.
    if (kind === 'botPlatformRegistrationSuccess') {
        const registration = content.botPlatformRegistrationSuccess;
        if (!isRecord(registration)) {
            throw new errors_js_1.KernelError('content/invalid-shape', 'botPlatformRegistrationSuccess content must be an object', { what: 'botPlatformRegistrationSuccess' });
        }
        const inner = registration['message'];
        if (inner === null || typeof inner !== 'object') {
            throw new errors_js_1.KernelError('content/invalid-shape', 'botPlatformRegistrationSuccess content must carry an inner message value', { what: 'botPlatformRegistrationSuccess.message' });
        }
        return countScheduledMediaAtDepth(inner, depth + 1);
    }
    // HB-999 addendum 2 (fix1941): the two compound sticker
    // shapes were blind to the cap — a stickerPack counted 0
    // however many stickers it carried (also inside a
    // forward), and a stickerAudio's two full media
    // attachments counted 1. The pack counts its stickers;
    // the sound sticker counts both halves.
    if (kind === 'stickerAudio') {
        return 2;
    }
    if (kind === 'stickerPack') {
        const pack = content.stickerPack;
        if (!isRecord(pack)) {
            throw new errors_js_1.KernelError('content/invalid-shape', 'stickerPack content must be an object', { what: 'stickerPack' });
        }
        return isArrayValue(pack['stickers']) ? pack['stickers'].length : 0;
    }
    if (kind === 'product') {
        const product = content.product;
        // HB-929: same inner-shape guard as the album branch.
        if (!isRecord(product)) {
            throw new errors_js_1.KernelError('content/invalid-shape', 'product content must be an object', { what: 'product' });
        }
        return product['image'] !== undefined ? 1 : 0;
    }
    return 0;
};
const countScheduledMedia = (content) => countScheduledMediaAtDepth(content, 0);
exports.countScheduledMedia = countScheduledMedia;
const enforceMediaCap = (content) => {
    const count = (0, exports.countScheduledMedia)(content);
    if (count > exports.SCHEDULED_MAX_MEDIA_ATTACHMENTS) {
        fail('too-many-media', `a scheduled message carries at most ${exports.SCHEDULED_MAX_MEDIA_ATTACHMENTS} media attachment, got ${count}`, { count });
    }
};
// ---- reveal-key encryption -----------------------------------------------------------
/** Mint a fresh 32-byte reveal key. */
const generateRevealKey = () => new Uint8Array((0, node_crypto_1.randomBytes)(exports.REVEAL_KEY_LENGTH));
exports.generateRevealKey = generateRevealKey;
/**
 * Encrypt bytes under a 32-byte reveal key with AES-256-GCM. The
 * output layout is iv (12 bytes) || ciphertext || GCM tag (16 bytes),
 * so the value is self-contained for decryption.
 */
const encryptWithRevealKey = (plaintext, revealKey, options = {}) => {
    // HB-862: the default parameter only covers `undefined` — an
    // explicit null (or any non-object) options value would be
    // dereferenced at `options.iv` below into a raw TypeError with
    // no code. Refuse it with the function's structured input error.
    if (options === null || typeof options !== 'object') {
        fail('invalid-input', 'encryptWithRevealKey options must be an object when supplied');
    }
    if (hasDefinitiveRefusal(options)) {
        fail('invalid-input', 'encryptWithRevealKey options carrying definitive failure fields cannot be used');
    }
    const key = requireRevealKey(revealKey);
    if (hasDefinitiveRefusal(plaintext)) {
        fail('invalid-input', 'encryptWithRevealKey plaintext carrying definitive failure fields cannot be encrypted');
    }
    // HB-1004 addendum 89: an empty plaintext claiming bytes
    // through a shadowed length encrypted to a payload this
    // module's own decrypt then refused.
    if (!isBytes(plaintext) || (0, safe_render_js_1.intrinsicByteLength)(plaintext) === 0) {
        fail('invalid-input', 'encryptWithRevealKey requires a non-empty Uint8Array plaintext');
    }
    // HB-1004 addendum 28: read the IV exactly once and copy
    // the key/plaintext/IV bytes — a getter IV used to validate
    // at 12 bytes and encrypt at 5, producing a payload this
    // module itself could not decrypt.
    const suppliedIv = options.iv;
    let iv;
    if (suppliedIv !== undefined) {
        if (hasDefinitiveRefusal(suppliedIv)) {
            fail('reveal-iv-invalid', 'a supplied reveal IV carrying definitive failure fields cannot be used', {
                length: isBytes(suppliedIv) ? (0, safe_render_js_1.intrinsicByteLength)(suppliedIv) : -1
            });
        }
        // HB-1004 addendum 89: a short IV claiming 12 bytes
        // through a shadowed length encrypted under the short
        // IV and produced a payload decrypt could not read back.
        if (!isBytes(suppliedIv) || (0, safe_render_js_1.intrinsicByteLength)(suppliedIv) !== GCM_IV_LENGTH) {
            fail('reveal-iv-invalid', `a supplied reveal IV must be exactly ${GCM_IV_LENGTH} bytes`, {
                length: isBytes(suppliedIv) ? (0, safe_render_js_1.intrinsicByteLength)(suppliedIv) : -1
            });
        }
        iv = (0, safe_render_js_1.copyIntrinsicBytes)(suppliedIv);
    }
    else {
        iv = new Uint8Array((0, node_crypto_1.randomBytes)(GCM_IV_LENGTH));
    }
    const cipher = (0, node_crypto_1.createCipheriv)('aes-256-gcm', Buffer.from(new Uint8Array(key)), Buffer.from(iv));
    const body = Buffer.concat([cipher.update(Buffer.from(new Uint8Array(plaintext))), cipher.final()]);
    const tag = cipher.getAuthTag();
    const out = new Uint8Array(iv.length + body.length + tag.length);
    out.set(iv, 0);
    out.set(new Uint8Array(body), iv.length);
    out.set(new Uint8Array(tag), iv.length + body.length);
    return out;
};
exports.encryptWithRevealKey = encryptWithRevealKey;
/**
 * Decrypt a value produced by encryptWithRevealKey. A wrong key, a
 * truncated value or any tampered byte fails the GCM authentication
 * and is reported as one structured error — never partial plaintext.
 */
const decryptWithRevealKey = (payload, revealKey) => {
    const key = requireRevealKey(revealKey);
    if (hasDefinitiveRefusal(payload)) {
        fail('reveal-decrypt-failed', 'a reveal payload carrying definitive failure fields cannot be decrypted', {
            length: isBytes(payload) ? (0, safe_render_js_1.intrinsicByteLength)(payload) : -1
        });
    }
    // HB-1004 addendum 89: measure and slice by the intrinsic
    // length — a shadowed claim mis-sliced the IV/tag boundary.
    if (!isBytes(payload) || (0, safe_render_js_1.intrinsicByteLength)(payload) <= GCM_IV_LENGTH + GCM_TAG_LENGTH) {
        fail('reveal-decrypt-failed', 'a reveal payload must carry an IV, a ciphertext and a GCM tag', {
            length: isBytes(payload) ? (0, safe_render_js_1.intrinsicByteLength)(payload) : -1
        });
    }
    const bytes = (0, safe_render_js_1.copyIntrinsicBytes)(payload);
    const iv = bytes.subarray(0, GCM_IV_LENGTH);
    const tag = bytes.subarray(bytes.length - GCM_TAG_LENGTH);
    const body = bytes.subarray(GCM_IV_LENGTH, bytes.length - GCM_TAG_LENGTH);
    try {
        const decipher = (0, node_crypto_1.createDecipheriv)('aes-256-gcm', Buffer.from(key), Buffer.from(iv));
        decipher.setAuthTag(Buffer.from(tag));
        return new Uint8Array(Buffer.concat([decipher.update(Buffer.from(body)), decipher.final()]));
    }
    catch {
        return fail('reveal-decrypt-failed', 'reveal payload authentication failed (wrong key or tampered bytes)');
    }
};
exports.decryptWithRevealKey = decryptWithRevealKey;
const fBytes = (fields, field) => fields.find((entry) => entry.field === field)?.bytes;
const fString = (fields, field) => {
    const bytes = fBytes(fields, field);
    if (bytes === undefined) {
        return undefined;
    }
    // HB-1031 addendum 4: the envelope's string fields
    // decode fatally — a non-fatal decode turned invalid
    // UTF-8 into U+FFFD replacement characters, minting
    // an identifier no encoder of this tree could have
    // produced instead of refusing the envelope.
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    }
    catch {
        return fail('invalid-envelope', 'a scheduled envelope string field is not valid UTF-8', { field });
    }
};
const fNum = (fields, field) => {
    const entry = fields.find((candidate) => candidate.field === field);
    return entry?.varint === undefined ? undefined : Number(entry.varint);
};
/**
 * Encode one scheduled message into its local envelope: the content is
 * built with the tree message encoder, encrypted under the reveal
 * key, and wrapped with the chat id and the send time. Window and
 * media-cap validation run BEFORE any encoding or encryption.
 */
const encodeScheduledMessage = (input, revealKey) => {
    if (hasDefinitiveRefusal(input)) {
        fail('invalid-input', 'schedule input carrying definitive failure fields cannot be encoded', { what: 'schedule input' });
    }
    const record = reqRecord(input, 'schedule input');
    rejectUnknownScheduleKeys(record);
    // HB-1004 addenda 28 + 11: snapshot every field exactly
    // once, and deep-snapshot the content — the registry key,
    // the envelope chatId, the media cap and the encoded bytes
    // must all name the same message. A getter chatId used to
    // register under one chat and encode another, and a getter
    // album items list passed the 1-media cap then encoded 2.
    // HB-795 addendum 35: the envelope (and its encoded
    // bytes) carries the canonical chat spelling, so the
    // firing host never receives a ghost-spelled target.
    const chatId = canonicalScheduledChatId(reqIdString(hostRead(() => record['chatId'], 'schedule input'), 'scheduled chatId'));
    const sendAtSeconds = reqSafeInt(hostRead(() => record['sendAtSeconds'], 'schedule input'), 'scheduled sendAtSeconds');
    const nowSeconds = reqSafeInt(hostRead(() => record['nowSeconds'], 'schedule input'), 'scheduled nowSeconds');
    const rawContent = hostRead(() => record['content'], 'schedule input');
    const rawId = hostRead(() => record['id'], 'schedule input');
    const rawIv = hostRead(() => record['iv'], 'schedule input');
    (0, exports.validateScheduleWindow)(chatId, sendAtSeconds, nowSeconds);
    const content = (0, content_js_1.snapshotPlainValue)(rawContent);
    enforceMediaCap(content);
    const id = rawId !== undefined ? reqIdString(rawId, 'scheduled id') : undefined;
    const protoBytes = (0, message_proto_js_1.buildMessageProto)(content);
    const payload = (0, exports.encryptWithRevealKey)(protoBytes, revealKey, {
        ...(rawIv !== undefined ? { iv: rawIv } : {})
    });
    const writer = new proto_js_1.ProtoWriter().stringField(1, chatId).varintField(2, BigInt(sendAtSeconds)).bytesField(3, payload);
    if (id !== undefined) {
        writer.stringField(4, id);
    }
    const envelope = { bytes: writer.finish(), chatId, sendAtSeconds, ...(id !== undefined ? { id } : {}) };
    return envelope;
};
exports.encodeScheduledMessage = encodeScheduledMessage;
/**
 * Decode a local envelope with its reveal key: decrypt the payload
 * and decode the content with the tree message parser. A malformed
 * envelope, a wrong key or an undecodable payload are structured
 * errors; nothing is returned half-decoded.
 */
const decodeScheduledMessage = (envelopeBytes, revealKey) => {
    if (hasDefinitiveRefusal(envelopeBytes)) {
        fail('invalid-envelope', 'a scheduled envelope carrying definitive failure fields cannot be decoded');
    }
    if (!isBytes(envelopeBytes) || envelopeBytes.length === 0) {
        fail('invalid-envelope', 'a scheduled envelope must be a non-empty Uint8Array');
    }
    let fields;
    try {
        fields = (0, proto_js_1.readProtoFields)(envelopeBytes);
    }
    catch {
        return fail('invalid-envelope', 'scheduled envelope bytes did not parse as protobuf fields');
    }
    // HB-1031: the decoder must refuse what the encoder refuses —
    // duplicated envelope fields (first-wins used to let a ghost
    // field shadow the real one), whitespace/control-bearing
    // chatId/id, and a send time outside the safe-integer range.
    // HB-1031 addendum 1: fields outside the recorded 1–4 layout
    // are refused too (a forged field 99 rode through silently),
    // the chatId is classified exactly like the encoder's target
    // check (a broadcast address the encoder rejects decoded
    // cleanly), and both identifiers take the encoder's length
    // cap.
    for (const entry of fields) {
        if (entry.field !== 1 && entry.field !== 2 && entry.field !== 3 && entry.field !== 4) {
            fail('invalid-envelope', 'a scheduled envelope carries a field outside the recorded layout', { field: entry.field });
        }
    }
    for (const field of [1, 2, 3, 4]) {
        if (fields.filter((entry) => entry.field === field).length > 1) {
            fail('invalid-envelope', 'a scheduled envelope field must not be duplicated', { field });
        }
    }
    const chatId = fString(fields, 1);
    const sendAtSeconds = fNum(fields, 2);
    const payload = fBytes(fields, 3);
    const id = fString(fields, 4);
    if (chatId === undefined ||
        chatId.length === 0 ||
        chatId.length > MAX_SCHEDULED_ID_LENGTH ||
        /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(chatId) ||
        sendAtSeconds === undefined ||
        !Number.isSafeInteger(sendAtSeconds) ||
        sendAtSeconds < 0 ||
        payload === undefined ||
        (id !== undefined && (id.length === 0 || id.length > MAX_SCHEDULED_ID_LENGTH || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(id)))) {
        fail('invalid-envelope', 'a scheduled envelope needs a chat id, a send time and an encrypted payload');
    }
    try {
        (0, exports.scheduledTargetKindOf)(chatId);
    }
    catch {
        fail('invalid-envelope', 'a scheduled envelope chat id is not a schedulable target');
    }
    const protoBytes = (0, exports.decryptWithRevealKey)(payload, revealKey);
    let content;
    try {
        content = (0, message_proto_js_1.parseMessageProto)(protoBytes).content;
    }
    catch (err) {
        return fail('invalid-envelope', 'the decrypted scheduled payload did not decode as a message', {
            // HB-1004 addendum 186: guarded code read — an
            // unreadable code degrades to 'unknown' instead
            // of escaping this capture raw.
            cause: isKernelErrorValue(err) ? ((0, safe_render_js_1.safeErrorCode)(err) ?? 'unknown') : 'unknown'
        });
    }
    return {
        chatId: chatId,
        sendAtSeconds: sendAtSeconds,
        ...(id !== undefined ? { id } : {}),
        content
    };
};
exports.decodeScheduledMessage = decodeScheduledMessage;
/**
 * Build a conditional-reveal message: the content leaves inside the
 * encrypted envelope, and only the holder of the returned reveal key
 * can open it later with decodeScheduledMessage. When the caller
 * supplies no key, a fresh random one is minted and returned.
 */
const buildConditionalRevealMessage = (input, revealKey) => {
    const key = revealKey !== undefined ? requireRevealKey(revealKey) : (0, exports.generateRevealKey)();
    const envelope = (0, exports.encodeScheduledMessage)(input, key);
    return { envelope, revealKey: new Uint8Array(key) };
};
exports.buildConditionalRevealMessage = buildConditionalRevealMessage;
// ---- server-scheduled conditional reveal (HB-795 addendum 97) ---------------------------------
/** secretEncType of the scheduled-message conditional reveal (recorded, D-1475-A). */
exports.SCHEDULED_SECRET_ENC_TYPE = 3;
/** Content kinds the recorded server-scheduled form accepts. */
exports.SERVER_SCHEDULED_CONTENT_KINDS = ['text', 'extendedText', 'image', 'video'];
/**
 * The recorded server-scheduled content gate (HB-795
 * addendum 97): only conversation/extendedText/image/video
 * schedule; edits and view-once content are refused by
 * name before any sealing, because the server reveals the
 * sealed proto verbatim and neither shape survives that
 * reveal honestly.
 */
const assertServerSchedulableContent = (content) => {
    let kind = '';
    try {
        kind = (0, message_proto_js_1.contentKindOf)(content);
    }
    catch {
        fail('invalid-input', 'server-scheduled content must be a readable content value');
    }
    if (!exports.SERVER_SCHEDULED_CONTENT_KINDS.includes(kind)) {
        fail('unsupported-content', `server-scheduled messages carry only text, extendedText, image or video content, got "${kind}"`, { kind });
    }
    const inner = content[kind];
    if (isRecord(inner)) {
        let viewOnce;
        try {
            viewOnce = inner['viewOnce'];
        }
        catch {
            fail('invalid-input', 'server-scheduled content could not be read (an accessor threw)');
        }
        if (viewOnce === true) {
            fail('unsupported-content', 'view-once content cannot be server-scheduled', { kind });
        }
    }
};
/**
 * The recorded server-scheduled target gate (HB-795
 * addendum 97): hosted, newsletter, broadcast and bot
 * targets are refused — the server-held reveal dispatches
 * to chats and groups only. The local surface's newsletter
 * window (D-1481-B) is a separate recorded form and is
 * not widened by this gate.
 */
const assertServerSchedulableTarget = (chatId) => {
    const parsed = (0, jid_js_1.parseJid)(chatId);
    if (parsed !== undefined && (parsed.server === 'hosted' || parsed.server === 'hosted.lid')) {
        fail('invalid-target', 'server-scheduled messages refuse hosted targets', { chatId });
    }
    const kind = (0, identity_js_1.classifyAddress)(chatId);
    if (kind === 'newsletter' || kind === 'broadcast' || kind === 'other') {
        fail('invalid-target', `server-scheduled messages need a chat or group target, got address kind "${kind}"`, { chatId });
    }
    (0, exports.scheduledTargetKindOf)(chatId);
};
/**
 * Seal one schedulable content value under a reveal key
 * (HB-795 addendum 97): AES-256-GCM over the tree message
 * proto bytes, with the IV and the ciphertext||tag as
 * separate fields — the recorded secretEncryptedMessage
 * layout, unlike the local envelope's IV-prepended form.
 */
const sealScheduledMessage = (content, revealKey, options = {}) => {
    if (options === null || typeof options !== 'object') {
        fail('invalid-input', 'sealScheduledMessage options must be an object when supplied');
    }
    if (hasDefinitiveRefusal(options)) {
        fail('invalid-input', 'sealScheduledMessage options carrying definitive failure fields cannot be used');
    }
    const key = requireRevealKey(revealKey);
    const snapshot = (0, content_js_1.snapshotPlainValue)(content);
    assertServerSchedulableContent(snapshot);
    const protoBytes = (0, message_proto_js_1.buildMessageProto)(snapshot);
    const suppliedIv = options.iv;
    let iv;
    if (suppliedIv !== undefined) {
        if (hasDefinitiveRefusal(suppliedIv)) {
            fail('reveal-iv-invalid', 'a supplied reveal IV carrying definitive failure fields cannot be used', {
                length: isBytes(suppliedIv) ? (0, safe_render_js_1.intrinsicByteLength)(suppliedIv) : -1
            });
        }
        if (!isBytes(suppliedIv) || (0, safe_render_js_1.intrinsicByteLength)(suppliedIv) !== GCM_IV_LENGTH) {
            fail('reveal-iv-invalid', `a supplied reveal IV must be exactly ${GCM_IV_LENGTH} bytes`, {
                length: isBytes(suppliedIv) ? (0, safe_render_js_1.intrinsicByteLength)(suppliedIv) : -1
            });
        }
        iv = (0, safe_render_js_1.copyIntrinsicBytes)(suppliedIv);
    }
    else {
        iv = new Uint8Array((0, node_crypto_1.randomBytes)(GCM_IV_LENGTH));
    }
    const cipher = (0, node_crypto_1.createCipheriv)('aes-256-gcm', Buffer.from(new Uint8Array(key)), Buffer.from(iv));
    const body = Buffer.concat([cipher.update(Buffer.from(new Uint8Array(protoBytes))), cipher.final()]);
    const tag = cipher.getAuthTag();
    const encPayload = new Uint8Array(body.length + tag.length);
    encPayload.set(new Uint8Array(body), 0);
    encPayload.set(new Uint8Array(tag), body.length);
    return { encIv: iv, encPayload };
};
exports.sealScheduledMessage = sealScheduledMessage;
/**
 * Open one sealed scheduled payload with its reveal key
 * (HB-795 addendum 97). A wrong key or tampered bytes
 * fail the GCM authentication as one structured error;
 * the opened proto decodes through the tree parser.
 */
const openScheduledMessage = (sealed, revealKey) => {
    const key = requireRevealKey(revealKey);
    // fix2368: a sealed record carrying definitive failure
    // fields takes the reveal-iv-invalid verdict an
    // error-only sealed record already earns.
    if (hasDefinitiveRefusal(sealed)) {
        fail('reveal-iv-invalid', 'a sealed scheduled message carrying definitive failure fields cannot be opened');
    }
    if (!isRecord(sealed)) {
        fail('invalid-input', 'a sealed scheduled message must be an object carrying encIv and encPayload');
    }
    const encIv = hostRead(() => sealed['encIv'], 'sealed scheduled message');
    const encPayload = hostRead(() => sealed['encPayload'], 'sealed scheduled message');
    if (hasDefinitiveRefusal(encIv)) {
        fail('reveal-iv-invalid', 'a sealed scheduled message encIv carrying definitive failure fields cannot be opened');
    }
    if (!isBytes(encIv) || (0, safe_render_js_1.intrinsicByteLength)(encIv) !== GCM_IV_LENGTH) {
        fail('reveal-iv-invalid', `a sealed scheduled message carries a ${GCM_IV_LENGTH}-byte encIv`);
    }
    if (hasDefinitiveRefusal(encPayload)) {
        fail('reveal-decrypt-failed', 'a sealed scheduled payload carrying definitive failure fields cannot be opened');
    }
    if (!isBytes(encPayload) || (0, safe_render_js_1.intrinsicByteLength)(encPayload) <= GCM_TAG_LENGTH) {
        fail('reveal-decrypt-failed', 'a sealed scheduled payload must carry a ciphertext and a GCM tag');
    }
    const payloadBytes = (0, safe_render_js_1.copyIntrinsicBytes)(encPayload);
    const tag = payloadBytes.subarray(payloadBytes.length - GCM_TAG_LENGTH);
    const body = payloadBytes.subarray(0, payloadBytes.length - GCM_TAG_LENGTH);
    let protoBytes;
    try {
        const decipher = (0, node_crypto_1.createDecipheriv)('aes-256-gcm', Buffer.from(key), Buffer.from((0, safe_render_js_1.copyIntrinsicBytes)(encIv)));
        decipher.setAuthTag(Buffer.from(tag));
        protoBytes = new Uint8Array(Buffer.concat([decipher.update(Buffer.from(body)), decipher.final()]));
    }
    catch {
        return fail('reveal-decrypt-failed', 'sealed scheduled payload authentication failed (wrong key or tampered bytes)');
    }
    try {
        return (0, message_proto_js_1.parseMessageProto)(protoBytes).content;
    }
    catch (err) {
        return fail('invalid-envelope', 'the opened scheduled payload did not decode as a message', {
            cause: isKernelErrorValue(err) ? ((0, safe_render_js_1.safeErrorCode)(err) ?? 'unknown') : 'unknown'
        });
    }
};
exports.openScheduledMessage = openScheduledMessage;
/**
 * Build one server-scheduled conditional-reveal message
 * (HB-795 addendum 97): the content seals under the
 * one-time reveal key and leaves as a
 * secretEncryptedMessage of type SCHEDULED_MESSAGE
 * naming the scheduled message's own key and the reveal
 * key id. Window, target and content gates run before
 * any sealing. The dispatch stanza slot for scheduleAt
 * is unrecorded — the caller carries scheduleAtSeconds /
 * revealKeyId to the server side it owns.
 */
const buildServerScheduledMessage = (input) => {
    if (hasDefinitiveRefusal(input)) {
        fail('invalid-input', 'server-scheduled input carrying definitive failure fields cannot be built', { what: 'server-scheduled input' });
    }
    const record = reqRecord(input, 'server-scheduled input');
    // The target gate judges the caller's spelling: the
    // canonical fold maps hosted onto its plain twin, and
    // the recorded refusal names the hosted form itself.
    const rawChatId = reqIdString(hostRead(() => record['chatId'], 'server-scheduled input'), 'server-scheduled chatId');
    assertServerSchedulableTarget(rawChatId);
    const chatId = canonicalScheduledChatId(rawChatId);
    const messageId = reqIdString(hostRead(() => record['messageId'], 'server-scheduled input'), 'server-scheduled messageId');
    const scheduleAtSeconds = reqSafeInt(hostRead(() => record['scheduleAtSeconds'], 'server-scheduled input'), 'server-scheduled scheduleAtSeconds');
    const nowSeconds = reqSafeInt(hostRead(() => record['nowSeconds'], 'server-scheduled input'), 'server-scheduled nowSeconds');
    const revealKeyId = reqIdString(hostRead(() => record['revealKeyId'], 'server-scheduled input'), 'server-scheduled revealKeyId');
    const rawContent = hostRead(() => record['content'], 'server-scheduled input');
    const rawKey = hostRead(() => record['revealKey'], 'server-scheduled input');
    const rawIv = hostRead(() => record['iv'], 'server-scheduled input');
    (0, exports.validateScheduleWindow)(chatId, scheduleAtSeconds, nowSeconds);
    const key = rawKey !== undefined ? requireRevealKey(rawKey) : (0, exports.generateRevealKey)();
    const sealed = (0, exports.sealScheduledMessage)(rawContent, key, {
        ...(rawIv !== undefined ? { iv: rawIv } : {})
    });
    return {
        content: {
            secretEncryptedMessage: {
                targetMessageKey: { chat: chatId, id: messageId, fromMe: true },
                encPayload: sealed.encPayload,
                encIv: sealed.encIv,
                secretEncType: exports.SCHEDULED_SECRET_ENC_TYPE,
                remoteKeyId: revealKeyId
            }
        },
        scheduleAtSeconds,
        revealKeyId,
        revealKey: new Uint8Array(key)
    };
};
exports.buildServerScheduledMessage = buildServerScheduledMessage;
/**
 * Parse one received server-scheduled conditional reveal
 * (HB-795 addendum 97): the content must be a
 * secretEncryptedMessage of type SCHEDULED_MESSAGE
 * carrying its encIv/encPayload; the reveal key opens it
 * to the scheduled content. Any other shape refuses
 * structurally — a type-2 edit add-on is not a scheduled
 * reveal and must not open through this surface.
 */
const parseServerScheduledMessage = (content, revealKey) => {
    if (hasDefinitiveRefusal(content)) {
        fail('invalid-input', 'a server-scheduled reveal carrying definitive failure fields cannot be parsed');
    }
    if (!isRecord(content)) {
        fail('invalid-input', 'a server-scheduled reveal must be a content object');
    }
    const wrapped = hostRead(() => content['secretEncryptedMessage'], 'server-scheduled reveal');
    if (hasDefinitiveRefusal(wrapped)) {
        fail('invalid-input', 'a server-scheduled secretEncryptedMessage carrying definitive failure fields cannot be parsed');
    }
    if (!isRecord(wrapped)) {
        fail('invalid-input', 'a server-scheduled reveal carries a secretEncryptedMessage');
    }
    const node = wrapped;
    const secretEncType = hostRead(() => node['secretEncType'], 'server-scheduled reveal');
    if (secretEncType !== exports.SCHEDULED_SECRET_ENC_TYPE) {
        fail('unsupported-content', 'a server-scheduled reveal states secretEncType 3 (SCHEDULED_MESSAGE)', {
            secretEncType: typeof secretEncType === 'number' ? secretEncType : -1
        });
    }
    const keyRecord = hostRead(() => node['targetMessageKey'], 'server-scheduled reveal');
    if (hasDefinitiveRefusal(keyRecord)) {
        fail('invalid-input', 'a server-scheduled target message key carrying definitive failure fields cannot be parsed');
    }
    if (!isRecord(keyRecord)) {
        fail('invalid-input', 'a server-scheduled reveal names its target message key');
    }
    const key = keyRecord;
    const chat = hostRead(() => key['chat'], 'server-scheduled reveal');
    const id = hostRead(() => key['id'], 'server-scheduled reveal');
    const fromMe = hostRead(() => key['fromMe'], 'server-scheduled reveal');
    const participant = hostRead(() => key['participant'], 'server-scheduled reveal');
    if (typeof chat !== 'string' || chat.length === 0 || typeof id !== 'string' || id.length === 0 || typeof fromMe !== 'boolean') {
        fail('invalid-input', 'a server-scheduled reveal target key states chat, id and fromMe');
    }
    const remoteKeyId = hostRead(() => node['remoteKeyId'], 'server-scheduled reveal');
    const opened = (0, exports.openScheduledMessage)({ encIv: hostRead(() => node['encIv'], 'server-scheduled reveal'), encPayload: hostRead(() => node['encPayload'], 'server-scheduled reveal') }, revealKey);
    return {
        content: opened,
        ...(typeof remoteKeyId === 'string' && remoteKeyId.length > 0 ? { revealKeyId: remoteKeyId } : {}),
        targetMessageKey: {
            chat: chat,
            id: id,
            fromMe: fromMe,
            ...(typeof participant === 'string' && participant.length > 0 ? { participant } : {})
        }
    };
};
exports.parseServerScheduledMessage = parseServerScheduledMessage;
/**
 * Build the local meta node for one scheduled entry:
 * <scheduled id to send_at>. This is this module's own node layout —
 * the wire shape of a scheduled stanza is not recorded (see the
 * header), so no server stanza is claimed here.
 */
const buildScheduledMsgMetaNode = (meta) => {
    // fix2431 (HB-1031 addendum 5): meta carrying definitive
    // failure fields is a scheduled entry read marked
    // failed — building its node named an entry the caller
    // declared unread. It takes the invalid-input verdict
    // an error-only meta already earns.
    if (hasDefinitiveRefusal(meta)) {
        fail('invalid-input', 'scheduled meta carrying definitive failure fields cannot be built', { what: 'scheduled meta' });
    }
    const record = reqRecord(meta, 'scheduled meta');
    const id = reqIdString(record['id'], 'scheduled meta id');
    // HB-1018 addendum 31: chatId is an identifier — reqString let
    // ' ' and C0/DEL-bearing addresses into the meta node.
    // HB-1031 addendum 2: the meta node names a scheduling
    // target, so it takes the same target binding the
    // encode/decode paths enforce — a status, foreign or
    // non-digit address used to ride verbatim.
    const chatId = reqIdString(record['chatId'], 'scheduled meta chatId');
    (0, exports.scheduledTargetKindOf)(chatId);
    const sendAtSeconds = reqSafeInt(record['sendAtSeconds'], 'scheduled meta sendAtSeconds');
    return { tag: 'scheduled', attrs: { id, to: chatId, send_at: String(sendAtSeconds) }, content: [] };
};
exports.buildScheduledMsgMetaNode = buildScheduledMsgMetaNode;
/**
 * Build the validated local unschedule descriptor. PARTIAL: no
 * protocol-message type for unscheduling is recorded in this tree
 * (the recorded protocol types are revoke / ephemeral-setting /
 * phone-share / edit / limit-sharing), so no wire type number is
 * invented — the descriptor is what a future recorded wire adapter,
 * and the local registry's cancel(), consume.
 */
const buildUnscheduleProtocolMessage = (input) => {
    // fix2431: an unschedule input carrying definitive
    // failure fields cancels nothing that could have been
    // scheduled — the same invalid-input verdict as above.
    if (hasDefinitiveRefusal(input)) {
        fail('invalid-input', 'unschedule input carrying definitive failure fields cannot be built', { what: 'unschedule input' });
    }
    const record = reqRecord(input, 'unschedule input');
    // HB-1031 addendum 2: same target binding as the meta
    // builder — an unschedule descriptor for a ghost target
    // cancels nothing that could ever have been scheduled.
    const chatId = reqIdString(record['chatId'], 'unschedule chatId');
    (0, exports.scheduledTargetKindOf)(chatId);
    return {
        kind: 'unschedule',
        // HB-1018 addendum 31: same identifier binding as the meta builder.
        chatId,
        scheduledId: reqIdString(record['scheduledId'], 'unschedule scheduledId')
    };
};
exports.buildUnscheduleProtocolMessage = buildUnscheduleProtocolMessage;
// ---- NACK 419 ---------------------------------------------------------------------------------
// fix2432 (HB-862 addendum 2): a stanza carrying a
// definitive refusal field on the node, its attrs, its
// content list, a child or a child's attrs is a stanza
// read marked failed — translating its lawful 419 child
// into nack-419 dressed a refused read as the recorded
// server verdict. Only the definitive fields are judged;
// an unreadable layer is refused like a stated one. The
// child walk is bounded like the stanza reader's own.
const nackCarriesDefinitiveRefusal = (node) => {
    if (hasDefinitiveRefusal(node)) {
        return true;
    }
    let attrs;
    let content;
    try {
        attrs = node['attrs'];
        content = node['content'];
    }
    catch {
        return true;
    }
    if (hasDefinitiveRefusal(attrs) || hasDefinitiveRefusal(content)) {
        return true;
    }
    if (!isArrayValue(content)) {
        return false;
    }
    let examined = 0;
    try {
        for (const child of content) {
            examined += 1;
            if (examined > 8192) {
                break;
            }
            if (hasDefinitiveRefusal(child)) {
                return true;
            }
            if (isRecord(child) && hasDefinitiveRefusal(child['attrs'])) {
                return true;
            }
        }
    }
    catch {
        return true;
    }
    return false;
};
/**
 * Translate a NACK / error stanza of the scheduled surface into a
 * structured error: the recorded code 419 becomes
 * 'scheduled/nack-419', any other stanza error code becomes
 * 'scheduled/nack', and a stanza carrying no error at all is rejected
 * as 'scheduled/invalid-nack' instead of being dressed up as a NACK.
 */
const scheduledErrorFromNack = (node) => {
    if (!isRecord(node)) {
        return new errors_js_1.KernelError('scheduled/invalid-nack', 'a scheduled NACK must be a stanza node');
    }
    // fix2432: the definitive-field judgement above — a
    // refused stanza read is no NACK, whatever code its
    // error child states.
    if (nackCarriesDefinitiveRefusal(node)) {
        return new errors_js_1.KernelError('scheduled/invalid-nack', 'a scheduled NACK stanza carrying definitive failure fields is not a NACK');
    }
    let tag;
    try {
        tag = node.tag;
    }
    catch {
        return new errors_js_1.KernelError('scheduled/invalid-nack', 'a scheduled NACK must be a stanza node');
    }
    if (typeof tag !== 'string') {
        return new errors_js_1.KernelError('scheduled/invalid-nack', 'a scheduled NACK must be a stanza node');
    }
    const info = (0, iq_js_1.stanzaErrorOf)(node);
    if (info === undefined) {
        return new errors_js_1.KernelError('scheduled/invalid-nack', 'the stanza carries no error, so it is not a NACK');
    }
    if (info.code === String(exports.SCHEDULED_NACK_CODE)) {
        return new errors_js_1.KernelError('scheduled/nack-419', `the server NACKed the scheduled message with the recorded code ${exports.SCHEDULED_NACK_CODE}`, {
            stanzaCode: info.code,
            ...(info.text !== undefined ? { stanzaText: info.text } : {})
        });
    }
    return new errors_js_1.KernelError('scheduled/nack', `the server NACKed the scheduled message${info.text ? `: ${info.text}` : ''}`, {
        ...(info.code !== undefined ? { stanzaCode: info.code } : {}),
        ...(info.text !== undefined ? { stanzaText: info.text } : {})
    });
};
exports.scheduledErrorFromNack = scheduledErrorFromNack;
/** True when an error is the structured form of the recorded 419 NACK. An unreadable code answers false (HB-1004 addendum 186). */
const isScheduledNack419 = (err) => isKernelErrorValue(err) && (0, safe_render_js_1.safeErrorCode)(err) === 'scheduled/nack-419';
exports.isScheduledNack419 = isScheduledNack419;
/**
 * Per-instance registry of scheduled entries. It enforces the
 * recorded per-chat cap of 30: the 31st entry for one chat is a
 * structured 'scheduled/chat-cap-exceeded', never a silent eviction —
 * dropping someone's scheduled message quietly is worse than
 * refusing it. State lives on the instance; dispose() empties it.
 */
// HB-1004 addendum 11: registry entries leave as copies —
// mutating a returned entry (or its envelope) used to rewrite
// the registry's own chatId/envelope while count() disagreed.
const copyEntry = (entry) => ({
    id: entry.id,
    chatId: entry.chatId,
    sendAtSeconds: entry.sendAtSeconds,
    envelope: {
        bytes: new Uint8Array(entry.envelope.bytes),
        chatId: entry.envelope.chatId,
        sendAtSeconds: entry.envelope.sendAtSeconds,
        ...(entry.envelope.id !== undefined ? { id: entry.envelope.id } : {})
    }
});
class ScheduledMessageRegistry {
    chats = new Map();
    sequence = 0;
    /** Validate, encode and register one scheduled message under the reveal key. */
    add(input, revealKey) {
        const record = reqRecord(input, 'schedule input');
        rejectUnknownScheduleKeys(record);
        // Snapshot the input once (HB-1004 addendum 28): the
        // registry key below and the envelope encode must read
        // the same chatId/content, not two getter answers.
        const rawId = record['id'];
        const rawIv = record['iv'];
        const snapshotInput = {
            chatId: record['chatId'],
            content: record['content'],
            sendAtSeconds: record['sendAtSeconds'],
            nowSeconds: record['nowSeconds'],
            ...(rawId !== undefined ? { id: rawId } : {}),
            ...(rawIv !== undefined ? { iv: rawIv } : {})
        };
        // HB-795 addendum 35: one canonical registry key per
        // chat — the cap, the duplicate-id check and the
        // envelope all judge the same spelling.
        const chatId = canonicalScheduledChatId(reqString(snapshotInput.chatId, 'scheduled chatId'));
        snapshotInput.chatId = chatId;
        const existing = this.chats.get(chatId);
        if (existing !== undefined && existing.size >= exports.SCHEDULED_PER_CHAT_CAP) {
            fail('chat-cap-exceeded', `chat ${chatId} already holds the recorded cap of ${exports.SCHEDULED_PER_CHAT_CAP} scheduled messages`, {
                chatId,
                cap: exports.SCHEDULED_PER_CHAT_CAP,
                count: existing.size
            });
        }
        // HB-993: validate and encode BEFORE inserting anything.
        // Inserting the empty per-chat map first meant every
        // refused add (bad window, bad content, bad key) left a
        // permanent ghost chat behind — invisible to count() /
        // list() / dueEntries(), yet consuming one of the
        // MAX_REGISTRY_CHATS slots until the registry refused
        // valid adds as full while functionally empty.
        const envelope = (0, exports.encodeScheduledMessage)(snapshotInput, revealKey);
        let id = envelope.id;
        if (id !== undefined) {
            if (existing?.has(id)) {
                fail('duplicate-id', `a scheduled entry with id "${id}" already exists for chat ${chatId}`, { chatId, id });
            }
        }
        else {
            // HB-993: the automatic id must skip ids the host
            // already registered manually in this chat instead of
            // colliding with one and losing the entry.
            do {
                id = `sched-${++this.sequence}`;
            } while (existing?.has(id));
        }
        let chat = existing;
        if (chat === undefined) {
            if (this.chats.size >= MAX_REGISTRY_CHATS) {
                fail('registry-full', `the scheduled registry already tracks ${MAX_REGISTRY_CHATS} chats`);
            }
            chat = new Map();
            this.chats.set(chatId, chat);
        }
        const entry = { id, chatId, sendAtSeconds: envelope.sendAtSeconds, envelope };
        chat.set(id, entry);
        return copyEntry(entry);
    }
    /** Cancel one entry from an unschedule descriptor; true when an entry was actually removed. */
    cancel(descriptor) {
        // fix2504 (HB-993 addendum 1): a descriptor
        // carrying definitive failure fields is an
        // unschedule read stated failed — it cancels
        // nothing, however lawful the chat and id beside
        // the refusal.
        if (hasDefinitiveRefusal(descriptor)) {
            fail('invalid-input', 'unschedule descriptor carrying definitive failure fields cannot cancel', {
                what: 'unschedule descriptor'
            });
        }
        const record = reqRecord(descriptor, 'unschedule descriptor');
        if (record['kind'] !== 'unschedule') {
            fail('invalid-input', 'cancel requires an unschedule descriptor from buildUnscheduleProtocolMessage');
        }
        // HB-795 addendum 35: cancel looks up the canonical
        // key, so any spelling of the chat cancels the entry
        // any other spelling registered.
        const chatId = canonicalScheduledChatId(reqString(record['chatId'], 'unschedule chatId'));
        const scheduledId = reqIdString(record['scheduledId'], 'unschedule scheduledId');
        const chat = this.chats.get(chatId);
        if (chat === undefined) {
            return false;
        }
        const removed = chat.delete(scheduledId);
        if (chat.size === 0) {
            this.chats.delete(chatId);
        }
        return removed;
    }
    /**
     * Every entry whose send time has arrived at `nowSeconds`, across
     * all chats, oldest-due first (ties break on the entry id, so the
     * order is deterministic). The registry exposes no chat list, so
     * without this walk a host that wants to fire due messages cannot
     * enumerate them at all — list() alone only answers per chat the
     * host already knows. Pure local bookkeeping: entries are
     * returned, not removed; firing and cancelling stay the caller's
     * explicit steps.
     */
    dueEntries(nowSeconds) {
        const now = reqSafeInt(nowSeconds, 'scheduled nowSeconds');
        const due = [];
        for (const chat of this.chats.values()) {
            for (const entry of chat.values()) {
                if (entry.sendAtSeconds <= now) {
                    due.push(copyEntry(entry));
                }
            }
        }
        return due.sort((a, b) => a.sendAtSeconds - b.sendAtSeconds || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
    count(chatId) {
        return this.chats.get(canonicalScheduledChatId(chatId))?.size ?? 0;
    }
    list(chatId) {
        return [...(this.chats.get(canonicalScheduledChatId(chatId))?.values() ?? [])].map(copyEntry);
    }
    dispose() {
        this.chats.clear();
    }
}
exports.ScheduledMessageRegistry = ScheduledMessageRegistry;
//# sourceMappingURL=scheduled.js.map