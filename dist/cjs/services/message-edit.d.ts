import type { ParsedMessage } from './message-proto.js';
export interface DecryptMessageEditInput {
    /** The incoming message carrying the add-on node, or the add-on node itself. */
    message: unknown;
    /** The 32-byte secret of the original message. */
    messageSecret: Uint8Array;
    /** Author of the original message. */
    senderJid: string;
    /** Author of the edit add-on. */
    editorJid: string;
}
export interface DecryptedMessageEdit {
    /** Id of the message being edited, taken from the add-on's target key. */
    originalMsgId: string;
    /** The decrypted replacement message, decoded by the tree's message decoder. */
    message: ParsedMessage;
}
/** True when the value is a message (or bare node) carrying a MESSAGE_EDIT secret-encrypted add-on. */
export declare const isEncryptedMessageEdit: (message: unknown) => boolean;
/**
 * Derive the AES-256-GCM key for one encrypted edit, following the
 * HKDF-HMAC-SHA256 schedule recorded at the top of this file. Inputs
 * are validated exactly as decryptMessageEdit validates them.
 */
export declare const deriveMessageEditKey: (messageSecret: Uint8Array, originalMsgId: string, senderJid: string, editorJid: string) => Uint8Array;
/** Decrypt one encrypted message-edit add-on and decode the replacement message it carries. */
export declare const decryptMessageEdit: (input: DecryptMessageEditInput) => DecryptedMessageEdit;
//# sourceMappingURL=message-edit.d.ts.map