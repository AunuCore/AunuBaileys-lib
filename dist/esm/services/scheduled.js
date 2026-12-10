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
// All state lives in class instances (no module singleton). Every
// malformed input is rejected at the boundary with a structured
// KernelError whose code starts with 'scheduled/'. Nothing is
// silently coerced.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { classifyAddress } from '../identity/identity.js';
import { KernelError } from '../kernel/errors.js';
import { ProtoWriter, readProtoFields } from '../kernel/session/proto.js';
import { stanzaErrorOf } from './iq.js';
import { buildMessageProto, contentKindOf, parseMessageProto } from './message-proto.js';
// ---- recorded limits ---------------------------------------------------------
export const REVEAL_KEY_LENGTH = 32;
export const SCHEDULED_PER_CHAT_CAP = 30;
export const SCHEDULED_MAX_MEDIA_ATTACHMENTS = 1;
export const SCHEDULED_MIN_DELAY_SECONDS = 600;
export const SCHEDULED_CHAT_MAX_DELAY_SECONDS = 14 * 24 * 60 * 60;
export const SCHEDULED_NEWSLETTER_MAX_DELAY_SECONDS = 30 * 24 * 60 * 60;
/** Recorded NACK code of the scheduled surface. */
export const SCHEDULED_NACK_CODE = 419;
const GCM_IV_LENGTH = 12;
const GCM_TAG_LENGTH = 16;
/** Registry bound on distinct chats (invariant A: every collection is capped). */
const MAX_REGISTRY_CHATS = 1_000;
// ---- errors and guards ---------------------------------------------------------
const fail = (code, message, context) => {
    throw new KernelError(`scheduled/${code}`, message, context);
};
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const reqRecord = (value, what) => {
    if (!isRecord(value)) {
        fail('invalid-input', `${what} must be an object`, { what });
    }
    return value;
};
const reqString = (value, what) => {
    if (typeof value !== 'string' || value.length === 0) {
        fail('invalid-input', `${what} must be a non-empty string`, { what });
    }
    return value;
};
const reqSafeInt = (value, what) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        fail('invalid-input', `${what} must be a finite non-negative safe integer`, { what });
    }
    return value;
};
const requireRevealKey = (value) => {
    if (!(value instanceof Uint8Array) || value.length !== REVEAL_KEY_LENGTH) {
        fail('reveal-key-invalid', `a reveal key must be exactly ${REVEAL_KEY_LENGTH} bytes`, {
            length: value instanceof Uint8Array ? value.length : -1
        });
    }
    return value;
};
/** Classify a scheduling target: a newsletter address gets the newsletter window; a user or group address is a chat. Anything else cannot be scheduled to. */
export const scheduledTargetKindOf = (chatId) => {
    const id = reqString(chatId, 'scheduled chatId');
    const kind = classifyAddress(id);
    if (kind === 'newsletter') {
        return 'newsletter';
    }
    if (kind === 'user-pn' || kind === 'user-lid' || kind === 'group') {
        return 'chat';
    }
    return fail('invalid-target', `scheduled messages need a chat or newsletter address, got address kind "${kind}"`, { chatId: id });
};
/**
 * Validate the scheduling window against the caller's clock: the delay
 * (sendAtSeconds - nowSeconds) must lie inside the recorded window for
 * the target kind — at least 600 s, at most 14 days for a chat and
 * 30 days for a newsletter.
 */
export const validateScheduleWindow = (chatId, sendAtSeconds, nowSeconds) => {
    const targetKind = scheduledTargetKindOf(chatId);
    const sendAt = reqSafeInt(sendAtSeconds, 'scheduled sendAtSeconds');
    const now = reqSafeInt(nowSeconds, 'scheduled nowSeconds');
    const maxDelaySeconds = targetKind === 'newsletter' ? SCHEDULED_NEWSLETTER_MAX_DELAY_SECONDS : SCHEDULED_CHAT_MAX_DELAY_SECONDS;
    const delaySeconds = sendAt - now;
    if (delaySeconds < SCHEDULED_MIN_DELAY_SECONDS || delaySeconds > maxDelaySeconds) {
        fail('invalid-window', `a ${targetKind} schedule must be between ${SCHEDULED_MIN_DELAY_SECONDS} and ${maxDelaySeconds} seconds ahead, got ${delaySeconds}`, { targetKind, delaySeconds, minDelaySeconds: SCHEDULED_MIN_DELAY_SECONDS, maxDelaySeconds });
    }
    return { targetKind, delaySeconds, maxDelaySeconds };
};
// ---- media counting ---------------------------------------------------------------
const SINGLE_MEDIA_KINDS = new Set(['image', 'video', 'audio', 'document', 'sticker', 'stickerAudio']);
/**
 * Count the media attachments of one content value under the recorded
 * rule (at most 1 per scheduled message): a single media shape counts
 * 1, an album counts its items (or its declared expected counts when
 * it carries no items), a product with an image counts 1, every other
 * shape counts 0.
 */
export const countScheduledMedia = (content) => {
    const kind = contentKindOf(content);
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
            throw new KernelError('content/invalid-shape', 'album content must be an object', { what: 'album' });
        }
        if (Array.isArray(album['items'])) {
            return album['items'].length;
        }
        const images = typeof album['expectedImageCount'] === 'number' ? album['expectedImageCount'] : 0;
        const videos = typeof album['expectedVideoCount'] === 'number' ? album['expectedVideoCount'] : 0;
        return images + videos;
    }
    if (kind === 'product') {
        const product = content.product;
        // HB-929: same inner-shape guard as the album branch.
        if (!isRecord(product)) {
            throw new KernelError('content/invalid-shape', 'product content must be an object', { what: 'product' });
        }
        return product['image'] !== undefined ? 1 : 0;
    }
    return 0;
};
const enforceMediaCap = (content) => {
    const count = countScheduledMedia(content);
    if (count > SCHEDULED_MAX_MEDIA_ATTACHMENTS) {
        fail('too-many-media', `a scheduled message carries at most ${SCHEDULED_MAX_MEDIA_ATTACHMENTS} media attachment, got ${count}`, { count });
    }
};
// ---- reveal-key encryption -----------------------------------------------------------
/** Mint a fresh 32-byte reveal key. */
export const generateRevealKey = () => new Uint8Array(randomBytes(REVEAL_KEY_LENGTH));
/**
 * Encrypt bytes under a 32-byte reveal key with AES-256-GCM. The
 * output layout is iv (12 bytes) || ciphertext || GCM tag (16 bytes),
 * so the value is self-contained for decryption.
 */
export const encryptWithRevealKey = (plaintext, revealKey, options = {}) => {
    // HB-862: the default parameter only covers `undefined` — an
    // explicit null (or any non-object) options value would be
    // dereferenced at `options.iv` below into a raw TypeError with
    // no code. Refuse it with the function's structured input error.
    if (options === null || typeof options !== 'object') {
        fail('invalid-input', 'encryptWithRevealKey options must be an object when supplied');
    }
    const key = requireRevealKey(revealKey);
    if (!(plaintext instanceof Uint8Array) || plaintext.length === 0) {
        fail('invalid-input', 'encryptWithRevealKey requires a non-empty Uint8Array plaintext');
    }
    let iv;
    if (options.iv !== undefined) {
        if (!(options.iv instanceof Uint8Array) || options.iv.length !== GCM_IV_LENGTH) {
            fail('reveal-iv-invalid', `a supplied reveal IV must be exactly ${GCM_IV_LENGTH} bytes`, {
                length: options.iv instanceof Uint8Array ? options.iv.length : -1
            });
        }
        iv = options.iv;
    }
    else {
        iv = new Uint8Array(randomBytes(GCM_IV_LENGTH));
    }
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(iv));
    const body = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()]);
    const tag = cipher.getAuthTag();
    const out = new Uint8Array(iv.length + body.length + tag.length);
    out.set(iv, 0);
    out.set(new Uint8Array(body), iv.length);
    out.set(new Uint8Array(tag), iv.length + body.length);
    return out;
};
/**
 * Decrypt a value produced by encryptWithRevealKey. A wrong key, a
 * truncated value or any tampered byte fails the GCM authentication
 * and is reported as one structured error — never partial plaintext.
 */
export const decryptWithRevealKey = (payload, revealKey) => {
    const key = requireRevealKey(revealKey);
    if (!(payload instanceof Uint8Array) || payload.length <= GCM_IV_LENGTH + GCM_TAG_LENGTH) {
        fail('reveal-decrypt-failed', 'a reveal payload must carry an IV, a ciphertext and a GCM tag', {
            length: payload instanceof Uint8Array ? payload.length : -1
        });
    }
    const bytes = payload;
    const iv = bytes.subarray(0, GCM_IV_LENGTH);
    const tag = bytes.subarray(bytes.length - GCM_TAG_LENGTH);
    const body = bytes.subarray(GCM_IV_LENGTH, bytes.length - GCM_TAG_LENGTH);
    try {
        const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(iv));
        decipher.setAuthTag(Buffer.from(tag));
        return new Uint8Array(Buffer.concat([decipher.update(Buffer.from(body)), decipher.final()]));
    }
    catch {
        return fail('reveal-decrypt-failed', 'reveal payload authentication failed (wrong key or tampered bytes)');
    }
};
const fBytes = (fields, field) => fields.find((entry) => entry.field === field)?.bytes;
const fString = (fields, field) => {
    const bytes = fBytes(fields, field);
    return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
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
export const encodeScheduledMessage = (input, revealKey) => {
    const record = reqRecord(input, 'schedule input');
    const chatId = reqString(record['chatId'], 'scheduled chatId');
    const sendAtSeconds = reqSafeInt(record['sendAtSeconds'], 'scheduled sendAtSeconds');
    const nowSeconds = reqSafeInt(record['nowSeconds'], 'scheduled nowSeconds');
    validateScheduleWindow(chatId, sendAtSeconds, nowSeconds);
    const content = record['content'];
    enforceMediaCap(content);
    const id = record['id'] !== undefined ? reqString(record['id'], 'scheduled id') : undefined;
    const protoBytes = buildMessageProto(content);
    const payload = encryptWithRevealKey(protoBytes, revealKey, {
        ...(record['iv'] !== undefined ? { iv: record['iv'] } : {})
    });
    const writer = new ProtoWriter().stringField(1, chatId).varintField(2, BigInt(sendAtSeconds)).bytesField(3, payload);
    if (id !== undefined) {
        writer.stringField(4, id);
    }
    const envelope = { bytes: writer.finish(), chatId, sendAtSeconds, ...(id !== undefined ? { id } : {}) };
    return envelope;
};
/**
 * Decode a local envelope with its reveal key: decrypt the payload
 * and decode the content with the tree message parser. A malformed
 * envelope, a wrong key or an undecodable payload are structured
 * errors; nothing is returned half-decoded.
 */
export const decodeScheduledMessage = (envelopeBytes, revealKey) => {
    if (!(envelopeBytes instanceof Uint8Array) || envelopeBytes.length === 0) {
        fail('invalid-envelope', 'a scheduled envelope must be a non-empty Uint8Array');
    }
    let fields;
    try {
        fields = readProtoFields(envelopeBytes);
    }
    catch {
        return fail('invalid-envelope', 'scheduled envelope bytes did not parse as protobuf fields');
    }
    const chatId = fString(fields, 1);
    const sendAtSeconds = fNum(fields, 2);
    const payload = fBytes(fields, 3);
    if (chatId === undefined || chatId.length === 0 || sendAtSeconds === undefined || payload === undefined) {
        fail('invalid-envelope', 'a scheduled envelope needs a chat id, a send time and an encrypted payload');
    }
    const protoBytes = decryptWithRevealKey(payload, revealKey);
    let content;
    try {
        content = parseMessageProto(protoBytes).content;
    }
    catch (err) {
        return fail('invalid-envelope', 'the decrypted scheduled payload did not decode as a message', {
            cause: err instanceof KernelError ? err.code : 'unknown'
        });
    }
    const id = fString(fields, 4);
    return {
        chatId: chatId,
        sendAtSeconds: sendAtSeconds,
        ...(id !== undefined && id.length > 0 ? { id } : {}),
        content
    };
};
/**
 * Build a conditional-reveal message: the content leaves inside the
 * encrypted envelope, and only the holder of the returned reveal key
 * can open it later with decodeScheduledMessage. When the caller
 * supplies no key, a fresh random one is minted and returned.
 */
export const buildConditionalRevealMessage = (input, revealKey) => {
    const key = revealKey !== undefined ? requireRevealKey(revealKey) : generateRevealKey();
    const envelope = encodeScheduledMessage(input, key);
    return { envelope, revealKey: new Uint8Array(key) };
};
/**
 * Build the local meta node for one scheduled entry:
 * <scheduled id to send_at>. This is this module's own node layout —
 * the wire shape of a scheduled stanza is not recorded (see the
 * header), so no server stanza is claimed here.
 */
export const buildScheduledMsgMetaNode = (meta) => {
    const record = reqRecord(meta, 'scheduled meta');
    const id = reqString(record['id'], 'scheduled meta id');
    const chatId = reqString(record['chatId'], 'scheduled meta chatId');
    const sendAtSeconds = reqSafeInt(record['sendAtSeconds'], 'scheduled meta sendAtSeconds');
    return { tag: 'scheduled', attrs: { id, to: chatId, send_at: String(sendAtSeconds) }, content: [] };
};
/**
 * Build the validated local unschedule descriptor. PARTIAL: no
 * protocol-message type for unscheduling is recorded in this tree
 * (the recorded protocol types are revoke / ephemeral-setting /
 * phone-share / edit / limit-sharing), so no wire type number is
 * invented — the descriptor is what a future recorded wire adapter,
 * and the local registry's cancel(), consume.
 */
export const buildUnscheduleProtocolMessage = (input) => {
    const record = reqRecord(input, 'unschedule input');
    return {
        kind: 'unschedule',
        chatId: reqString(record['chatId'], 'unschedule chatId'),
        scheduledId: reqString(record['scheduledId'], 'unschedule scheduledId')
    };
};
// ---- NACK 419 ---------------------------------------------------------------------------------
/**
 * Translate a NACK / error stanza of the scheduled surface into a
 * structured error: the recorded code 419 becomes
 * 'scheduled/nack-419', any other stanza error code becomes
 * 'scheduled/nack', and a stanza carrying no error at all is rejected
 * as 'scheduled/invalid-nack' instead of being dressed up as a NACK.
 */
export const scheduledErrorFromNack = (node) => {
    if (!isRecord(node) || typeof node.tag !== 'string') {
        return new KernelError('scheduled/invalid-nack', 'a scheduled NACK must be a stanza node');
    }
    const info = stanzaErrorOf(node);
    if (info === undefined) {
        return new KernelError('scheduled/invalid-nack', 'the stanza carries no error, so it is not a NACK');
    }
    if (info.code === String(SCHEDULED_NACK_CODE)) {
        return new KernelError('scheduled/nack-419', `the server NACKed the scheduled message with the recorded code ${SCHEDULED_NACK_CODE}`, {
            stanzaCode: info.code,
            ...(info.text !== undefined ? { stanzaText: info.text } : {})
        });
    }
    return new KernelError('scheduled/nack', `the server NACKed the scheduled message${info.text ? `: ${info.text}` : ''}`, {
        ...(info.code !== undefined ? { stanzaCode: info.code } : {}),
        ...(info.text !== undefined ? { stanzaText: info.text } : {})
    });
};
/** True when an error is the structured form of the recorded 419 NACK. */
export const isScheduledNack419 = (err) => err instanceof KernelError && err.code === 'scheduled/nack-419';
/**
 * Per-instance registry of scheduled entries. It enforces the
 * recorded per-chat cap of 30: the 31st entry for one chat is a
 * structured 'scheduled/chat-cap-exceeded', never a silent eviction —
 * dropping someone's scheduled message quietly is worse than
 * refusing it. State lives on the instance; dispose() empties it.
 */
export class ScheduledMessageRegistry {
    chats = new Map();
    sequence = 0;
    /** Validate, encode and register one scheduled message under the reveal key. */
    add(input, revealKey) {
        const record = reqRecord(input, 'schedule input');
        const chatId = reqString(record['chatId'], 'scheduled chatId');
        let chat = this.chats.get(chatId);
        if (chat === undefined) {
            if (this.chats.size >= MAX_REGISTRY_CHATS) {
                fail('registry-full', `the scheduled registry already tracks ${MAX_REGISTRY_CHATS} chats`);
            }
            chat = new Map();
            this.chats.set(chatId, chat);
        }
        if (chat.size >= SCHEDULED_PER_CHAT_CAP) {
            fail('chat-cap-exceeded', `chat ${chatId} already holds the recorded cap of ${SCHEDULED_PER_CHAT_CAP} scheduled messages`, {
                chatId,
                cap: SCHEDULED_PER_CHAT_CAP,
                count: chat.size
            });
        }
        const envelope = encodeScheduledMessage(input, revealKey);
        const id = envelope.id ?? `sched-${++this.sequence}`;
        if (chat.has(id)) {
            fail('duplicate-id', `a scheduled entry with id "${id}" already exists for chat ${chatId}`, { chatId, id });
        }
        const entry = { id, chatId, sendAtSeconds: envelope.sendAtSeconds, envelope };
        chat.set(id, entry);
        return entry;
    }
    /** Cancel one entry from an unschedule descriptor; true when an entry was actually removed. */
    cancel(descriptor) {
        const record = reqRecord(descriptor, 'unschedule descriptor');
        if (record['kind'] !== 'unschedule') {
            fail('invalid-input', 'cancel requires an unschedule descriptor from buildUnscheduleProtocolMessage');
        }
        const chatId = reqString(record['chatId'], 'unschedule chatId');
        const scheduledId = reqString(record['scheduledId'], 'unschedule scheduledId');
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
                    due.push(entry);
                }
            }
        }
        return due.sort((a, b) => a.sendAtSeconds - b.sendAtSeconds || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }
    count(chatId) {
        return this.chats.get(chatId)?.size ?? 0;
    }
    list(chatId) {
        return [...(this.chats.get(chatId)?.values() ?? [])];
    }
    dispose() {
        this.chats.clear();
    }
}
//# sourceMappingURL=scheduled.js.map