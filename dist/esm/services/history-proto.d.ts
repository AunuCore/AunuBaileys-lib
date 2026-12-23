import { type MessageKeyInput, type ParsedMessage } from './message-proto.js';
/** History-sync types (recorded enum values). */
export declare const HISTORY_SYNC_TYPES: {
    readonly INITIAL_BOOTSTRAP: 0;
    readonly INITIAL_STATUS_V3: 1;
    readonly FULL: 2;
    readonly RECENT: 3;
    readonly PUSH_NAME: 4;
    readonly NON_BLOCKING_DATA: 5;
    readonly ON_DEMAND: 6;
    readonly RECENT_CONVERSATIONS_ON_DEMAND: 9;
};
/**
 * HB-982 addendum 203 (fix1749): total records one document
 * may carry — conversations, their messages, status
 * messages, pushnames, mappings and past-participant
 * records together. The per-level field caps multiplied
 * (1024 conversations x 1024 messages) with no total, so a
 * sub-megabyte compressed blob retained over a million
 * message objects; past this written total the document is
 * refused whole, never trimmed silently.
 */
export declare const MAX_HISTORY_DOCUMENT_OBJECTS = 100000;
/** A decoded message key (recorded layout: remoteJid = 1, fromMe = 2, id = 3, participant = 4). */
export interface HistoryMessageKey {
    remoteJid: string;
    fromMe?: boolean;
    id: string;
    participant?: string;
}
/**
 * One message inside a history conversation: the decoded
 * WebMessageInfo (key = 1, message = 2, messageTimestamp = 3,
 * status = 4, participant = 5, pushName = 19, messageSecret = 49,
 * messageAddOns = 68). `message` is the content parser's output for
 * the embedded message bytes; it is absent when the record carries
 * no decodable content. messageAddOns are kept as raw bytes — this
 * layer records their presence without inventing a decode for them.
 */
export interface HistoryWebMessage {
    key: HistoryMessageKey;
    message?: ParsedMessage;
    messageTimestamp?: number;
    status?: number;
    participant?: string;
    pushName?: string;
    messageSecret?: Uint8Array;
    messageAddOns?: Uint8Array[];
}
/** A message as listed inside a conversation (HistorySyncMsg: message = 1, msgOrderId = 2). */
export interface HistorySyncMsgEntry {
    message?: HistoryWebMessage;
    msgOrderId?: number;
}
/**
 * One conversation of a HistorySync document. Field numbers follow
 * the recorded layout: id = 1, messages = 2, lastMsgTimestamp = 5,
 * unreadCount = 6, readOnly = 7, ephemeralExpiration = 9,
 * conversationTimestamp = 12, name = 13, archived = 16,
 * participant = 20, pinned = 24, muteEndTime = 25, displayName = 38,
 * pnJid = 39, lidJid = 42, username = 43, accountLid = 49.
 * `participant` (field 20) is decoded defensively: its inner layout
 * is not part of the recorded facts for this layer, so the raw bytes
 * are carried instead of guessed sub-fields.
 */
export interface HistoryConversation {
    id: string;
    messages: HistorySyncMsgEntry[];
    lastMsgTimestamp?: number;
    unreadCount?: number;
    readOnly?: boolean;
    ephemeralExpiration?: number;
    conversationTimestamp?: number;
    name?: string;
    archived?: boolean;
    participantRecords?: Uint8Array[];
    pinned?: number;
    muteEndTime?: number;
    displayName?: string;
    pnJid?: string;
    lidJid?: string;
    username?: string;
    accountLid?: string;
}
/** A pushname record (Pushname: id = 1, pushname = 2). */
export interface HistoryPushname {
    id: string;
    pushname?: string;
}
/** A phone-number ↔ LID mapping record (pnJid = 1, lidJid = 2). */
export interface HistoryPhoneNumberToLidMapping {
    pnJid: string;
    lidJid: string;
}
/**
 * A decoded HistorySync document: syncType = 1, conversations = 2,
 * statusV3Messages = 3, chunkOrder = 5, progress = 6, pushnames = 7,
 * pastParticipants = 12, phoneNumberToLidMappings = 15.
 * pastParticipants records are carried raw: their inner layout is
 * not part of the recorded facts for this layer.
 */
export interface HistorySyncDocument {
    syncType?: number;
    conversations: HistoryConversation[];
    statusV3Messages: HistoryWebMessage[];
    chunkOrder?: number;
    progress?: number;
    pushnames: HistoryPushname[];
    pastParticipants: Uint8Array[];
    phoneNumberToLidMappings: HistoryPhoneNumberToLidMapping[];
}
/** Convert a decoded history key to the message layer's key shape. */
export declare const historyKeyToMessageKey: (key: HistoryMessageKey) => MessageKeyInput;
/**
 * Decode one HistorySync document from its inflated bytes. A payload
 * that is not bytes at all is refused with a structured error; a
 * malformed inner record fails the same way the kernel reader fails
 * (its structured SessionError propagates unchanged).
 */
export declare const decodeHistorySync: (bytes: Uint8Array) => HistorySyncDocument;
//# sourceMappingURL=history-proto.d.ts.map