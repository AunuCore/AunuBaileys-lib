"use strict";
// History-sync receive pipeline: takes a history-sync notification
// (protocol message type 5, parsed by message-proto), downloads or
// inlines its HistorySync document, and surfaces the processed
// result on the service bus as 'messaging-history.set', with
// 'messaging-history.status' tracking per-sync-type completion.
//
// Processing semantics follow the recorded history-sync behaviour:
//   - Only our own (fromMe) notifications are processed — the phone
//     pushes history to its linked devices, never the other way.
//   - Only the processable sync types are handled
//     (PROCESSABLE_HISTORY_TYPES); the caller's predicate
//     (shouldSyncHistoryMessage, default: every type except FULL)
//     may refuse a notification on top of that.
//   - A notification either carries its first chunk inline
//     (initialHistBootstrapInlinePayload: zlib-deflated HistorySync
//     bytes) or names a media blob that is downloaded with the
//     'md-msg-hist' media type and decrypted by the media service;
//     the plaintext is zlib-inflated and decoded either way.
//   - Conversations become chats (each holding its LAST message
//     only), contacts and a flat message list; pushname syncs become
//     contacts; LID ↔ phone-number mappings are collected from the
//     document's mapping records, from conversation address fields,
//     and — as a fallback — from message participants whose key and
//     participant fields carry the two address forms.
//   - Status tracking: the first INITIAL_BOOTSTRAP chunk completes
//     explicitly, once; a RECENT chunk at progress 100 completes
//     explicitly, once per sync episode, and clears the pause
//     timer; any other RECENT chunk (re)arms the pause timer,
//     whose expiry reports the sync as paused (non-explicit),
//     once per episode — a short-of-100 chunk after a completed
//     episode opens the next one.
//
// isLatest boundary: the credentials this tree carries have no
// processed-history record, so "latest" cannot be derived from
// account state. It is therefore defined per service instance: the
// first chunk an instance processes is its latest (isLatest true),
// every later chunk is not. A host that restarts the service mid-sync
// will see isLatest true again for its new first chunk — that is the
// recorded limit of this definition, not an oversight.
//
// All state lives on the instance (no module singletons: the dual
// ESM/CJS build may load two copies of this module in one process).
// The pause timer is owned by the service and cleared by dispose().
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_HISTORY_SYNC_INFLATED_BYTES = exports.HistorySyncService = exports.processHistoryDocument = exports.HISTORY_SYNC_DOWNLOAD_TIMEOUT_MS = exports.HISTORY_SYNC_PAUSED_TIMEOUT_MS = exports.PROCESSABLE_HISTORY_TYPES = void 0;
const node_crypto_1 = require("node:crypto");
const node_zlib_1 = require("node:zlib");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const history_proto_js_1 = require("./history-proto.js");
const media_js_1 = require("./media.js");
/** Sync types the pipeline processes (recorded list, in recorded order). */
// Frozen (HB-988 add. 6): the gate in handleNotification reads this
// list live; mutating the export must not admit or refuse sync types.
exports.PROCESSABLE_HISTORY_TYPES = Object.freeze([0, 4, 3, 2, 6, 5, 1]);
/** Default pause horizon for a RECENT sync: a chunk arriving later than this after the previous one reads as paused. */
exports.HISTORY_SYNC_PAUSED_TIMEOUT_MS = 120_000;
/** Default bound on one history media download (HB-1043 addendum 25): the media service's own timeout class. */
exports.HISTORY_SYNC_DOWNLOAD_TIMEOUT_MS = 120_000;
const SYNC_TYPE_INITIAL_BOOTSTRAP = 0;
const SYNC_TYPE_RECENT = 3;
const SYNC_TYPE_FULL = 2;
const SYNC_TYPE_PUSH_NAME = 4;
/** Sync types whose conversations become chats/contacts/messages. */
const CONVERSATION_SYNC_TYPES = new Set([0, 3, 2, 6]);
/** Largest pause timeout accepted: the 32-bit platform timer range. */
const MAX_TIMER_MS = 2_147_483_647;
/** HB-1059 addendum 8: running + queued history notifications per instance (mirrors the signal chain depth cap). */
const MAX_NOTIFICATION_DEPTH = 64;
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`service/${code}`, message, context);
};
// HB-1004 addendum 241: Array.isArray throws on a revoked
// proxy — the record probe itself escaped raw here while
// its message-proto twin has been guarded since addendum
// 175. An unreadable value is not a record; the caller's
// structured verdict decides.
const isRecord = (value) => {
    try {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 240: `instanceof` runs getPrototypeOf
// on the caught value, which throws afresh on a revoked
// proxy a host getter threw — inside hostRead's catch the
// raw TypeError replaced the structured refusal hostRead
// exists to produce.
const isKernelErrorValue = (error) => {
    try {
        return error instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 242: typeof answers 'function' for a
// revoked callable proxy — the constructor verdicts below
// accepted seams (bus emit, downloader, predicate) that
// could never be called: the download route then exploded
// raw at its call site, and the predicate/handler facets
// died silently from construction. The liveness probe
// runs beside the typeof verdict.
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
// HB-1004 addendum 241: the bytes probes below ran bare
// `instanceof`, which throws on a revoked value before
// the intrinsic-length gate could refuse it.
const isBytesValue = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 143: read one host/document-supplied field,
// converting a throwing getter into the structured refusal.
const hostRead = (read, code) => {
    try {
        return read();
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        return fail(code, 'history sync input could not be read (an accessor threw)');
    }
};
/**
 * fix2424 (HB-1086 addendum 2): whether lawful history
 * material carries the definitive failure fields —
 * acknowledged false, or a non-empty error/errors — beside
 * the material itself. Such material is a read its port
 * marked failed, so the document site below gives it the
 * invalid-history-sync verdict malformed material already
 * takes there instead of processing it into chats and
 * messages. The empty spellings (0, '', []) stay
 * non-definitive, and an unreadable field is no data, not
 * a failure verdict.
 */
const hasDefinitiveFailureFields = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    try {
        const record = value;
        if (record.acknowledged === false) {
            return true;
        }
        const error = record.error;
        const errors = record.errors;
        return ((error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(Array.isArray(error) && error.length === 0)) ||
            (errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '' && !(Array.isArray(errors) && errors.length === 0)));
    }
    catch {
        return false;
    }
};
/**
 * HB-1018 addendum 101: an address form binds only as a
 * capped digit segment in its own domain — the suffix
 * alone let a swapped-domain pair, a non-JID string, a
 * group address and a 200-digit ghost all surface as
 * LID↔PN mappings (and as chat address fields) the host
 * then trusted as identity facts. The cap counts
 * significant digits (leading zeros strip first),
 * mirroring the receive pipeline's segment discipline;
 * a device suffix rides along.
 */
const isCappedDigitSegment = (segment) => /^\d+$/.test(segment) && /^(?:0|[1-9][0-9]{0,31})$/.test(segment.replace(/^0+(?=\d)/, ''));
// fix2063 (HB-1018 addendum 127): the binding verdict is
// canonical — leading zeros in the user part named the same
// account under a second string, so conflicting mappings for
// one LID both surfaced, and a device suffix past the keyable
// 0..255 range surfaced as an identity fact no frame can
// address. The canonical form strips the zeros and the
// device suffix (a mapping binds accounts, not devices).
const canonicalBoundUserJid = (jid, domain) => {
    const match = new RegExp(`^(\\d+)(?::(\\d+))?@${domain}$`).exec(jid);
    if (match === null || !isCappedDigitSegment(match[1])) {
        return undefined;
    }
    if (match[2] !== undefined) {
        const device = match[2].replace(/^0+(?=\d)/, '');
        if (device.length > 3 || Number(device) > 255) {
            return undefined;
        }
    }
    const user = match[1].replace(/^0+(?=\d)/, '');
    return `${user}@${domain.replace(/\\\./g, '.')}`;
};
const isBoundUserJid = (jid, domain) => canonicalBoundUserJid(jid, domain) !== undefined;
const isLidJid = (jid) => isBoundUserJid(jid, 'lid');
const isPnJid = (jid) => isBoundUserJid(jid, 's\\.whatsapp\\.net');
const sanitizeCount = (value, max) => {
    if (value === undefined || !Number.isFinite(value) || value < 0) {
        return undefined;
    }
    return Math.min(Math.trunc(value), max);
};
/**
 * HB-974 addendum 31: a progress is a percentage with the
 * recorded domain 0–100 — a value past it is outside the
 * domain and reads as absent, exactly as the document
 * decoder's fCount already treats it. Clamping 150 to 100
 * fabricated an explicit RECENT completion out of a value
 * that never stated one.
 */
const sanitizeProgress = (value) => {
    if (value === undefined || !Number.isFinite(value) || value < 0) {
        return undefined;
    }
    const progress = Math.trunc(value);
    return progress <= 100 ? progress : undefined;
};
const toHistoryMessage = (entry) => {
    const message = {
        key: {
            remoteJid: entry.key.remoteJid,
            ...(entry.key.fromMe !== undefined ? { fromMe: entry.key.fromMe } : {}),
            id: entry.key.id,
            ...(entry.key.participant !== undefined ? { participant: entry.key.participant } : {})
        }
    };
    if (entry.message !== undefined) {
        message.message = entry.message;
    }
    if (entry.messageTimestamp !== undefined) {
        message.messageTimestamp = entry.messageTimestamp;
    }
    if (entry.status !== undefined) {
        message.status = entry.status;
    }
    if (entry.participant !== undefined) {
        message.participant = entry.participant;
    }
    // HB-1018 addendum 74: a lone-surrogate push name states
    // nothing — omitted like an absent one.
    if (entry.pushName !== undefined && !(0, safe_render_js_1.hasLoneSurrogate)(entry.pushName)) {
        message.pushName = entry.pushName;
    }
    if (entry.messageSecret !== undefined) {
        message.messageSecret = entry.messageSecret;
    }
    return message;
};
const toHistoryChat = (conversation) => {
    const chat = { id: conversation.id };
    if (conversation.conversationTimestamp !== undefined) {
        chat.conversationTimestamp = conversation.conversationTimestamp;
    }
    if (conversation.lastMsgTimestamp !== undefined) {
        chat.lastMsgTimestamp = conversation.lastMsgTimestamp;
    }
    if (conversation.unreadCount !== undefined) {
        chat.unreadCount = conversation.unreadCount;
    }
    // HB-1018 addendum 74: a lone-surrogate name states
    // nothing — it is omitted like an absent one, never
    // surfaced as the chat/contact name.
    if (conversation.name !== undefined && !(0, safe_render_js_1.hasLoneSurrogate)(conversation.name)) {
        chat.name = conversation.name;
    }
    if (conversation.displayName !== undefined && !(0, safe_render_js_1.hasLoneSurrogate)(conversation.displayName)) {
        chat.displayName = conversation.displayName;
    }
    if (conversation.archived !== undefined) {
        chat.archived = conversation.archived;
    }
    if (conversation.readOnly !== undefined) {
        chat.readOnly = conversation.readOnly;
    }
    if (conversation.pinned !== undefined) {
        chat.pinned = conversation.pinned;
    }
    if (conversation.muteEndTime !== undefined) {
        chat.muteEndTime = conversation.muteEndTime;
    }
    if (conversation.ephemeralExpiration !== undefined) {
        chat.ephemeralExpiration = conversation.ephemeralExpiration;
    }
    // HB-1018 addendum 101: chat address fields surface
    // only inside their own domain binding — a group
    // address in pnJid or a non-JID accountLid used to
    // ride verbatim into the host's chat record.
    if (conversation.pnJid !== undefined && isPnJid(conversation.pnJid)) {
        chat.pnJid = conversation.pnJid;
    }
    if (conversation.lidJid !== undefined && isLidJid(conversation.lidJid)) {
        chat.lidJid = conversation.lidJid;
    }
    if (conversation.username !== undefined && !(0, safe_render_js_1.hasLoneSurrogate)(conversation.username)) {
        chat.username = conversation.username;
    }
    if (conversation.accountLid !== undefined && isLidJid(conversation.accountLid)) {
        chat.accountLid = conversation.accountLid;
    }
    // Only the LAST message of the conversation rides on the chat
    // record; the full list is in the flat messages array.
    const entries = conversation.messages;
    const last = entries.length > 0 ? entries[entries.length - 1] : undefined;
    if (last?.message !== undefined) {
        chat.messages = [toHistoryMessage(last.message)];
    }
    return chat;
};
/**
 * Pure processing of one decoded HistorySync document into the
 * chats/contacts/messages/mappings surface. Exported so the mapping
 * and conversation semantics are testable without the download path.
 */
const processHistoryDocument = (document) => {
    // fix2424: a document carrying the definitive failure
    // fields is a document read marked failed, not a
    // history chunk to process.
    if (hasDefinitiveFailureFields(document)) {
        fail('invalid-history-sync', 'a history document carrying definitive failure fields cannot be processed');
    }
    const conversationsRaw = isRecord(document) ? hostRead(() => document.conversations, 'invalid-history-sync') : undefined;
    // fix2424: the conversations list itself is judged on
    // the raw array — the snapshot spreads below would
    // drop its failure fields.
    if (hasDefinitiveFailureFields(conversationsRaw)) {
        fail('invalid-history-sync', 'a conversations list carrying definitive failure fields cannot be processed');
    }
    // HB-1004 addendum 269: the array probe is guarded too
    // — a revoked conversations value threw raw here,
    // before the structured refusal below could answer.
    let conversationsIsArray = false;
    try {
        conversationsIsArray = Array.isArray(conversationsRaw);
    }
    catch {
        conversationsIsArray = false;
    }
    if (!isRecord(document) || !conversationsIsArray) {
        fail('invalid-history-sync', 'processHistoryDocument requires a decoded history document');
    }
    const syncType = sanitizeCount(hostRead(() => document.syncType, 'invalid-history-sync'), 9);
    // HB-1004 addendum 269: snapshot one document list
    // inside the guard — the loops below used to iterate
    // the hostRead result outside it, so a throwing
    // iterator or element getter escaped raw from
    // processHistoryDocument instead of taking the
    // structured refusal. A non-iterable list is refused
    // the same way.
    const snapshotList = (read) => hostRead(() => {
        const value = read();
        if (value === undefined || value === null) {
            return [];
        }
        return [...value];
    }, 'invalid-history-sync');
    // HB-795 add. 22: a past-participant record repeated in
    // the document surfaced per copy. Records dedupe by
    // their bytes, first copy wins (the mappings below
    // already dedupe; the other collections now match).
    // HB-982 addendum 113: the dedupe key used to be the
    // record's bytes joined into a string — a 2 MiB record
    // materialised a 4M-char key per chunk — and non-bytes
    // entries passed verbatim into the Uint8Array[] payload.
    // Entries are now shape-validated at this boundary
    // (unreadable or non-bytes entries drop), copied
    // intrinsically so the payload never aliases the
    // document's arrays, and deduped by bytewise comparison
    // inside a same-length bucket: no per-byte string is
    // ever built. HB-982 addendum 154: the bucket's
    // quadratic bytewise scan is now a hash key (below).
    const pastParticipantsRaw = snapshotList(() => document.pastParticipants);
    // HB-982 addendum 154: the same-length bucket compared
    // every record bytewise against every earlier record of
    // its length — n distinct same-length records cost
    // O(n²·L) byte comparisons, and a document of large
    // near-identical records stalled the receive path for
    // seconds. Dedupe now keys on (length, SHA-256): one
    // hash pass per record, O(total bytes). The stored
    // first copy is still compared bytewise on a hash hit,
    // so the verdict stays exact even under a hash
    // collision.
    const pastParticipantsByHash = new Map();
    const pastParticipants = [];
    for (const entry of pastParticipantsRaw) {
        if (!isBytesValue(entry) || (0, safe_render_js_1.intrinsicByteLength)(entry) < 0) {
            continue;
        }
        const copy = (0, safe_render_js_1.copyIntrinsicBytes)(entry);
        const copyLength = (0, safe_render_js_1.intrinsicByteLength)(copy);
        if (copyLength !== (0, safe_render_js_1.intrinsicByteLength)(entry)) {
            continue;
        }
        const key = `${copyLength}:${(0, node_crypto_1.createHash)('sha256').update(copy).digest('hex')}`;
        const seen = pastParticipantsByHash.get(key);
        if (seen !== undefined && seen.every((byte, index) => byte === copy[index])) {
            continue;
        }
        if (seen === undefined) {
            pastParticipantsByHash.set(key, copy);
        }
        pastParticipants.push(copy);
    }
    const result = {
        chats: [],
        contacts: [],
        messages: [],
        lidPnMappings: [],
        pastParticipants
    };
    if (syncType !== undefined) {
        result.syncType = syncType;
    }
    const progress = sanitizeProgress(hostRead(() => document.progress, 'invalid-history-sync'));
    if (progress !== undefined) {
        result.progress = progress;
    }
    const mappingKeys = new Set();
    // HB-1018 addendum 101: mappings are one-to-one
    // identity facts — a LID already bound to one PN (or
    // a PN to one LID) refuses a conflicting second
    // binding instead of emitting both for the host to
    // pick between. First binding wins.
    const pnByLid = new Map();
    const lidByPn = new Map();
    const addMapping = (lidInput, pnInput) => {
        // fix2063 (HB-1018 addendum 127): conflict and dedupe
        // judge the canonical spelling, and the emitted
        // mapping carries it — a leading-zero respelling of
        // one account used to bind a second, conflicting PN.
        const lid = canonicalBoundUserJid(lidInput, 'lid');
        const pn = canonicalBoundUserJid(pnInput, 's\\.whatsapp\\.net');
        if (lid === undefined || pn === undefined) {
            return;
        }
        const key = `${lid}\n${pn}`;
        if (mappingKeys.has(key)) {
            return;
        }
        if ((pnByLid.has(lid) && pnByLid.get(lid) !== pn) || (lidByPn.has(pn) && lidByPn.get(pn) !== lid)) {
            return;
        }
        mappingKeys.add(key);
        pnByLid.set(lid, pn);
        lidByPn.set(pn, lid);
        result.lidPnMappings.push({ lid, pn });
    };
    for (const mapping of snapshotList(() => document.phoneNumberToLidMappings)) {
        const lidJid = isRecord(mapping) ? hostRead(() => mapping.lidJid, 'invalid-history-sync') : undefined;
        const pnJid = isRecord(mapping) ? hostRead(() => mapping.pnJid, 'invalid-history-sync') : undefined;
        if (typeof lidJid === 'string' && typeof pnJid === 'string') {
            addMapping(lidJid, pnJid);
        }
    }
    // HB-795 add. 22: messages dedupe by their invariant-C
    // namespace (chat + participant + direction + id) —
    // one dedupe set shared by conversation messages and
    // status messages (HB-1060), so a message carried by
    // both surfaces exactly once.
    const seenMessageKeys = new Set();
    const addWebMessage = (webMessage) => {
        const historyMessage = hostRead(() => toHistoryMessage(webMessage), 'invalid-history-sync');
        const messageKey = typeof historyMessage.key.id === 'string' && historyMessage.key.id.length > 0
            ? JSON.stringify([
                historyMessage.key.remoteJid,
                historyMessage.key.participant ?? historyMessage.participant ?? '',
                historyMessage.key.fromMe === true ? '1' : '0',
                historyMessage.key.id
            ])
            : undefined;
        if (messageKey === undefined || !seenMessageKeys.has(messageKey)) {
            if (messageKey !== undefined) {
                seenMessageKeys.add(messageKey);
            }
            result.messages.push(historyMessage);
        }
        // Fallback mapping source: a message whose key names one
        // address form of a user while its participant names the
        // other links the two forms for that user.
        const remoteJid = hostRead(() => webMessage.key?.remoteJid, 'invalid-history-sync');
        const participant = hostRead(() => webMessage.participant, 'invalid-history-sync') ?? hostRead(() => webMessage.key?.participant, 'invalid-history-sync');
        if (typeof remoteJid === 'string' && typeof participant === 'string') {
            if (isLidJid(remoteJid) && isPnJid(participant)) {
                addMapping(remoteJid, participant);
            }
            else if (isPnJid(remoteJid) && isLidJid(participant)) {
                addMapping(participant, remoteJid);
            }
        }
    };
    // HB-1060: statusV3Messages were decoded in full and
    // then dropped — no channel in the history payload
    // carried them, so historical status posts vanished
    // without a trace (the INITIAL_STATUS_V3 sync exists
    // to deliver exactly these). They surface through the
    // same messages list and dedupe as conversation
    // messages; their keys name the status chat, so hosts
    // route them like any other history message.
    const addStatusMessages = () => {
        for (const entry of snapshotList(() => document.statusV3Messages)) {
            if (!isRecord(entry)) {
                continue;
            }
            if (!isRecord(hostRead(() => entry['key'], 'invalid-history-sync'))) {
                continue;
            }
            addWebMessage(entry);
        }
    };
    if (syncType === SYNC_TYPE_PUSH_NAME) {
        // HB-795 add. 22: one contact listed twice surfaced
        // twice. Contacts dedupe by id, first copy wins.
        const seenContactIds = new Set();
        for (const entry of snapshotList(() => document.pushnames)) {
            const entryId = isRecord(entry) ? hostRead(() => entry.id, 'invalid-history-sync') : undefined;
            const entryPushname = isRecord(entry) ? hostRead(() => entry.pushname, 'invalid-history-sync') : undefined;
            if (typeof entryId === 'string' && entryId.length > 0 && !seenContactIds.has(entryId)) {
                seenContactIds.add(entryId);
                const contact = { id: entryId };
                if (typeof entryPushname === 'string' && entryPushname.length > 0 && !(0, safe_render_js_1.hasLoneSurrogate)(entryPushname)) {
                    contact.notify = entryPushname;
                }
                result.contacts.push(contact);
            }
        }
        addStatusMessages();
        return result;
    }
    if (syncType === undefined || !CONVERSATION_SYNC_TYPES.has(syncType)) {
        addStatusMessages();
        return result;
    }
    // HB-795 add. 22: a conversation listed twice produced
    // two chats, two contacts and two copies of every
    // message. Chats and contacts dedupe by conversation
    // id (first copy wins; a repeated conversation's
    // messages still pass through the message dedupe
    // above).
    const seenChatIds = new Set();
    for (const conversationEntry of snapshotList(() => conversationsRaw)) {
        // fix2424: a conversation carrying the definitive
        // failure fields refuses the document whole, like
        // the document and list judgements above, instead
        // of surfacing as a chat and its messages.
        if (hasDefinitiveFailureFields(conversationEntry)) {
            fail('invalid-history-sync', 'a conversation carrying definitive failure fields cannot be processed');
        }
        const conversationId = isRecord(conversationEntry) ? hostRead(() => conversationEntry.id, 'invalid-history-sync') : undefined;
        if (!isRecord(conversationEntry) || typeof conversationId !== 'string' || conversationId.length === 0) {
            continue;
        }
        const conversation = conversationEntry;
        if (!seenChatIds.has(conversationId)) {
            seenChatIds.add(conversationId);
            result.chats.push(hostRead(() => toHistoryChat(conversation), 'invalid-history-sync'));
            const contact = { id: conversationId };
            const contactName = hostRead(() => conversation.name, 'invalid-history-sync') ?? hostRead(() => conversation.displayName, 'invalid-history-sync');
            if (contactName !== undefined && contactName.length > 0 && !(0, safe_render_js_1.hasLoneSurrogate)(contactName)) {
                contact.name = contactName;
            }
            result.contacts.push(contact);
        }
        const convLidJid = hostRead(() => conversation.lidJid, 'invalid-history-sync');
        const convPnJid = hostRead(() => conversation.pnJid, 'invalid-history-sync');
        const convAccountLid = hostRead(() => conversation.accountLid, 'invalid-history-sync');
        if (typeof convLidJid === 'string' && typeof convPnJid === 'string') {
            addMapping(convLidJid, convPnJid);
        }
        if (typeof convAccountLid === 'string' && typeof convPnJid === 'string') {
            addMapping(convAccountLid, convPnJid);
        }
        for (const entry of snapshotList(() => conversation.messages)) {
            const entryMessage = isRecord(entry) ? hostRead(() => entry.message, 'invalid-history-sync') : undefined;
            if (!isRecord(entry) || !isRecord(entryMessage)) {
                continue;
            }
            if (!isRecord(hostRead(() => entryMessage['key'], 'invalid-history-sync'))) {
                continue;
            }
            addWebMessage(entryMessage);
        }
    }
    addStatusMessages();
    return result;
};
exports.processHistoryDocument = processHistoryDocument;
class HistorySyncService {
    name = 'history-sync-pipeline';
    /**
     * The bus emit snapshot bound once at construction
     * (HB-1004 addendum 268): the emit sites used to read a
     * fresh `emit` off the host bus per chunk, and a
     * throwing/rejecting emit escaped handleNotification
     * after the chunk was already consumed (the
     * processedAnyChunk latch stands before the emit), so
     * the retry read isLatest=false for a chunk the host
     * never saw. Every emit now goes through this snapshot
     * with throw/rejection isolation: a hostile bus loses
     * the event, never the chunk's verdict.
     */
    busEmit;
    downloader;
    shouldSyncHistoryMessage;
    pausedTimeoutMs;
    downloadTimeoutMs;
    /** HB-1043 addendum 25: in-flight download waits dispose() settles at once; each wait removes its own entry as it settles, so nothing accumulates on the instance (addendum 26). */
    disposedWaiters = new Set();
    /** True until the first chunk this instance processes (see the isLatest boundary note in the file header). */
    processedAnyChunk = false;
    bootstrapCompleted = false;
    recentCompleted = false;
    recentPausedReported = false;
    recentTimer;
    disposed = false;
    /**
     * HB-1086: notifications are processed one at a time,
     * in arrival order. handleNotification used to run
     * concurrently with itself: two calls for one
     * notification both passed the gates, downloaded the
     * same blob, and emitted 'messaging-history.set'
     * twice; two different chunks could emit out of order
     * (a progress-100 chunk finishing first locked the
     * episode complete, then the older chunk opened a new
     * one and reported a false paused). The chain
     * serializes processing; the in-flight map coalesces
     * a duplicate of a notification still being processed
     * onto the same verdict, with no second download or
     * emit. Entries leave the map as their processing
     * settles, so nothing accumulates.
     */
    notificationChain = Promise.resolve();
    notificationsInFlight = new Map();
    // HB-1059 addendum 8: running + queued notifications,
    // for the chain depth cap. The chain and the in-flight
    // map retained every queued input without bound
    // behind one slow download (invariant A); past the
    // cap the refusal is the structured queue-full
    // verdict and the notification never queues.
    notificationDepth = 0;
    constructor(options) {
        // HB-1004 addendum 143: snapshot every option (and the
        // downloader method) exactly once under a guard — a
        // throwing bus/downloader getter escaped raw, and a
        // downloadMedia getter that flipped after validation
        // threw raw at download time.
        const bus = isRecord(options) ? hostRead(() => options.bus, 'invalid-request') : undefined;
        const busEmit = isRecord(bus) ? hostRead(() => bus.emit, 'invalid-request') : undefined;
        // HB-1004 addendum 242: the verdicts probe liveness
        // too — a revoked callable emit/downloadMedia/
        // predicate passed typeof and then exploded raw at
        // its call site (or, for the predicate, refused
        // every chunk silently forever).
        if (!isRecord(options) || !isRecord(bus) || !isLiveFunction(busEmit)) {
            fail('invalid-request', 'HistorySyncService requires options with a service bus');
        }
        const downloader = hostRead(() => options.downloader, 'invalid-request');
        const downloadMedia = isRecord(downloader) ? hostRead(() => downloader.downloadMedia, 'invalid-request') : undefined;
        if (downloader !== undefined && (!isRecord(downloader) || !isLiveFunction(downloadMedia))) {
            fail('invalid-request', 'HistorySyncService downloader must implement downloadMedia() when supplied');
        }
        const shouldSync = hostRead(() => options.shouldSyncHistoryMessage, 'invalid-request');
        if (shouldSync !== undefined && !isLiveFunction(shouldSync)) {
            fail('invalid-request', 'HistorySyncService shouldSyncHistoryMessage must be a function when supplied');
        }
        // HB-729 addendum 46: an unknown option key is a
        // typo that silently dropped the bound it named —
        // refuse keys outside the written set, like every
        // other options surface in this tree.
        let optionKeys = [];
        try {
            optionKeys = Object.keys(options);
        }
        catch {
            fail('invalid-request', 'HistorySyncService options could not be read');
        }
        for (const optionKey of optionKeys) {
            if (optionKey !== 'bus' &&
                optionKey !== 'downloader' &&
                optionKey !== 'shouldSyncHistoryMessage' &&
                optionKey !== 'pausedTimeoutMs' &&
                optionKey !== 'downloadTimeoutMs') {
                fail('invalid-request', `HistorySyncService options carry an unknown key "${optionKey.slice(0, 64)}"`, { key: optionKey.slice(0, 64) });
            }
        }
        const pausedTimeoutMs = hostRead(() => options.pausedTimeoutMs, 'invalid-request');
        const downloadTimeoutMs = hostRead(() => options.downloadTimeoutMs, 'invalid-request');
        // HB-729 addendum 46: an invalid timeout used to
        // fall back to the default horizon silently — the
        // bound the host believed installed never applied.
        // Refuse it structurally instead.
        for (const [name, value] of [
            ['pausedTimeoutMs', pausedTimeoutMs],
            ['downloadTimeoutMs', downloadTimeoutMs]
        ]) {
            if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
                fail('invalid-request', `HistorySyncService ${name} must be a positive finite number of milliseconds when supplied`);
            }
        }
        // fix2062 (HB-775 addendum 36): a live emit whose bind
        // throws escaped raw with no code — the bind takes the
        // same structured invalid-request verdict as the
        // liveness gate above it.
        let boundBusEmit;
        try {
            boundBusEmit = busEmit.bind(bus);
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'HistorySyncService requires options with a service bus');
        }
        this.busEmit = boundBusEmit;
        this.downloader =
            downloader === undefined
                ? undefined
                : { downloadMedia: (request) => downloadMedia.call(downloader, request) };
        this.shouldSyncHistoryMessage =
            shouldSync ??
                ((input) => input.notification.syncType !== SYNC_TYPE_FULL);
        this.pausedTimeoutMs =
            pausedTimeoutMs !== undefined && Number.isFinite(pausedTimeoutMs) && pausedTimeoutMs > 0
                ? Math.min(Math.round(pausedTimeoutMs), MAX_TIMER_MS)
                : exports.HISTORY_SYNC_PAUSED_TIMEOUT_MS;
        this.downloadTimeoutMs =
            downloadTimeoutMs !== undefined && Number.isFinite(downloadTimeoutMs) && downloadTimeoutMs > 0
                ? Math.min(Math.round(downloadTimeoutMs), MAX_TIMER_MS)
                : exports.HISTORY_SYNC_DOWNLOAD_TIMEOUT_MS;
    }
    /** Emit one history event through the bound snapshot, isolated (HB-1004 addendum 268). */
    emitHistory(event, payload) {
        try {
            void (0, thenable_js_1.adoptThenable)(this.busEmit(event, payload)).then(undefined, () => { });
        }
        catch {
            // A throwing host bus loses this event only; the
            // chunk behind it was processed and counts as
            // handled either way.
        }
    }
    start() {
        // HB-918 addendum 1: a host that restarts this same
        // instance (disposeAll -> startAll) must process
        // again — the disposed latch belongs to the current
        // run, not the instance lifetime. The status
        // latches (processedAnyChunk, bootstrap/recent
        // completion) deliberately survive: they describe
        // this instance's sync progress, and resetting them
        // would re-report the next chunk as the latest.
        this.disposed = false;
    }
    /** Clear the owned pause timer and latch the service shut: a disposed service processes and emits nothing. In-flight downloads settle at once (HB-1043 addendum 25) instead of parking their handleNotification callers past the dispose. */
    dispose() {
        this.disposed = true;
        this.clearRecentTimer();
        const waiters = [...this.disposedWaiters];
        this.disposedWaiters.clear();
        for (const waiter of waiters) {
            waiter();
        }
    }
    /**
     * Route one parsed history-sync notification. Returns true when
     * the notification was processed and emitted, false when a gate
     * refused it. Download/decode failures propagate as structured
     * errors — the caller (the messages service) isolates them from
     * its receive pipeline.
     *
     * HB-1086: processing is serialized per instance and a
     * duplicate of an in-flight notification coalesces onto
     * the same verdict (see the chain fields) — the inner
     * pipeline below therefore never runs concurrently with
     * itself.
     */
    async handleNotification(input) {
        const key = this.notificationCoalesceKey(input);
        if (key !== undefined) {
            const inFlight = this.notificationsInFlight.get(key);
            if (inFlight !== undefined) {
                return inFlight;
            }
        }
        // HB-1059 addendum 8: a coalesced duplicate rides
        // the run already queued and charges no depth; a
        // new run past the cap is refused before it queues.
        if (this.notificationDepth >= MAX_NOTIFICATION_DEPTH) {
            fail('history-sync-queue-full', 'the history notification queue is full', { depth: this.notificationDepth });
        }
        this.notificationDepth += 1;
        const run = this.notificationChain.then(() => this.handleNotificationInner(input));
        // The chain itself never rejects: one notification's
        // failure is its own caller's verdict, and the next
        // notification still processes.
        this.notificationChain = run.then(() => {
            this.notificationDepth -= 1;
        }, () => {
            this.notificationDepth -= 1;
        });
        if (key !== undefined) {
            this.notificationsInFlight.set(key, run);
            void run.then(() => {
                if (this.notificationsInFlight.get(key) === run) {
                    this.notificationsInFlight.delete(key);
                }
            }, () => {
                if (this.notificationsInFlight.get(key) === run) {
                    this.notificationsInFlight.delete(key);
                }
            });
        }
        return run;
    }
    /**
     * HB-1086: the identity a duplicate notification shares
     * with the original — sync type plus every
     * chunk-identifying field the notification carries. A
     * notification with no chunk-identifying field (or one
     * whose fields cannot be read) does not coalesce; it
     * still serializes. Reads are guarded: a throwing
     * accessor yields no key here and takes the inner
     * pipeline's structured verdict there.
     *
     * HB-1086 addendum 1: the key is a JSON tuple, not a
     * separator-joined string — a session id carrying
     * "|path:/p" collided with the session+path pair and
     * the second chunk inherited the first's verdict
     * unprocessed. The tuple also carries fromMe and
     * progress (a non-fromMe copy coalesced onto the
     * genuine run, a progress-100 copy onto progress-50),
     * and chunkOrder keys unclamped (the 1e6 clamp folded
     * distinct orders together).
     */
    notificationCoalesceKey(input) {
        try {
            if (!isRecord(input)) {
                return undefined;
            }
            const notification = input.notification;
            if (!isRecord(notification)) {
                return undefined;
            }
            const syncType = sanitizeCount(notification.syncType, 9);
            if (syncType === undefined) {
                return undefined;
            }
            const boundedText = (value) => {
                if (typeof value !== 'string' || value.length === 0) {
                    return undefined;
                }
                return value.length <= 256 ? value : `sha256:${(0, node_crypto_1.createHash)('sha256').update(value).digest('hex')}`;
            };
            const rawChunkOrder = notification.chunkOrder;
            const chunkOrder = typeof rawChunkOrder === 'number' && Number.isFinite(rawChunkOrder) && rawChunkOrder >= 0
                ? Math.trunc(rawChunkOrder)
                : undefined;
            const sessionId = boundedText(notification.peerDataRequestSessionId);
            const directPath = boundedText(notification.directPath);
            const inline = notification.initialHistBootstrapInlinePayload;
            const inlineHash = isBytesValue(inline) && (0, safe_render_js_1.intrinsicByteLength)(inline) > 0
                ? (0, node_crypto_1.createHash)('sha256').update((0, safe_render_js_1.copyIntrinsicBytes)(inline)).digest('hex')
                : undefined;
            const identified = chunkOrder !== undefined || sessionId !== undefined || directPath !== undefined || inlineHash !== undefined;
            if (!identified) {
                return undefined;
            }
            return JSON.stringify([
                input.fromMe === true,
                syncType,
                chunkOrder ?? null,
                sessionId ?? null,
                directPath ?? null,
                inlineHash ?? null,
                sanitizeProgress(notification.progress) ?? null
            ]);
        }
        catch {
            return undefined;
        }
    }
    async handleNotificationInner(input) {
        if (this.disposed) {
            return false;
        }
        const notificationRaw = isRecord(input) ? hostRead(() => input.notification, 'invalid-request') : undefined;
        if (!isRecord(input) || !isRecord(notificationRaw)) {
            fail('invalid-request', 'handleNotification requires a route input carrying a notification object');
        }
        const notification = notificationRaw;
        // Gate 1: history is pushed by the phone to its own linked
        // devices — a notification that is not fromMe is not ours to
        // process.
        if (hostRead(() => input.fromMe, 'invalid-request') !== true) {
            return false;
        }
        // Gate 2: the sync type must be one the pipeline processes.
        const syncType = sanitizeCount(hostRead(() => notification.syncType, 'invalid-request'), 9);
        if (syncType === undefined || !exports.PROCESSABLE_HISTORY_TYPES.includes(syncType)) {
            return false;
        }
        // Gate 3: the host predicate (default: everything but FULL).
        let accepted;
        try {
            accepted = this.shouldSyncHistoryMessage(input);
        }
        catch {
            // A throwing predicate refuses the notification; it must
            // not break the receive pipeline that routed it here.
            return false;
        }
        if (!accepted) {
            return false;
        }
        const chunkBytes = await this.fetchChunkBytes(notification);
        if (chunkBytes === undefined) {
            // HB-1043 addendum 25: dispose settled the
            // in-flight download — the notification is
            // refused like the post-download disposed
            // check below refuses it.
            return false;
        }
        // HB-987: dispose() during the download must stop the
        // pipeline here — the disposed check at the head of this
        // method ran before the await, so a chunk whose download
        // was in flight at shutdown was still decoded, emitted,
        // and status-tracked (re-arming the pause timer) after
        // dispose, against the dispose contract.
        if (this.disposed) {
            return false;
        }
        const document = (0, history_proto_js_1.decodeHistorySync)(chunkBytes);
        const processed = (0, exports.processHistoryDocument)(document);
        // HB-1054: the gates above judged the NOTIFICATION's
        // sync type; a document stating a different defined
        // type must not inherit that verdict — a RECENT
        // notification carrying a FULL document used to
        // process and emit FULL conversations past the
        // predicate's refusal, and the reverse emitted
        // RECENT content the FULL gate had accepted on other
        // terms. A defined mismatch refuses the chunk
        // outright, before anything is emitted or tracked.
        if (processed.syncType !== undefined && processed.syncType !== syncType) {
            return false;
        }
        const isLatest = !this.processedAnyChunk;
        this.processedAnyChunk = true;
        const chunkOrder = sanitizeCount(hostRead(() => notification.chunkOrder, 'invalid-request'), 1_000_000) ??
            sanitizeCount(hostRead(() => document.chunkOrder, 'invalid-history-sync'), 1_000_000);
        const progress = sanitizeProgress(hostRead(() => notification.progress, 'invalid-request')) ?? processed.progress;
        const peerDataRequestSessionId = hostRead(() => notification.peerDataRequestSessionId, 'invalid-request');
        const effectiveSyncType = processed.syncType ?? syncType;
        this.emitHistory('messaging-history.set', {
            chats: processed.chats,
            contacts: processed.contacts,
            messages: processed.messages,
            lidPnMappings: processed.lidPnMappings,
            isLatest,
            ...(progress !== undefined ? { progress } : {}),
            syncType: effectiveSyncType,
            ...(processed.pastParticipants.length > 0 ? { pastParticipants: processed.pastParticipants } : {}),
            ...(chunkOrder !== undefined ? { chunkOrder } : {}),
            ...(typeof peerDataRequestSessionId === 'string' && peerDataRequestSessionId.length > 0
                ? { peerDataRequestSessionId }
                : {})
        });
        // HB-987 addendum 1: the set emit runs host listeners
        // synchronously, and a listener may dispose() this
        // service mid-emit — dispose cleared the pause timer
        // (not yet armed), and trackStatus then armed a fresh
        // one on the disposed service. The callback suppressed
        // itself while disposed, but a start() before expiry
        // revived it and a stale 'paused' fired in the new run
        // for the disposed run's episode. Recheck disposed
        // after the emit: the chunk was processed and emitted,
        // so the notification still counts as handled.
        if (this.disposed) {
            return true;
        }
        this.trackStatus(effectiveSyncType, progress);
        return true;
    }
    /** Obtain the inflated HistorySync bytes for one notification: inline payload first, media download otherwise. Undefined only when dispose settled an in-flight download (HB-1043 addendum 25). */
    async fetchChunkBytes(notification) {
        const inline = hostRead(() => notification.initialHistBootstrapInlinePayload, 'invalid-history-sync');
        if (inline !== undefined) {
            // HB-1004 addendum 178: the emptiness verdict reads
            // the intrinsic length — a Proxy-wrapped payload
            // passed instanceof and threw a raw TypeError from
            // the plain length read.
            // HB-1004 addendum 241: the instanceof probe is
            // guarded — a revoked payload threw raw before
            // the length gate could refuse it.
            if (!isBytesValue(inline) || (0, safe_render_js_1.intrinsicByteLength)(inline) <= 0) {
                fail('invalid-history-sync', 'the inline history payload must be a non-empty Uint8Array');
            }
            return inflateHistoryBytes((0, safe_render_js_1.copyIntrinsicBytes)(inline));
        }
        const downloader = this.downloader;
        if (downloader === undefined) {
            fail('history-sync-download-unavailable', 'the notification carries no inline payload and no media downloader is configured');
        }
        const directPath = hostRead(() => notification.directPath, 'invalid-history-sync');
        const mediaKey = hostRead(() => notification.mediaKey, 'invalid-history-sync');
        const fileSha256 = hostRead(() => notification.fileSha256, 'invalid-history-sync');
        const fileEncSha256 = hostRead(() => notification.fileEncSha256, 'invalid-history-sync');
        // HB-1004 addendum 178: the credential fields are held
        // to their 32-byte domain at this boundary — a string
        // key, a 5-byte hash and a numeric hash used to ride
        // into the DownloadRequest typed as bytes, leaving
        // the verdict to whatever downloader the host wired.
        // A present-but-malformed field refuses the
        // notification; a well-formed one is forwarded as an
        // intrinsic copy, never the notification's live array.
        const credential = (value, field) => {
            if (value === undefined) {
                return undefined;
            }
            if (!isBytesValue(value) || (0, safe_render_js_1.intrinsicByteLength)(value) !== 32) {
                return fail('invalid-history-sync', `the history notification ${field} must be 32 bytes when present`, { field });
            }
            return (0, safe_render_js_1.copyIntrinsicBytes)(value);
        };
        const mediaKeyBytes = credential(mediaKey, 'mediaKey');
        const fileSha256Bytes = credential(fileSha256, 'fileSha256');
        const fileEncSha256Bytes = credential(fileEncSha256, 'fileEncSha256');
        // fix2134 (HB-982 addendum 252): a present directPath
        // is held to the media locator domain at this
        // boundary, like the credential fields above — an
        // overlong locator rode verbatim into the downloader
        // request, and a non-string one was silently dropped
        // so the download ran without its locator. Absent
        // stays absent; present-but-malformed refuses.
        if (directPath !== undefined && (typeof directPath !== 'string' || directPath.length === 0 || directPath.length > media_js_1.MAX_MEDIA_LOCATOR_LENGTH)) {
            fail('invalid-history-sync', `the history notification directPath must be a non-empty string of at most ${media_js_1.MAX_MEDIA_LOCATOR_LENGTH} chars when present`, { field: 'directPath' });
        }
        const request = {
            mediaType: 'md-msg-hist',
            ...(directPath !== undefined ? { directPath } : {}),
            ...(mediaKeyBytes !== undefined ? { mediaKey: mediaKeyBytes } : {}),
            ...(fileSha256Bytes !== undefined ? { fileSha256: fileSha256Bytes } : {}),
            ...(fileEncSha256Bytes !== undefined ? { fileEncSha256: fileEncSha256Bytes } : {})
        };
        // HB-1004 addendum 242: a downloader failure is a
        // structured refusal at this boundary — a raw throw
        // or rejection from the host seam used to escape
        // handleNotification uncoded (the revoked-callable
        // facet is refused at construction; this covers the
        // live seam that throws). Structured failures from
        // the media service pass through as themselves.
        let plaintext;
        // HB-1043 addendum 25: the download await is
        // bounded and dispose-settled (the addendum 11
        // discipline this pipeline missed) — a downloader
        // that never settles used to park
        // handleNotification forever, and dispose()
        // settled nothing. The timer is owned here and
        // cleared as the download settles; the dispose
        // waiter removes itself on settle, so no
        // registration outlives its wait (addendum 26).
        // A late download settlement is consumed by the
        // race handlers, never orphaned.
        let timer;
        let onDisposed;
        try {
            const outcome = await new Promise((resolve, reject) => {
                timer = setTimeout(() => {
                    reject(new errors_js_1.KernelError('service/history-sync-download-timeout', `the history media download did not settle within ${this.downloadTimeoutMs} ms`, { timeoutMs: this.downloadTimeoutMs }));
                }, this.downloadTimeoutMs);
                onDisposed = () => {
                    resolve({ disposed: true });
                };
                if (this.disposed) {
                    resolve({ disposed: true });
                    return;
                }
                this.disposedWaiters.add(onDisposed);
                let started;
                try {
                    started = (0, thenable_js_1.adoptThenable)(downloader.downloadMedia(request));
                }
                catch (error) {
                    reject(error);
                    return;
                }
                started.then((value) => {
                    resolve({ disposed: false, value });
                }, (error) => {
                    reject(error);
                });
            });
            if (outcome.disposed) {
                return undefined;
            }
            plaintext = outcome.value;
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            return fail('history-sync-download-failed', 'the history media download failed');
        }
        finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
            if (onDisposed !== undefined) {
                this.disposedWaiters.delete(onDisposed);
            }
        }
        if (!isBytesValue(plaintext) || (0, safe_render_js_1.intrinsicByteLength)(plaintext) <= 0) {
            fail('invalid-history-sync', 'the history download returned no bytes');
        }
        return inflateHistoryBytes((0, safe_render_js_1.copyIntrinsicBytes)(plaintext));
    }
    /** The status tracker: exact recorded semantics, one verdict per sync episode. */
    trackStatus(syncType, progress) {
        if (syncType === SYNC_TYPE_INITIAL_BOOTSTRAP) {
            if (!this.bootstrapCompleted) {
                this.bootstrapCompleted = true;
                this.emitHistory('messaging-history.status', { syncType, status: 'complete', explicit: true });
            }
            return;
        }
        if (syncType !== SYNC_TYPE_RECENT) {
            return;
        }
        if (progress === 100) {
            this.clearRecentTimer();
            if (!this.recentCompleted) {
                this.recentCompleted = true;
                this.emitHistory('messaging-history.status', { syncType, status: 'complete', explicit: true });
            }
            return;
        }
        // HB-918 addendum 2: a RECENT chunk short of 100 after
        // an earlier episode completed starts a NEW episode —
        // the completion latch belongs to the episode that
        // finished, not to the instance. Without the reset the
        // pause callback suppressed its report against the old
        // latch and the second episode never reported either
        // verdict.
        // HB-918 addendum 2: a RECENT chunk short of 100 after
        // an earlier episode completed starts a NEW episode —
        // the completion latch belongs to the episode that
        // finished, not to the instance. Without the reset the
        // pause callback suppressed its report against the old
        // latch and the second episode never reported either
        // verdict.
        this.recentCompleted = false;
        // Any other RECENT chunk (re)arms the pause timer; its expiry
        // reports the sync paused exactly once per episode (a later
        // chunk re-arms the report by clearing the latch below).
        this.recentPausedReported = false;
        this.clearRecentTimer();
        const timer = setTimeout(() => {
            if (this.recentTimer === timer) {
                this.recentTimer = undefined;
            }
            if (this.disposed || this.recentCompleted || this.recentPausedReported) {
                return;
            }
            this.recentPausedReported = true;
            this.emitHistory('messaging-history.status', { syncType: SYNC_TYPE_RECENT, status: 'paused', explicit: false });
        }, this.pausedTimeoutMs);
        // HB-987: the pause report must not keep the host process
        // alive on its own for the whole horizon.
        timer.unref?.();
        this.recentTimer = timer;
    }
    clearRecentTimer() {
        if (this.recentTimer !== undefined) {
            clearTimeout(this.recentTimer);
            this.recentTimer = undefined;
        }
    }
}
exports.HistorySyncService = HistorySyncService;
/**
 * Cap on one inflated history chunk (HB-990): the media download
 * cap bounds only the COMPRESSED blob, and deflate expands ~1000x,
 * so an uncapped inflate let a small, well-formed blob expand to
 * hundreds of gigabytes before the proto decoder ever refused it.
 * 256 MiB matches the download cap's class and sits far above a
 * legitimate history chunk (tens of megabytes).
 */
exports.MAX_HISTORY_SYNC_INFLATED_BYTES = 256 * 1024 * 1024;
const inflateHistoryBytes = (bytes) => {
    try {
        return (0, node_zlib_1.inflateSync)(bytes, { maxOutputLength: exports.MAX_HISTORY_SYNC_INFLATED_BYTES });
    }
    catch (error) {
        if (error?.code === 'ERR_BUFFER_TOO_LARGE') {
            return fail('invalid-history-sync', 'the history chunk inflates past the size cap', {
                limit: exports.MAX_HISTORY_SYNC_INFLATED_BYTES
            });
        }
        return fail('invalid-history-sync', 'the history chunk is not a valid zlib stream');
    }
};
//# sourceMappingURL=history-pipeline.js.map