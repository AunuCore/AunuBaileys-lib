"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.parseMsmsgBotMessage = exports.extractBotMessageText = exports.textFromUnifiedResponse = exports.parseUnifiedResponseData = exports.decodeDecryptedMsmsgMessage = exports.encryptMsmsgBotMessage = exports.decryptMsmsgBotMessage = exports.deriveBotMessageKey = exports.BOT_MESSAGE_INFO = void 0;
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const crypto_js_1 = require("../kernel/session/crypto.js");
const message_proto_js_1 = require("./message-proto.js");
/** HKDF info string for the bot message key schedule (wire fact; byte-identical). */
exports.BOT_MESSAGE_INFO = 'Bot Message';
const GCM_IV_LENGTH = 12;
const GCM_TAG_LENGTH = 16;
const SECRET_LENGTH = 32;
/** Candidate lists are peer-controlled in principle; cap the GCM attempts a hostile list can force. */
const MAX_CANDIDATES = 8;
/** Bounds for the unified-response walk (invariant A: every traversal is bounded). */
const MAX_RESPONSE_PARTS = 64;
const MAX_RESPONSE_DEPTH = 8;
const MAX_RESPONSE_TEXT = 100_000;
/** HB-982 addendum 35: per-part caps — one part may not carry more text than the whole joined response, and a link is a URL, not a payload. */
const MAX_RESPONSE_PART_TEXT = 100_000;
const MAX_RESPONSE_URL_LENGTH = 8192;
/** HB-982 addendum 35: total walk budget — breadth is capped, not only depth and part count. */
const MAX_RESPONSE_VISITED = 4096;
const utf8 = (value) => Buffer.from(value, 'utf8');
const fail = (code, message, context) => {
    throw new errors_js_1.KernelError(`meta-ai/${code}`, message, context);
};
const requireSecret = (secret) => {
    // HB-1004 addendum 91: judge the intrinsic length — a
    // 16-byte secret claiming 32 through a shadowed length
    // derived a bot key from the wrong material.
    if (!(secret instanceof Uint8Array) || (0, safe_render_js_1.intrinsicByteLength)(secret) !== SECRET_LENGTH) {
        fail('invalid-secret', `a bot message secret must be a ${SECRET_LENGTH}-byte Uint8Array`, {
            length: secret instanceof Uint8Array ? (0, safe_render_js_1.intrinsicByteLength)(secret) : -1
        });
    }
    return (0, safe_render_js_1.copyIntrinsicBytes)(secret);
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
const deriveBotMessageKey = (secret, messageId) => {
    requireSecret(secret);
    return (0, crypto_js_1.hkdfSha256)(secret, messageId === undefined ? new Uint8Array(0) : utf8(messageId), utf8(exports.BOT_MESSAGE_INFO), 32);
};
exports.deriveBotMessageKey = deriveBotMessageKey;
/** Decrypt one framed msmsg body, trying the candidate (message id, target JID) combinations in order. */
const decryptMsmsgBotMessage = (input) => {
    const secret = requireSecret(input.secret);
    if (!(input.encrypted instanceof Uint8Array) || (0, safe_render_js_1.intrinsicByteLength)(input.encrypted) < GCM_IV_LENGTH + GCM_TAG_LENGTH + 1) {
        fail('payload-too-short', 'an msmsg body must carry a 12-byte IV, at least one ciphertext byte, and the 16-byte GCM tag', {
            length: input.encrypted instanceof Uint8Array ? (0, safe_render_js_1.intrinsicByteLength)(input.encrypted) : -1
        });
    }
    const encrypted = (0, safe_render_js_1.copyIntrinsicBytes)(input.encrypted);
    const iv = encrypted.subarray(0, GCM_IV_LENGTH);
    const body = encrypted.subarray(GCM_IV_LENGTH);
    const messageIds = sanitiseCandidates(input.messageIdCandidates);
    const targetJids = sanitiseCandidates(input.targetJidCandidates);
    for (const messageId of messageIds) {
        const key = (0, exports.deriveBotMessageKey)(secret, messageId);
        for (const targetJid of targetJids) {
            try {
                const plaintext = (0, crypto_js_1.aesGcmDecrypt)(key, iv, body, targetJid === undefined ? undefined : utf8(targetJid));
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
exports.decryptMsmsgBotMessage = decryptMsmsgBotMessage;
/** The reverse direction over the same primitives: frame a bot plaintext as an msmsg body. */
const encryptMsmsgBotMessage = (input) => {
    // HB-1004 addendum 87: snapshot every field exactly once
    // and copy the byte fields before use. The IV was read
    // four times (check, length, encrypt, frame prefix), so
    // a getter flipping between reads framed a prefix that
    // was not the IV the body was encrypted under — the
    // result could not decrypt even by its own inverse; a
    // targetJid flipping to a non-string escaped as a raw
    // TypeError, breaking this module's structured-error
    // promise.
    if (!input || typeof input !== 'object') {
        fail('invalid-input', 'an msmsg encrypt input must be an object');
    }
    const secretRaw = input.secret;
    const ivRaw = input.iv;
    const plaintextRaw = input.plaintext;
    const messageId = input.messageId;
    const targetJid = input.targetJid;
    const secret = new Uint8Array(requireSecret(secretRaw));
    if (!(ivRaw instanceof Uint8Array) || (0, safe_render_js_1.intrinsicByteLength)(ivRaw) !== GCM_IV_LENGTH) {
        fail('invalid-iv', `an msmsg IV must be ${GCM_IV_LENGTH} bytes`, {
            length: ivRaw instanceof Uint8Array ? (0, safe_render_js_1.intrinsicByteLength)(ivRaw) : -1
        });
    }
    if (!(plaintextRaw instanceof Uint8Array) || (0, safe_render_js_1.intrinsicByteLength)(plaintextRaw) === 0) {
        fail('invalid-plaintext', 'an msmsg plaintext must be a non-empty Uint8Array');
    }
    if (messageId !== undefined && typeof messageId !== 'string') {
        fail('invalid-message-id', 'an msmsg messageId must be a string when present', { received: typeof messageId });
    }
    if (targetJid !== undefined && typeof targetJid !== 'string') {
        fail('invalid-target-jid', 'an msmsg targetJid must be a string when present', { received: typeof targetJid });
    }
    const iv = (0, safe_render_js_1.copyIntrinsicBytes)(ivRaw);
    const plaintext = (0, safe_render_js_1.copyIntrinsicBytes)(plaintextRaw);
    const key = (0, exports.deriveBotMessageKey)(secret, messageId);
    const body = (0, crypto_js_1.aesGcmEncrypt)(key, iv, plaintext, targetJid === undefined ? undefined : utf8(targetJid));
    return Buffer.concat([Buffer.from(iv), body]);
};
exports.encryptMsmsgBotMessage = encryptMsmsgBotMessage;
/** Decode a decrypted msmsg body as an ordinary message proto. */
const decodeDecryptedMsmsgMessage = (plaintext) => {
    if (!(plaintext instanceof Uint8Array) || (0, safe_render_js_1.intrinsicByteLength)(plaintext) === 0) {
        fail('invalid-plaintext', 'a decrypted msmsg body must be a non-empty Uint8Array');
    }
    try {
        return (0, message_proto_js_1.parseMessageProto)(plaintext);
    }
    catch (err) {
        if (err instanceof errors_js_1.KernelError) {
            throw err;
        }
        return fail('decode-failed', 'the decrypted msmsg body did not decode as a message proto');
    }
};
exports.decodeDecryptedMsmsgMessage = decodeDecryptedMsmsgMessage;
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
/**
 * Parse decoded unified-response data into a bounded, structured
 * shape. The walk is defensive by design: wire-shaped values of the
 * wrong type are skipped, nesting is depth-capped, and the part list
 * and text are length-capped, so a hostile payload cannot grow the
 * result without bound.
 */
const parseUnifiedResponseData = (data) => {
    const parts = [];
    const urls = [];
    const pushText = (text) => {
        if (text.length > 0 && parts.length < MAX_RESPONSE_PARTS) {
            // HB-982 addendum 35: cap the part itself — the
            // joined-text slice at the end left a 5,000,000-
            // character part riding in the result whole.
            parts.push({ type: 'text', text: text.slice(0, MAX_RESPONSE_PART_TEXT) });
        }
    };
    const pushUrl = (url) => {
        if (url.length <= MAX_RESPONSE_URL_LENGTH &&
            (url.startsWith('https://') || url.startsWith('http://')) &&
            parts.length < MAX_RESPONSE_PARTS) {
            parts.push({ type: 'link', url });
            urls.push(url);
        }
    };
    let visited = 0;
    const walk = (value, depth) => {
        // HB-982 addendum 35: breadth is budgeted too — a
        // 200,000-key record was walked whole (Object.entries
        // materialised every key) even after the part cap was
        // reached, because only the walk entry checked it.
        visited += 1;
        if (depth > MAX_RESPONSE_DEPTH || parts.length >= MAX_RESPONSE_PARTS || visited > MAX_RESPONSE_VISITED) {
            return;
        }
        if (typeof value === 'string') {
            pushText(value);
            return;
        }
        if (Array.isArray(value)) {
            for (const item of value) {
                if (parts.length >= MAX_RESPONSE_PARTS || visited > MAX_RESPONSE_VISITED) {
                    break;
                }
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
        // walk bounded regardless of shape. Keys are enumerated
        // lazily (for-in, not Object.entries) and the loop stops
        // the moment a cap is reached, so a wide record costs the
        // budget, not its full breadth.
        for (const key in value) {
            if (!Object.prototype.hasOwnProperty.call(value, key)) {
                continue;
            }
            if (parts.length >= MAX_RESPONSE_PARTS || visited > MAX_RESPONSE_VISITED) {
                break;
            }
            if (key === 'text' || key === 'caption' || key === 'body' || key === 'url' || key === 'link' || key === 'type') {
                continue;
            }
            walk(value[key], depth + 1);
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
exports.parseUnifiedResponseData = parseUnifiedResponseData;
/** The plain text of a unified response (its text parts, in order). */
const textFromUnifiedResponse = (response) => response.text;
exports.textFromUnifiedResponse = textFromUnifiedResponse;
/** The human-readable text carried by a decoded bot message, when it carries any. */
const extractBotMessageText = (parsed) => {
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
exports.extractBotMessageText = extractBotMessageText;
/**
 * The full msmsg pipeline: decrypt the framed body, decode the
 * resulting message proto, and parse its payload as a unified
 * response. A proto whose text is a JSON document contributes that
 * document; any other text is the response text itself.
 */
const parseMsmsgBotMessage = (input) => {
    const decrypted = (0, exports.decryptMsmsgBotMessage)(input);
    const parsed = (0, exports.decodeDecryptedMsmsgMessage)(decrypted.plaintext);
    const rawText = (0, exports.extractBotMessageText)(parsed);
    let response;
    if (rawText !== undefined && rawText.trimStart().startsWith('{')) {
        try {
            response = (0, exports.parseUnifiedResponseData)(JSON.parse(rawText));
        }
        catch {
            response = (0, exports.parseUnifiedResponseData)(rawText);
        }
    }
    else {
        response = (0, exports.parseUnifiedResponseData)(rawText);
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
exports.parseMsmsgBotMessage = parseMsmsgBotMessage;
//# sourceMappingURL=meta-ai.js.map