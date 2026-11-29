import { type ParsedMessage } from './message-proto.js';
/** HKDF info string for the bot message key schedule (wire fact; byte-identical). */
export declare const BOT_MESSAGE_INFO = "Bot Message";
export interface MsmsgDecryptInput {
    /** Framed msmsg body: 12-byte IV prefix, then ciphertext with the GCM tag appended. */
    encrypted: Uint8Array;
    /** The 32-byte bot message secret (key material for the HKDF schedule). */
    secret: Uint8Array;
    /** Candidate message ids (bot edit target id, stanza id, meta target id, ...); each is tried as the HKDF salt. */
    messageIdCandidates?: readonly string[];
    /** Candidate target JIDs (the account's own ids); each is tried as the GCM associated data. */
    targetJidCandidates?: readonly string[];
}
export interface MsmsgDecryptResult {
    plaintext: Uint8Array;
    /** The candidate that authenticated, when one was supplied. */
    messageId?: string;
    targetJid?: string;
}
/**
 * Derive the per-message bot key: HKDF-SHA256 over the secret, salted
 * with the message id, info 'Bot Message', 32 bytes out.
 */
export declare const deriveBotMessageKey: (secret: Uint8Array, messageId?: string) => Buffer;
/** Decrypt one framed msmsg body, trying the candidate (message id, target JID) combinations in order. */
export declare const decryptMsmsgBotMessage: (input: MsmsgDecryptInput) => MsmsgDecryptResult;
export interface MsmsgEncryptInput {
    plaintext: Uint8Array;
    secret: Uint8Array;
    /** 12-byte GCM IV; supplied explicitly so tests and hosts control the framing. */
    iv: Uint8Array;
    messageId?: string;
    targetJid?: string;
}
/** The reverse direction over the same primitives: frame a bot plaintext as an msmsg body. */
export declare const encryptMsmsgBotMessage: (input: MsmsgEncryptInput) => Buffer;
/** Decode a decrypted msmsg body as an ordinary message proto. */
export declare const decodeDecryptedMsmsgMessage: (plaintext: Uint8Array) => ParsedMessage;
export interface UnifiedResponsePart {
    type: string;
    text?: string;
    url?: string;
}
export interface UnifiedResponse {
    /** All text parts joined with single spaces, in document order. */
    text: string;
    parts: UnifiedResponsePart[];
    /** Every http(s) URL found in the response, in document order. */
    urls: string[];
}
/**
 * Parse decoded unified-response data into a bounded, structured
 * shape. The walk is defensive by design: wire-shaped values of the
 * wrong type are skipped, nesting is depth-capped, and the part list
 * and text are length-capped, so a hostile payload cannot grow the
 * result without bound.
 */
export declare const parseUnifiedResponseData: (data: unknown) => UnifiedResponse;
/** The plain text of a unified response (its text parts, in order). */
export declare const textFromUnifiedResponse: (response: UnifiedResponse) => string;
/** The human-readable text carried by a decoded bot message, when it carries any. */
export declare const extractBotMessageText: (parsed: ParsedMessage) => string | undefined;
export interface MsmsgBotMessageResult {
    parsed: ParsedMessage;
    response: UnifiedResponse;
    text: string;
    messageId?: string;
    targetJid?: string;
}
/**
 * The full msmsg pipeline: decrypt the framed body, decode the
 * resulting message proto, and parse its payload as a unified
 * response. A proto whose text is a JSON document contributes that
 * document; any other text is the response text itself.
 */
export declare const parseMsmsgBotMessage: (input: MsmsgDecryptInput) => MsmsgBotMessageResult;
//# sourceMappingURL=meta-ai.d.ts.map