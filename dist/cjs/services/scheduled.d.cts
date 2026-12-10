import type { BinaryNode } from '../kernel/codec/index.js';
import { KernelError } from '../kernel/errors.js';
import { type ContentInput } from './message-proto.js';
export declare const REVEAL_KEY_LENGTH = 32;
export declare const SCHEDULED_PER_CHAT_CAP = 30;
export declare const SCHEDULED_MAX_MEDIA_ATTACHMENTS = 1;
export declare const SCHEDULED_MIN_DELAY_SECONDS = 600;
export declare const SCHEDULED_CHAT_MAX_DELAY_SECONDS: number;
export declare const SCHEDULED_NEWSLETTER_MAX_DELAY_SECONDS: number;
/** Recorded NACK code of the scheduled surface. */
export declare const SCHEDULED_NACK_CODE = 419;
export type ScheduledTargetKind = 'chat' | 'newsletter';
export interface ScheduleWindow {
    targetKind: ScheduledTargetKind;
    delaySeconds: number;
    maxDelaySeconds: number;
}
/** Classify a scheduling target: a newsletter address gets the newsletter window; a user or group address is a chat. Anything else cannot be scheduled to. */
export declare const scheduledTargetKindOf: (chatId: unknown) => ScheduledTargetKind;
/**
 * Validate the scheduling window against the caller's clock: the delay
 * (sendAtSeconds - nowSeconds) must lie inside the recorded window for
 * the target kind — at least 600 s, at most 14 days for a chat and
 * 30 days for a newsletter.
 */
export declare const validateScheduleWindow: (chatId: unknown, sendAtSeconds: unknown, nowSeconds: unknown) => ScheduleWindow;
/**
 * Count the media attachments of one content value under the recorded
 * rule (at most 1 per scheduled message): a single media shape counts
 * 1, an album counts its items (or its declared expected counts when
 * it carries no items), a product with an image counts 1, every other
 * shape counts 0.
 */
export declare const countScheduledMedia: (content: ContentInput) => number;
/** Mint a fresh 32-byte reveal key. */
export declare const generateRevealKey: () => Uint8Array;
export interface EncryptWithRevealKeyOptions {
    /** Fixed 12-byte IV, for golden vectors and tests; a random IV is generated when absent. */
    iv?: Uint8Array;
}
/**
 * Encrypt bytes under a 32-byte reveal key with AES-256-GCM. The
 * output layout is iv (12 bytes) || ciphertext || GCM tag (16 bytes),
 * so the value is self-contained for decryption.
 */
export declare const encryptWithRevealKey: (plaintext: unknown, revealKey: unknown, options?: EncryptWithRevealKeyOptions) => Uint8Array;
/**
 * Decrypt a value produced by encryptWithRevealKey. A wrong key, a
 * truncated value or any tampered byte fails the GCM authentication
 * and is reported as one structured error — never partial plaintext.
 */
export declare const decryptWithRevealKey: (payload: unknown, revealKey: unknown) => Uint8Array;
export interface ScheduleMessageInput {
    chatId: string;
    content: ContentInput;
    /** Absolute send time, unix seconds. */
    sendAtSeconds: number;
    /** The caller's current time, unix seconds — the window is validated against it. */
    nowSeconds: number;
    /** Optional caller-chosen scheduled id, carried in the envelope and the registry. */
    id?: string;
    /** Fixed IV for the payload encryption, for golden vectors and tests. */
    iv?: Uint8Array;
}
export interface ScheduledEnvelope {
    /** Local envelope bytes (this module's protobuf layout, fields 1-4). */
    bytes: Uint8Array;
    chatId: string;
    sendAtSeconds: number;
    id?: string;
}
export interface DecodedScheduledMessage {
    chatId: string;
    sendAtSeconds: number;
    id?: string;
    content: ContentInput;
}
/**
 * Encode one scheduled message into its local envelope: the content is
 * built with the tree message encoder, encrypted under the reveal
 * key, and wrapped with the chat id and the send time. Window and
 * media-cap validation run BEFORE any encoding or encryption.
 */
export declare const encodeScheduledMessage: (input: ScheduleMessageInput, revealKey: unknown) => ScheduledEnvelope;
/**
 * Decode a local envelope with its reveal key: decrypt the payload
 * and decode the content with the tree message parser. A malformed
 * envelope, a wrong key or an undecodable payload are structured
 * errors; nothing is returned half-decoded.
 */
export declare const decodeScheduledMessage: (envelopeBytes: unknown, revealKey: unknown) => DecodedScheduledMessage;
export interface ConditionalRevealMessage {
    envelope: ScheduledEnvelope;
    /** The 32-byte key holding the content: without it the envelope cannot be decoded. Never embedded in the envelope. */
    revealKey: Uint8Array;
}
/**
 * Build a conditional-reveal message: the content leaves inside the
 * encrypted envelope, and only the holder of the returned reveal key
 * can open it later with decodeScheduledMessage. When the caller
 * supplies no key, a fresh random one is minted and returned.
 */
export declare const buildConditionalRevealMessage: (input: ScheduleMessageInput, revealKey?: Uint8Array) => ConditionalRevealMessage;
export interface ScheduledMeta {
    id: string;
    chatId: string;
    sendAtSeconds: number;
}
/**
 * Build the local meta node for one scheduled entry:
 * <scheduled id to send_at>. This is this module's own node layout —
 * the wire shape of a scheduled stanza is not recorded (see the
 * header), so no server stanza is claimed here.
 */
export declare const buildScheduledMsgMetaNode: (meta: ScheduledMeta) => BinaryNode;
export interface UnscheduleDescriptor {
    kind: 'unschedule';
    chatId: string;
    scheduledId: string;
}
/**
 * Build the validated local unschedule descriptor. PARTIAL: no
 * protocol-message type for unscheduling is recorded in this tree
 * (the recorded protocol types are revoke / ephemeral-setting /
 * phone-share / edit / limit-sharing), so no wire type number is
 * invented — the descriptor is what a future recorded wire adapter,
 * and the local registry's cancel(), consume.
 */
export declare const buildUnscheduleProtocolMessage: (input: {
    chatId: string;
    scheduledId: string;
}) => UnscheduleDescriptor;
/**
 * Translate a NACK / error stanza of the scheduled surface into a
 * structured error: the recorded code 419 becomes
 * 'scheduled/nack-419', any other stanza error code becomes
 * 'scheduled/nack', and a stanza carrying no error at all is rejected
 * as 'scheduled/invalid-nack' instead of being dressed up as a NACK.
 */
export declare const scheduledErrorFromNack: (node: unknown) => KernelError;
/** True when an error is the structured form of the recorded 419 NACK. */
export declare const isScheduledNack419: (err: unknown) => boolean;
export interface ScheduledEntry {
    id: string;
    chatId: string;
    sendAtSeconds: number;
    envelope: ScheduledEnvelope;
}
/**
 * Per-instance registry of scheduled entries. It enforces the
 * recorded per-chat cap of 30: the 31st entry for one chat is a
 * structured 'scheduled/chat-cap-exceeded', never a silent eviction —
 * dropping someone's scheduled message quietly is worse than
 * refusing it. State lives on the instance; dispose() empties it.
 */
export declare class ScheduledMessageRegistry {
    private readonly chats;
    private sequence;
    /** Validate, encode and register one scheduled message under the reveal key. */
    add(input: ScheduleMessageInput, revealKey: unknown): ScheduledEntry;
    /** Cancel one entry from an unschedule descriptor; true when an entry was actually removed. */
    cancel(descriptor: UnscheduleDescriptor): boolean;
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
    dueEntries(nowSeconds: unknown): ScheduledEntry[];
    count(chatId: string): number;
    list(chatId: string): ScheduledEntry[];
    dispose(): void;
}
//# sourceMappingURL=scheduled.d.ts.map