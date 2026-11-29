// Bot msmsg decryption (D-1457-A): encrypted bot replies arrive as an
// `msmsg` stanza child whose body is AES-256-GCM ciphertext under a key
// derived from the bot message secret with HKDF-SHA256. The HKDF info
// string is the wire fact 'Bot Message' — it must stay byte-identical
// or no real payload will ever authenticate. The HKDF salt is the
// message id and the GCM associated data is the target JID; the sender
// may name the id and the account under several forms, so decryption
// tries the candidate combinations the caller supplies and the first
// combination whose GCM tag verifies wins.
//
// Framing (this layer's own, consistent with the rest of the tree):
// the msmsg body is IV (12 bytes) || ciphertext with the 16-byte GCM
// tag appended. The decrypted body is an ordinary message proto; when
// its text is a JSON document it carries the unified response data,
// otherwise the text itself is the response text.
//
// Everything here is pure and synchronous: no state, no I/O, no timers.
// Every malformed input is a structured KernelError with a stable
// 'meta-ai/...' code — never a raw throw.
import { KernelError } from '../kernel/errors.js';
import { aesGcmDecrypt, aesGcmEncrypt, hkdfSha256 } from '../kernel/session/crypto.js';
import { parseMessageProto } from './message-proto.js';
/** HKDF info string for the bot message key schedule (wire fact; byte-identical). */
export const BOT_MESSAGE_INFO = 'Bot Message';
const GCM_IV_LENGTH = 12;
const GCM_TAG_LENGTH = 16;
const SECRET_LENGTH = 32;
/** Candidate lists are peer-controlled in principle; cap the GCM attempts a hostile list can force. */
const MAX_CANDIDATES = 8;
/** Bounds for the unified-response walk (invariant A: every traversal is bounded). */
const MAX_RESPONSE_PARTS = 64;
const MAX_RESPONSE_DEPTH = 8;
const MAX_RESPONSE_TEXT = 100_000;
const utf8 = (value) => Buffer.from(value, 'utf8');
const fail = (code, message, context) => {
    throw new KernelError(`meta-ai/${code}`, message, context);
};
const requireSecret = (secret) => {
    if (!(secret instanceof Uint8Array) || secret.length !== SECRET_LENGTH) {
        fail('invalid-secret', `a bot message secret must be a ${SECRET_LENGTH}-byte Uint8Array`, {
            length: secret instanceof Uint8Array ? secret.length : -1
        });
    }
    return secret;
};
const sanitiseCandidates = (candidates) => {
    if (candidates === undefined) {
        return [undefined];
    }
    const seen = new Set();
    const out = [];
    for (const candidate of candidates) {
        if (typeof candidate === 'string' && candidate.length > 0 && !seen.has(candidate)) {
            seen.add(candidate);
            out.push(candidate);
            if (out.length >= MAX_CANDIDATES) {
                break;
            }
        }
    }
    return out.length > 0 ? out : [undefined];
};
/**
 * Derive the per-message bot key: HKDF-SHA256 over the secret, salted
 * with the message id, info 'Bot Message', 32 bytes out.
 */
export const deriveBotMessageKey = (secret, messageId) => {
    requireSecret(secret);
    return hkdfSha256(secret, messageId === undefined ? new Uint8Array(0) : utf8(messageId), utf8(BOT_MESSAGE_INFO), 32);
};
/** Decrypt one framed msmsg body, trying the candidate (message id, target JID) combinations in order. */
export const decryptMsmsgBotMessage = (input) => {
    const secret = requireSecret(input.secret);
    if (!(input.encrypted instanceof Uint8Array) || input.encrypted.length < GCM_IV_LENGTH + GCM_TAG_LENGTH + 1) {
        fail('payload-too-short', 'an msmsg body must carry a 12-byte IV, at least one ciphertext byte, and the 16-byte GCM tag', {
            length: input.encrypted instanceof Uint8Array ? input.encrypted.length : -1
        });
    }
    const encrypted = input.encrypted;
    const iv = encrypted.subarray(0, GCM_IV_LENGTH);
    const body = encrypted.subarray(GCM_IV_LENGTH);
    const messageIds = sanitiseCandidates(input.messageIdCandidates);
    const targetJids = sanitiseCandidates(input.targetJidCandidates);
    for (const messageId of messageIds) {
        const key = deriveBotMessageKey(secret, messageId);
        for (const targetJid of targetJids) {
            try {
                const plaintext = aesGcmDecrypt(key, iv, body, targetJid === undefined ? undefined : utf8(targetJid));
                const result = { plaintext };
                if (messageId !== undefined) {
                    result.messageId = messageId;
                }
                if (targetJid !== undefined) {
                    result.targetJid = targetJid;
                }
                return result;
            }
            catch {
                // GCM authentication failed for this combination; the next
                // candidate pair may still be the right one.
            }
        }
    }
    return fail('decrypt-failed', 'no candidate (message id, target JID) combination authenticated the msmsg body — wrong secret or corrupted payload');
};
/** The reverse direction over the same primitives: frame a bot plaintext as an msmsg body. */
export const encryptMsmsgBotMessage = (input) => {
    const secret = requireSecret(input.secret);
    if (!(input.iv instanceof Uint8Array) || input.iv.length !== GCM_IV_LENGTH) {
        fail('invalid-iv', `an msmsg IV must be ${GCM_IV_LENGTH} bytes`, {
            length: input.iv instanceof Uint8Array ? input.iv.length : -1
        });
    }
    if (!(input.plaintext instanceof Uint8Array) || input.plaintext.length === 0) {
        fail('invalid-plaintext', 'an msmsg plaintext must be a non-empty Uint8Array');
    }
    const key = deriveBotMessageKey(secret, input.messageId);
    const body = aesGcmEncrypt(key, input.iv, input.plaintext, input.targetJid === undefined ? undefined : utf8(input.targetJid));
    return Buffer.concat([Buffer.from(input.iv), body]);
};
/** Decode a decrypted msmsg body as an ordinary message proto. */
export const decodeDecryptedMsmsgMessage = (plaintext) => {
    if (!(plaintext instanceof Uint8Array) || plaintext.length === 0) {
        fail('invalid-plaintext', 'a decrypted msmsg body must be a non-empty Uint8Array');
    }
    try {
        return parseMessageProto(plaintext);
    }
    catch (err) {
        if (err instanceof KernelError) {
            throw err;
        }
        return fail('decode-failed', 'the decrypted msmsg body did not decode as a message proto');
    }
};
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
/**
 * Parse decoded unified-response data into a bounded, structured
 * shape. The walk is defensive by design: wire-shaped values of the
 * wrong type are skipped, nesting is depth-capped, and the part list
 * and text are length-capped, so a hostile payload cannot grow the
 * result without bound.
 */
export const parseUnifiedResponseData = (data) => {
    const parts = [];
    const urls = [];
    const pushText = (text) => {
        if (text.length > 0 && parts.length < MAX_RESPONSE_PARTS) {
            parts.push({ type: 'text', text });
        }
    };
    const pushUrl = (url) => {
        if ((url.startsWith('https://') || url.startsWith('http://')) && parts.length < MAX_RESPONSE_PARTS) {
            parts.push({ type: 'link', url });
            urls.push(url);
        }
    };
    const walk = (value, depth) => {
        if (depth > MAX_RESPONSE_DEPTH || parts.length >= MAX_RESPONSE_PARTS) {
            return;
        }
        if (typeof value === 'string') {
            pushText(value);
            return;
        }
        if (Array.isArray(value)) {
            for (const item of value) {
                walk(item, depth + 1);
            }
            return;
        }
        if (!isRecord(value)) {
            return;
        }
        const type = typeof value['type'] === 'string' ? value['type'] : undefined;
        for (const key of ['text', 'caption', 'body']) {
            const field = value[key];
            if (typeof field === 'string') {
                if (type === undefined || type === 'text') {
                    pushText(field);
                }
            }
        }
        for (const key of ['url', 'link']) {
            const field = value[key];
            if (typeof field === 'string') {
                pushUrl(field);
            }
        }
        // Recurse into every remaining field: the response envelope's
        // nesting names vary, and the depth/part caps above keep the
        // walk bounded regardless of shape.
        for (const [key, field] of Object.entries(value)) {
            if (key === 'text' || key === 'caption' || key === 'body' || key === 'url' || key === 'link' || key === 'type') {
                continue;
            }
            walk(field, depth + 1);
        }
    };
    walk(data, 0);
    const text = parts
        .filter((part) => part.type === 'text' && part.text !== undefined)
        .map((part) => part.text.trim())
        .filter((segment) => segment.length > 0)
        .join(' ')
        .slice(0, MAX_RESPONSE_TEXT);
    return { text, parts, urls };
};
/** The plain text of a unified response (its text parts, in order). */
export const textFromUnifiedResponse = (response) => response.text;
/** The human-readable text carried by a decoded bot message, when it carries any. */
export const extractBotMessageText = (parsed) => {
    const content = parsed.content;
    if (typeof content['text'] === 'string' && content['text'].length > 0) {
        return content['text'];
    }
    const extended = content['extendedText'];
    if (isRecord(extended) && typeof extended['text'] === 'string' && extended['text'].length > 0) {
        return extended['text'];
    }
    return undefined;
};
/**
 * The full msmsg pipeline: decrypt the framed body, decode the
 * resulting message proto, and parse its payload as a unified
 * response. A proto whose text is a JSON document contributes that
 * document; any other text is the response text itself.
 */
export const parseMsmsgBotMessage = (input) => {
    const decrypted = decryptMsmsgBotMessage(input);
    const parsed = decodeDecryptedMsmsgMessage(decrypted.plaintext);
    const rawText = extractBotMessageText(parsed);
    let response;
    if (rawText !== undefined && rawText.trimStart().startsWith('{')) {
        try {
            response = parseUnifiedResponseData(JSON.parse(rawText));
        }
        catch {
            response = parseUnifiedResponseData(rawText);
        }
    }
    else {
        response = parseUnifiedResponseData(rawText);
    }
    const result = { parsed, response, text: response.text };
    if (decrypted.messageId !== undefined) {
        result.messageId = decrypted.messageId;
    }
    if (decrypted.targetJid !== undefined) {
        result.targetJid = decrypted.targetJid;
    }
    return result;
};
//# sourceMappingURL=meta-ai.js.map