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
// HB-1004 addendum 335: instanceof and Array.isArray
// both throw on a revoked proxy — the shape probes are
// guarded so an unprobeable host value takes the
// structured refusal instead of a raw TypeError.
const isBytesValue = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
/**
 * fix2421/fix2422 (HB-1038 addenda 21/22): whether lawful
 * msmsg material carries the definitive failure fields —
 * acknowledged false, or a non-empty error/errors — beside
 * the material itself. Such material is a read its port
 * marked failed, so each site below gives it the verdict
 * malformed material already takes there instead of
 * decrypting or parsing it. The empty spellings (0, '',
 * []) stay non-definitive, and an unreadable field is no
 * data, not a failure verdict.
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
const requireSecret = (secret) => {
    // HB-1004 addendum 91: judge the intrinsic length — a
    // 16-byte secret claiming 32 through a shadowed length
    // derived a bot key from the wrong material.
    // fix2421: secret bytes carrying the definitive failure
    // fields are a secret read marked failed, not key
    // material to derive from.
    if (!isBytesValue(secret) || (0, safe_render_js_1.intrinsicByteLength)(secret) !== SECRET_LENGTH || hasDefinitiveFailureFields(secret)) {
        fail('invalid-secret', `a bot message secret must be a ${SECRET_LENGTH}-byte Uint8Array`, {
            length: isBytesValue(secret) ? (0, safe_render_js_1.intrinsicByteLength)(secret) : -1
        });
    }
    return (0, safe_render_js_1.copyIntrinsicBytes)(secret);
};
/** Raw candidate entries examined per list (HB-982 addendum 160): the accepted cap alone let a non-string iterable be consumed without bound. */
const MAX_CANDIDATE_SCAN = 64;
/** fix2044 (HB-982 addendum 226): length cap on one candidate / message id / target JID — the count caps alone let a megabyte-long candidate ride whole into HKDF/AAD and the result. */
const MAX_CANDIDATE_LENGTH = 1024;
const sanitiseCandidates = (candidates) => {
    if (candidates === undefined) {
        return [undefined];
    }
    // HB-982 addendum 160: a bare string is not a
    // candidate list (iterating it minted per-character
    // salts), a non-iterable is not a list either, and
    // consumption is budgeted in raw entries examined —
    // the accepted-string cap never fired on an endless
    // stream of non-strings.
    // fix2421: a candidate list carrying the definitive
    // failure fields is a candidate read marked failed —
    // its entries name no salt or associated data to try.
    if (hasDefinitiveFailureFields(candidates)) {
        fail('invalid-input', 'msmsg candidates carrying definitive failure fields cannot be tried');
    }
    if (typeof candidates === 'string' || candidates === null || typeof candidates !== 'object') {
        fail('invalid-input', 'msmsg candidates must be a list of strings when present');
    }
    const seen = new Set();
    const out = [];
    let examined = 0;
    try {
        for (const candidate of candidates) {
            examined += 1;
            if (examined > MAX_CANDIDATE_SCAN) {
                break;
            }
            // fix2044 (HB-982 addendum 226): an overlong candidate is not accepted (and consumes no accepted slot).
            if (typeof candidate === 'string' && candidate.length > 0 && candidate.length <= MAX_CANDIDATE_LENGTH && !seen.has(candidate)) {
                seen.add(candidate);
                out.push(candidate);
                if (out.length >= MAX_CANDIDATES) {
                    break;
                }
            }
        }
    }
    catch (error) {
        if (error instanceof errors_js_1.KernelError) {
            throw error;
        }
        fail('invalid-input', 'msmsg candidates could not be read (an iterator threw)');
    }
    return out.length > 0 ? out : [undefined];
};
/**
 * Derive the per-message bot key: HKDF-SHA256 over the secret, salted
 * with the message id, info 'Bot Message', 32 bytes out.
 */
const deriveBotMessageKey = (secret, messageId) => {
    const secretBytes = requireSecret(secret);
    // HB-1004 addendum 335: a non-string message id
    // reached Buffer.from and escaped as a raw TypeError —
    // the encrypt surface has refused it structurally
    // since addendum 87.
    if (messageId !== undefined && typeof messageId !== 'string') {
        fail('invalid-message-id', 'an msmsg messageId must be a string when present', { received: typeof messageId });
    }
    // fix2044 (HB-982 addendum 226): the direct surfaces take
    // the same length cap as the candidate lists.
    if (typeof messageId === 'string' && messageId.length > MAX_CANDIDATE_LENGTH) {
        fail('invalid-message-id', 'an msmsg messageId exceeds the length cap', { length: messageId.length });
    }
    return (0, crypto_js_1.hkdfSha256)(secretBytes, messageId === undefined ? new Uint8Array(0) : utf8(messageId), utf8(exports.BOT_MESSAGE_INFO), 32);
};
exports.deriveBotMessageKey = deriveBotMessageKey;
/** Decrypt one framed msmsg body, trying the candidate (message id, target JID) combinations in order. */
const decryptMsmsgBotMessage = (input) => {
    // HB-1004 addendum 335: the decrypt surface mirrors
    // the encrypt surface's addendum-87 snapshot — a null
    // input or a throwing field getter escaped raw
    // against this module's structured-error promise.
    if (!input || typeof input !== 'object') {
        fail('invalid-input', 'an msmsg decrypt input must be an object');
    }
    // fix2421: a decrypt input carrying the definitive
    // failure fields is an input read marked failed, not
    // material to decrypt.
    if (hasDefinitiveFailureFields(input)) {
        fail('invalid-input', 'an msmsg decrypt input carrying definitive failure fields cannot be decrypted');
    }
    let secretRaw;
    let encryptedRaw;
    let messageIdCandidates;
    let targetJidCandidates;
    try {
        secretRaw = input.secret;
        encryptedRaw = input.encrypted;
        messageIdCandidates = input.messageIdCandidates;
        targetJidCandidates = input.targetJidCandidates;
    }
    catch (error) {
        if (error instanceof errors_js_1.KernelError) {
            throw error;
        }
        fail('invalid-input', 'an msmsg decrypt input could not be read (an accessor threw)');
    }
    const secret = requireSecret(secretRaw);
    // fix2421: encrypted bytes carrying the definitive
    // failure fields take the same refusal as a body too
    // short to frame.
    if (!isBytesValue(encryptedRaw) || (0, safe_render_js_1.intrinsicByteLength)(encryptedRaw) < GCM_IV_LENGTH + GCM_TAG_LENGTH + 1 || hasDefinitiveFailureFields(encryptedRaw)) {
        fail('payload-too-short', 'an msmsg body must carry a 12-byte IV, at least one ciphertext byte, and the 16-byte GCM tag', {
            length: isBytesValue(encryptedRaw) ? (0, safe_render_js_1.intrinsicByteLength)(encryptedRaw) : -1
        });
    }
    const encrypted = (0, safe_render_js_1.copyIntrinsicBytes)(encryptedRaw);
    const iv = encrypted.subarray(0, GCM_IV_LENGTH);
    const body = encrypted.subarray(GCM_IV_LENGTH);
    const messageIds = sanitiseCandidates(messageIdCandidates);
    const targetJids = sanitiseCandidates(targetJidCandidates);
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
    // fix2044 (HB-982 addendum 226): the direct surfaces take
    // the same length cap as the candidate lists.
    if (typeof messageId === 'string' && messageId.length > MAX_CANDIDATE_LENGTH) {
        fail('invalid-message-id', 'an msmsg messageId exceeds the length cap', { length: messageId.length });
    }
    if (targetJid !== undefined && typeof targetJid !== 'string') {
        fail('invalid-target-jid', 'an msmsg targetJid must be a string when present', { received: typeof targetJid });
    }
    // fix2044 (HB-982 addendum 226): same cap on the AAD side.
    if (typeof targetJid === 'string' && targetJid.length > MAX_CANDIDATE_LENGTH) {
        fail('invalid-target-jid', 'an msmsg targetJid exceeds the length cap', { length: targetJid.length });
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
    // fix2422: plaintext bytes carrying the definitive
    // failure fields are a decrypt read marked failed,
    // not a bot body to decode.
    if (!isBytesValue(plaintext) || (0, safe_render_js_1.intrinsicByteLength)(plaintext) === 0 || hasDefinitiveFailureFields(plaintext)) {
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
// HB-1004 addendum 336: Array.isArray throws on a
// revoked proxy — an unprobeable value is not a record
// the walk may read.
const isRecord = (value) => typeof value === 'object' && value !== null && !isArrayValue(value);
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
            // HB-1018 addendum 120: cap through the kernel renderer so a
            // slice between surrogate halves drops whole, never U+FFFD.
            parts.push({ type: 'text', text: (0, safe_render_js_1.sliceWellFormed)(text, MAX_RESPONSE_PART_TEXT) });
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
        if (isArrayValue(value)) {
            try {
                for (const item of value) {
                    if (parts.length >= MAX_RESPONSE_PARTS || visited > MAX_RESPONSE_VISITED) {
                        break;
                    }
                    walk(item, depth + 1);
                }
            }
            catch {
                // HB-1004 addendum 336: a hostile element
                // getter ends this branch of the walk —
                // the parts already gathered stand.
            }
            return;
        }
        if (!isRecord(value)) {
            return;
        }
        // HB-1004 addendum 336: every field read is
        // guarded — a throwing type/text/url getter
        // escaped the walk raw; an unreadable field is
        // skipped like a wrong-typed one.
        const readField = (key) => {
            try {
                return value[key];
            }
            catch {
                return undefined;
            }
        };
        const typeValue = readField('type');
        const type = typeof typeValue === 'string' ? typeValue : undefined;
        for (const key of ['text', 'caption', 'body']) {
            const field = readField(key);
            if (typeof field === 'string') {
                if (type === undefined || type === 'text') {
                    pushText(field);
                }
            }
        }
        for (const key of ['url', 'link']) {
            const field = readField(key);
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
        try {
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
                walk(readField(key), depth + 1);
            }
        }
        catch {
            // A throwing ownKeys/getPrototypeOf trap ends
            // this record's branch (HB-1004 addendum 336).
        }
    };
    walk(data, 0);
    // HB-1018 addendum 120: the joined cap uses the kernel renderer
    // too — a raw slice here manufactured the same U+FFFD artifact.
    const text = (0, safe_render_js_1.sliceWellFormed)(parts
        .filter((part) => part.type === 'text' && part.text !== undefined)
        .map((part) => part.text.trim())
        .filter((segment) => segment.length > 0)
        .join(' '), MAX_RESPONSE_TEXT);
    return { text, parts, urls };
};
exports.parseUnifiedResponseData = parseUnifiedResponseData;
/** The plain text of a unified response (its text parts, in order). */
const textFromUnifiedResponse = (response) => {
    // HB-1004 addendum 336: a null response or a throwing
    // text getter escaped raw; the surface refuses
    // structurally like the rest of the module.
    if (!isRecord(response)) {
        fail('invalid-input', 'a unified response must be an object');
    }
    let text;
    try {
        text = response['text'];
    }
    catch (error) {
        if (error instanceof errors_js_1.KernelError) {
            throw error;
        }
        fail('invalid-input', 'a unified response could not be read (an accessor threw)');
    }
    if (typeof text !== 'string') {
        fail('invalid-input', 'a unified response text must be a string');
    }
    return text;
};
exports.textFromUnifiedResponse = textFromUnifiedResponse;
/** The human-readable text carried by a decoded bot message, when it carries any. */
const extractBotMessageText = (parsed) => {
    // HB-1004 addendum 336: snapshot the content reads
    // under a guard — a null message or a throwing
    // content/text getter escaped raw.
    if (!isRecord(parsed)) {
        fail('invalid-input', 'a decoded bot message must be an object');
    }
    let content;
    let text;
    let extended;
    let extendedText;
    try {
        content = parsed['content'];
        if (isRecord(content)) {
            text = content['text'];
            extended = content['extendedText'];
            if (isRecord(extended)) {
                extendedText = extended['text'];
            }
        }
    }
    catch (error) {
        if (error instanceof errors_js_1.KernelError) {
            throw error;
        }
        fail('invalid-input', 'a decoded bot message could not be read (an accessor threw)');
    }
    if (typeof text === 'string' && text.length > 0) {
        return text;
    }
    if (typeof extendedText === 'string' && extendedText.length > 0) {
        return extendedText;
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
    // fix2422: the parse surface judges its input itself,
    // before the decrypt step it composes.
    if (hasDefinitiveFailureFields(input)) {
        fail('invalid-input', 'an msmsg parse input carrying definitive failure fields cannot be parsed');
    }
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