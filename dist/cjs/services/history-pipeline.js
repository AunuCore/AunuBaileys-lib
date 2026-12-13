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
exports.MAX_HISTORY_SYNC_INFLATED_BYTES = exports.HistorySyncService = exports.processHistoryDocument = exports.HISTORY_SYNC_PAUSED_TIMEOUT_MS = exports.PROCESSABLE_HISTORY_TYPES = void 0;
const node_zlib_1 = require("node:zlib");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const history_proto_js_1 = require("./history-proto.js");
/** Sync types the pipeline processes (recorded list, in recorded order). */
// Frozen (HB-988 add. 6): the gate in handleNotification reads this
// list live; mutating the export must not admit or refuse sync types.
exports.PROCESSABLE_HISTORY_TYPES = Object.freeze([0, 4, 3, 2, 6, 5, 1]);
/** Default pause horizon for a RECENT sync: a chunk arriving later than this after the previous one reads as paused. */
exports.HISTORY_SYNC_PAUSED_TIMEOUT_MS = 120_000;
const SYNC_TYPE_INITIAL_BOOTSTRAP = 0;
const SYNC_TYPE_RECENT = 3;
const SYNC_TYPE_FULL = 2;
const SYNC_TYPE_PUSH_NAME = 4;
/** Sync types whose conversations become chats/contacts/messages. */
const CONVERSATION_SYNC_TYPES = new Set([0, 3, 2, 6]);
/** Largest pause timeout accepted: the 32-bit platform timer range. */
const MAX_TIMER_MS = 2_147_483_647;
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`service/${code}`, message, context);
};
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
// HB-1004 addendum 143: read one host/document-supplied field,
// converting a throwing getter into the structured refusal.
const hostRead = (read, code) => {
    try {
        return read();
    }
    catch (error) {
        if (error instanceof errors_js_1.KernelError) {
            throw error;
        }
        return fail(code, 'history sync input could not be read (an accessor threw)');
    }
};
/** Address-form check: a LID address is the one whose domain is the lid domain; a PN address carries the classic user domain. */
const isLidJid = (jid) => jid.endsWith('@lid');
const isPnJid = (jid) => jid.endsWith('@s.whatsapp.net');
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
    if (conversation.pnJid !== undefined) {
        chat.pnJid = conversation.pnJid;
    }
    if (conversation.lidJid !== undefined) {
        chat.lidJid = conversation.lidJid;
    }
    if (conversation.username !== undefined && !(0, safe_render_js_1.hasLoneSurrogate)(conversation.username)) {
        chat.username = conversation.username;
    }
    if (conversation.accountLid !== undefined) {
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
    const conversationsRaw = isRecord(document) ? hostRead(() => document.conversations, 'invalid-history-sync') : undefined;
    if (!isRecord(document) || !Array.isArray(conversationsRaw)) {
        fail('invalid-history-sync', 'processHistoryDocument requires a decoded history document');
    }
    const syncType = sanitizeCount(hostRead(() => document.syncType, 'invalid-history-sync'), 9);
    // HB-795 add. 22: a past-participant record repeated in
    // the document surfaced per copy. Records dedupe by
    // their bytes, first copy wins (the mappings below
    // already dedupe; the other collections now match).
    const pastParticipantsRaw = hostRead(() => (Array.isArray(document.pastParticipants) ? [...document.pastParticipants] : []), 'invalid-history-sync');
    const seenPastParticipants = new Set();
    const pastParticipants = pastParticipantsRaw.filter((entry) => {
        if (!(entry instanceof Uint8Array)) {
            return true;
        }
        const key = [...entry].join(',');
        if (seenPastParticipants.has(key)) {
            return false;
        }
        seenPastParticipants.add(key);
        return true;
    });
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
    const addMapping = (lid, pn) => {
        if (lid.length === 0 || pn.length === 0) {
            return;
        }
        const key = `${lid}\n${pn}`;
        if (mappingKeys.has(key)) {
            return;
        }
        mappingKeys.add(key);
        result.lidPnMappings.push({ lid, pn });
    };
    for (const mapping of hostRead(() => document.phoneNumberToLidMappings ?? [], 'invalid-history-sync')) {
        const lidJid = isRecord(mapping) ? hostRead(() => mapping.lidJid, 'invalid-history-sync') : undefined;
        const pnJid = isRecord(mapping) ? hostRead(() => mapping.pnJid, 'invalid-history-sync') : undefined;
        if (typeof lidJid === 'string' && typeof pnJid === 'string') {
            addMapping(lidJid, pnJid);
        }
    }
    if (syncType === SYNC_TYPE_PUSH_NAME) {
        // HB-795 add. 22: one contact listed twice surfaced
        // twice. Contacts dedupe by id, first copy wins.
        const seenContactIds = new Set();
        for (const entry of hostRead(() => document.pushnames ?? [], 'invalid-history-sync')) {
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
        return result;
    }
    if (syncType === undefined || !CONVERSATION_SYNC_TYPES.has(syncType)) {
        return result;
    }
    // HB-795 add. 22: a conversation listed twice produced
    // two chats, two contacts and two copies of every
    // message. Chats and contacts dedupe by conversation
    // id (first copy wins; a repeated conversation's
    // messages still pass through the message dedupe
    // below), messages dedupe by their invariant-C
    // namespace (chat + participant + direction + id).
    const seenChatIds = new Set();
    const seenMessageKeys = new Set();
    for (const conversation of conversationsRaw ?? []) {
        const conversationId = isRecord(conversation) ? hostRead(() => conversation.id, 'invalid-history-sync') : undefined;
        if (!isRecord(conversation) || typeof conversationId !== 'string' || conversationId.length === 0) {
            continue;
        }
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
        for (const entry of hostRead(() => conversation.messages ?? [], 'invalid-history-sync')) {
            const entryMessage = isRecord(entry) ? hostRead(() => entry.message, 'invalid-history-sync') : undefined;
            if (!isRecord(entry) || !isRecord(entryMessage)) {
                continue;
            }
            if (!isRecord(hostRead(() => entryMessage['key'], 'invalid-history-sync'))) {
                continue;
            }
            const webMessage = entryMessage;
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
        }
    }
    return result;
};
exports.processHistoryDocument = processHistoryDocument;
class HistorySyncService {
    name = 'history-sync-pipeline';
    bus;
    downloader;
    shouldSyncHistoryMessage;
    pausedTimeoutMs;
    /** True until the first chunk this instance processes (see the isLatest boundary note in the file header). */
    processedAnyChunk = false;
    bootstrapCompleted = false;
    recentCompleted = false;
    recentPausedReported = false;
    recentTimer;
    disposed = false;
    constructor(options) {
        // HB-1004 addendum 143: snapshot every option (and the
        // downloader method) exactly once under a guard — a
        // throwing bus/downloader getter escaped raw, and a
        // downloadMedia getter that flipped after validation
        // threw raw at download time.
        const bus = isRecord(options) ? hostRead(() => options.bus, 'invalid-request') : undefined;
        const busEmit = isRecord(bus) ? hostRead(() => bus.emit, 'invalid-request') : undefined;
        if (!isRecord(options) || !isRecord(bus) || typeof busEmit !== 'function') {
            fail('invalid-request', 'HistorySyncService requires options with a service bus');
        }
        const downloader = hostRead(() => options.downloader, 'invalid-request');
        const downloadMedia = isRecord(downloader) ? hostRead(() => downloader.downloadMedia, 'invalid-request') : undefined;
        if (downloader !== undefined && (!isRecord(downloader) || typeof downloadMedia !== 'function')) {
            fail('invalid-request', 'HistorySyncService downloader must implement downloadMedia() when supplied');
        }
        const shouldSync = hostRead(() => options.shouldSyncHistoryMessage, 'invalid-request');
        if (shouldSync !== undefined && typeof shouldSync !== 'function') {
            fail('invalid-request', 'HistorySyncService shouldSyncHistoryMessage must be a function when supplied');
        }
        const pausedTimeoutMs = hostRead(() => options.pausedTimeoutMs, 'invalid-request');
        this.bus = bus;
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
    /** Clear the owned pause timer and latch the service shut: a disposed service processes and emits nothing. */
    dispose() {
        this.disposed = true;
        this.clearRecentTimer();
    }
    /**
     * Route one parsed history-sync notification. Returns true when
     * the notification was processed and emitted, false when a gate
     * refused it. Download/decode failures propagate as structured
     * errors — the caller (the messages service) isolates them from
     * its receive pipeline.
     */
    async handleNotification(input) {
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
        this.bus.emit('messaging-history.set', {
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
    /** Obtain the inflated HistorySync bytes for one notification: inline payload first, media download otherwise. */
    async fetchChunkBytes(notification) {
        const inline = hostRead(() => notification.initialHistBootstrapInlinePayload, 'invalid-history-sync');
        if (inline !== undefined) {
            // HB-1004 addendum 178: the emptiness verdict reads
            // the intrinsic length — a Proxy-wrapped payload
            // passed instanceof and threw a raw TypeError from
            // the plain length read.
            if (!(inline instanceof Uint8Array) || (0, safe_render_js_1.intrinsicByteLength)(inline) <= 0) {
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
            if (!(value instanceof Uint8Array) || (0, safe_render_js_1.intrinsicByteLength)(value) !== 32) {
                return fail('invalid-history-sync', `the history notification ${field} must be 32 bytes when present`, { field });
            }
            return (0, safe_render_js_1.copyIntrinsicBytes)(value);
        };
        const mediaKeyBytes = credential(mediaKey, 'mediaKey');
        const fileSha256Bytes = credential(fileSha256, 'fileSha256');
        const fileEncSha256Bytes = credential(fileEncSha256, 'fileEncSha256');
        const request = {
            mediaType: 'md-msg-hist',
            ...(typeof directPath === 'string' && directPath.length > 0 ? { directPath } : {}),
            ...(mediaKeyBytes !== undefined ? { mediaKey: mediaKeyBytes } : {}),
            ...(fileSha256Bytes !== undefined ? { fileSha256: fileSha256Bytes } : {}),
            ...(fileEncSha256Bytes !== undefined ? { fileEncSha256: fileEncSha256Bytes } : {})
        };
        const plaintext = await (0, thenable_js_1.adoptThenable)(downloader.downloadMedia(request));
        if (!(plaintext instanceof Uint8Array) || (0, safe_render_js_1.intrinsicByteLength)(plaintext) <= 0) {
            fail('invalid-history-sync', 'the history download returned no bytes');
        }
        return inflateHistoryBytes((0, safe_render_js_1.copyIntrinsicBytes)(plaintext));
    }
    /** The status tracker: exact recorded semantics, one verdict per sync episode. */
    trackStatus(syncType, progress) {
        if (syncType === SYNC_TYPE_INITIAL_BOOTSTRAP) {
            if (!this.bootstrapCompleted) {
                this.bootstrapCompleted = true;
                this.bus.emit('messaging-history.status', { syncType, status: 'complete', explicit: true });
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
                this.bus.emit('messaging-history.status', { syncType, status: 'complete', explicit: true });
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
            this.bus.emit('messaging-history.status', { syncType: SYNC_TYPE_RECENT, status: 'paused', explicit: false });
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