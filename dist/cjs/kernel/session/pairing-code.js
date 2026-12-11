"use strict";
// Pairing-code channel: validated request flow, pending-state rollback,
// the companion-hello/finish handler, and node-error classification.
// Written from the recorded protocol facts in
// spec/catalog-fragments/p2-pairing.md — no other source. Sub-shapes the
// record does not cover are marked PARTIAL there and kept minimal here.
//
// All state lives on the PairingCodeManager instance (no module-level
// singleton): the dual ESM/CJS build may load two copies of this module
// in one process, and a pending pairing must belong to exactly one
// client.
Object.defineProperty(exports, "__esModule", { value: true });
exports.PairingCodeManager = exports.hasProvisionalPairingMarkers = exports.classifyNodeError = exports.buildCompanionFinishNode = exports.extractPairingReference = exports.buildPairingCompanionHelloNode = exports.isValidPairingRef = exports.pairingRefsEqual = exports.generatePairingCode = exports.validatePairingCustomCode = exports.normalizePairingPhone = exports.PairingRateLimitError = exports.PairingConflictError = exports.sanitizePairingCodeTimeoutMs = exports.DEFAULT_PAIRING_CODE_SAVE_TIMEOUT_MS = exports.DEFAULT_PAIRING_CODE_TIMEOUT_MS = exports.MAX_PAIRING_CODE_TIMEOUT_MS = exports.MIN_PAIRING_CODE_TIMEOUT_MS = exports.MAX_COMPANION_FINISH_ATTEMPTS = exports.PAIRING_CODE_LENGTH = exports.PAIRING_REF_GRACE_MS = exports.PAIRING_REF_TTL_MS = void 0;
const node_crypto_1 = require("node:crypto");
const errors_js_1 = require("../errors.js");
const creds_js_1 = require("./creds.js");
const crypto_js_1 = require("./crypto.js");
/** Recorded fact: a pairing reference stays valid for 180 s after issue. */
exports.PAIRING_REF_TTL_MS = 180_000;
/** Recorded fact: validation keeps a 30 s grace window past the TTL. */
exports.PAIRING_REF_GRACE_MS = 30_000;
/** Recorded fact: a pairing code is exactly 8 characters from the pairing alphabet below. */
exports.PAIRING_CODE_LENGTH = 8;
/** Recorded fact: the companion-finish handler tries at most 3 times per pending pairing. */
exports.MAX_COMPANION_FINISH_ATTEMPTS = 3;
/** Recorded fact: the configurable pairing timeout is bounded to 30–180 s. */
exports.MIN_PAIRING_CODE_TIMEOUT_MS = 30_000;
exports.MAX_PAIRING_CODE_TIMEOUT_MS = 180_000;
/** Local default inside the recorded range, used when the host configures none. */
exports.DEFAULT_PAIRING_CODE_TIMEOUT_MS = 120_000;
/**
 * Bound on credential-save awaits on the pairing path (HB-685 facet
 * P3): the pairing TTL above is far too long for a save race, so
 * saves race this shorter budget instead. The client wires its own
 * credential-store budget here; direct users get the same 10 s
 * default the client uses for store reads.
 */
exports.DEFAULT_PAIRING_CODE_SAVE_TIMEOUT_MS = 10_000;
const MAX_PAIRING_REF_BYTES = 4096;
/** Raw phone-input character cap judged before any formatting strip (HB-982 addendum 15). */
const MAX_PAIRING_PHONE_INPUT_CHARS = 64;
/** Caps for node-error code/text carried into structured errors (HB-1018 addendum 22). */
const MAX_NODE_ERROR_CODE_CHARS = 64;
const MAX_NODE_ERROR_TEXT_CHARS = 256;
/**
 * The pairing-code alphabet the server decodes (HB-906): Crockford
 * Base32 — digits 1–9 and the uppercase letters except I, O and U.
 * The earlier 36-symbol A–Z0–9 alphabet minted codes the server
 * cannot decode (~61% of generated codes carried at least one of
 * 0/I/O/U), and custom-code validation accepted the same symbols.
 * Digits 1–9 and the letter L ARE valid members.
 */
const CODE_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTVWXYZ';
/** Node's timer ceiling: a delay above this overflows setTimeout to ~1 ms (the HB-547 family). */
const MAX_TIMER_MS = 2_147_483_647;
/** Clamp a host-supplied pairing timeout into the recorded 30–180 s range; non-finite input degrades to the default. */
const sanitizePairingCodeTimeoutMs = (value) => {
    if (value === undefined || !Number.isFinite(value)) {
        return exports.DEFAULT_PAIRING_CODE_TIMEOUT_MS;
    }
    return Math.min(exports.MAX_PAIRING_CODE_TIMEOUT_MS, Math.max(exports.MIN_PAIRING_CODE_TIMEOUT_MS, Math.round(value)));
};
exports.sanitizePairingCodeTimeoutMs = sanitizePairingCodeTimeoutMs;
/** Structured 409: the account is already registered, or a pairing-code request is already pending. */
class PairingConflictError extends errors_js_1.SessionError {
    status = 409;
    constructor(message, context) {
        super('pairing-conflict', message, { ...context, status: 409 });
    }
}
exports.PairingConflictError = PairingConflictError;
/** Structured 429 from the node-error classifier: never auto-retried by this layer. */
class PairingRateLimitError extends errors_js_1.SessionError {
    status = 429;
    isRateLimited = true;
    retryable = false;
    retryAfterMs;
    constructor(retryAfterMsInput, message) {
        // HB-547 add. 5: clamp to the timer ceiling — a stanza value
        // above it overflowed the host's setTimeout(retryAfterMs) to
        // ~1 ms, and seconds*1000 could leave safe-integer range.
        const retryAfterMs = retryAfterMsInput !== undefined && Number.isFinite(retryAfterMsInput) && retryAfterMsInput >= 0
            ? Math.min(Math.floor(retryAfterMsInput), MAX_TIMER_MS)
            : undefined;
        super('rate-limited', message ??
            'pairing-code request was rate-limited by the server; retry manually after the indicated delay — this request is not retried automatically', {
            status: 429,
            isRateLimited: true,
            retryable: false,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {})
        });
        this.retryAfterMs = retryAfterMs;
    }
}
exports.PairingRateLimitError = PairingRateLimitError;
// ---- phone + code validation -------------------------------------------------
/**
 * The single phone normalization point for the pairing-code channel
 * (recorded fact): the result is 6–15 digits and never starts with 0.
 * Formatting characters (spaces, dashes, parentheses, one leading '+')
 * are stripped before the shape check; anything else is a structured
 * rejection, never a silent coercion.
 */
const normalizePairingPhone = (input) => {
    if (typeof input !== 'string') {
        throw new errors_js_1.SessionError('bad-pairing-phone', `a pairing phone number must be a string, got ${typeof input}`);
    }
    // HB-982 addendum 15: cap the raw input before the formatting
    // strip materializes a copy of it — 15 digits plus formatting
    // never needs more than this, however much padding a caller adds.
    if (input.length > MAX_PAIRING_PHONE_INPUT_CHARS) {
        throw new errors_js_1.SessionError('bad-pairing-phone', 'a pairing phone number must normalize to 6–15 digits', { length: input.length });
    }
    const digits = input.replace(/[\s()\-]/g, '').replace(/^\+/, '');
    if (!/^[0-9]{6,15}$/.test(digits)) {
        throw new errors_js_1.SessionError('bad-pairing-phone', 'a pairing phone number must normalize to 6–15 digits', { digits: digits.length });
    }
    if (digits.startsWith('0')) {
        throw new errors_js_1.SessionError('bad-pairing-phone', 'a pairing phone number must not start with 0 (use the full international form)');
    }
    return digits;
};
exports.normalizePairingPhone = normalizePairingPhone;
/**
 * A caller-supplied custom code is exactly 8 characters from the
 * pairing alphabet (HB-906). Membership is checked case-folded —
 * Crockford decoding is case-insensitive, so a lowercase spelling
 * of an alphabet letter is the same symbol — and the caller's
 * spelling is returned unchanged; the excluded symbols (0, I, O,
 * U, in either case) are refused, because the server cannot
 * decode them.
 */
const validatePairingCustomCode = (input) => {
    if (typeof input !== 'string' ||
        input.length !== exports.PAIRING_CODE_LENGTH ||
        ![...input].every((ch) => CODE_ALPHABET.includes(ch.toUpperCase()))) {
        throw new errors_js_1.SessionError('bad-pairing-code', 'a custom pairing code must be exactly 8 characters from the pairing alphabet (123456789ABCDEFGHJKLMNPQRSTVWXYZ)');
    }
    return input;
};
exports.validatePairingCustomCode = validatePairingCustomCode;
/** Mint a code satisfying the same recorded shape as a validated custom code. */
const generatePairingCode = () => {
    // Rejection sampling: the largest multiple of the alphabet size
    // that fits in a byte (256 for the 32-symbol alphabet) keeps the
    // mapping from accepted bytes onto the alphabet uniform.
    const limit = 256 - (256 % CODE_ALPHABET.length);
    let code = '';
    while (code.length < exports.PAIRING_CODE_LENGTH) {
        const byte = (0, node_crypto_1.randomBytes)(1)[0];
        if (byte < limit) {
            code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
        }
    }
    return code;
};
exports.generatePairingCode = generatePairingCode;
/**
 * HB-924 add. 1: does a late-landing save already carry the SAME
 * identity as the host's live credentials? Compared by content
 * (registration id, account, provisional marker, identity key)
 * because snapshots are copies — a reference check would never
 * match.
 */
const sameCredsIdentity = (a, b) => {
    if (a.registrationId !== b.registrationId || a.me?.id !== b.me?.id || a.pairingCode !== b.pairingCode) {
        return false;
    }
    const aKey = a.identityKey.publicKey;
    const bKey = b.identityKey.publicKey;
    return aKey.byteLength === bKey.byteLength && aKey.every((byte, index) => byte === bKey[index]);
};
const refToBuffer = (ref) => {
    if (ref === undefined) {
        return undefined;
    }
    // HB-982 addendum 15: judge the length before copying/encoding —
    // a string's UTF-8 byte length is never below its character
    // count, so an over-cap character count is already over cap.
    if (typeof ref === 'string') {
        if (ref.length === 0 || ref.length > MAX_PAIRING_REF_BYTES) {
            return undefined;
        }
    }
    else if (ref.byteLength === 0 || ref.byteLength > MAX_PAIRING_REF_BYTES) {
        return undefined;
    }
    const bytes = typeof ref === 'string' ? Buffer.from(ref, 'utf8') : Buffer.from(ref);
    return bytes.length > 0 && bytes.length <= MAX_PAIRING_REF_BYTES ? bytes : undefined;
};
/** Byte-exact ref comparison; different lengths or shapes never compare equal. */
const pairingRefsEqual = (a, b) => {
    const left = refToBuffer(a);
    const right = refToBuffer(b);
    return left !== undefined && right !== undefined && left.equals(right);
};
exports.pairingRefsEqual = pairingRefsEqual;
/**
 * Recorded-fact ref validation: the candidate must be byte-identical to
 * the expected ref (compared with Buffer equality) and the ref must
 * still be inside its 180 s TTL plus the 30 s grace window, measured
 * from `generatedAt`. A ref from the future is not valid either.
 */
const isValidPairingRef = (candidate, expected, generatedAt, nowMs) => {
    if (!(0, exports.pairingRefsEqual)(candidate, expected)) {
        return false;
    }
    if (!Number.isFinite(generatedAt) || generatedAt < 0 || !Number.isFinite(nowMs)) {
        return false;
    }
    const age = nowMs - generatedAt;
    return age >= 0 && age <= exports.PAIRING_REF_TTL_MS + exports.PAIRING_REF_GRACE_MS;
};
exports.isValidPairingRef = isValidPairingRef;
// ---- node construction / extraction ---------------------------------------------
/**
 * The recorded companion-hello stanza: an iq carrying a
 * `link_code_companion_reg` node at stage `companion_hello`, whose
 * pairing nonce is exactly ONE NUL byte — not the ASCII character '0'.
 * The child layout below the stage node (nonce/phone/code/ephemeral
 * carriers) is PARTIAL: the record fixes the stage node and the nonce
 * bytes, not the sibling carriers, so they are kept minimal and named
 * plainly.
 */
const buildPairingCompanionHelloNode = (input) => {
    // HB-1018 addendum 7: snapshot each field once and refuse a
    // whitespace-only (or whitespace-bearing) phone/code — both used
    // to ride into the stanza verbatim. The manager only ever passes
    // a normalized phone and an alphabet code, so no legitimate
    // caller carries whitespace here.
    const phone = input && typeof input === 'object' ? input.phone : undefined;
    const code = input && typeof input === 'object' ? input.code : undefined;
    const ephemeralPublicKey = input && typeof input === 'object' ? input.ephemeralPublicKey : undefined;
    if (typeof phone !== 'string' || phone.trim().length === 0 || /[\s\u0000-\u001f\u007f]/.test(phone)) {
        throw new errors_js_1.SessionError('bad-pairing-phone', 'a pairing phone number must be a non-empty string without whitespace');
    }
    if (typeof code !== 'string' || code.trim().length === 0 || /[\s\u0000-\u001f\u007f]/.test(code)) {
        throw new errors_js_1.SessionError('bad-pairing-code', 'a pairing code must be a non-empty string without whitespace');
    }
    if (!(ephemeralPublicKey instanceof Uint8Array) || ephemeralPublicKey.length !== 32) {
        throw new errors_js_1.SessionError('bad-pairing-ephemeral', 'a pairing ephemeral public key must be a 32-byte Uint8Array');
    }
    return {
        tag: 'iq',
        attrs: { type: 'set' },
        content: [
            {
                tag: 'link_code_companion_reg',
                attrs: { stage: 'companion_hello' },
                content: [
                    { tag: 'link_code_pairing_nonce', attrs: {}, content: Buffer.from([0]) },
                    { tag: 'phone', attrs: {}, content: phone },
                    { tag: 'pairing_code', attrs: {}, content: code },
                    { tag: 'ephemeral', attrs: {}, content: Buffer.from(ephemeralPublicKey) }
                ]
            }
        ]
    };
};
exports.buildPairingCompanionHelloNode = buildPairingCompanionHelloNode;
const snapshotNode = (node, snapshots) => {
    const cached = snapshots?.get(node);
    if (cached) {
        return cached;
    }
    // HB-1004 add. 42: read tag/content once per node per walk — a
    // content getter answering the ref bytes then a swapped string
    // (or an array then null) used to change the extracted ref or
    // throw a raw TypeError on a later read in the same walk.
    const snapshot = { tag: node.tag, content: node.content };
    snapshots?.set(node, snapshot);
    return snapshot;
};
const childrenOf = (node, snapshots) => {
    if (!node || typeof node !== 'object') {
        return [];
    }
    const content = snapshotNode(node, snapshots).content;
    if (!Array.isArray(content)) {
        return [];
    }
    return content.filter((entry) => typeof entry === 'object' && entry !== null && typeof snapshotNode(entry, snapshots).tag === 'string');
};
const findDescendant = (node, tag, snapshots) => {
    if (!node || typeof node !== 'object') {
        return undefined;
    }
    if (snapshotNode(node, snapshots).tag === tag) {
        return node;
    }
    for (const child of childrenOf(node, snapshots)) {
        const found = findDescendant(child, tag, snapshots);
        if (found) {
            return found;
        }
    }
    return undefined;
};
const bytesOf = (node, snapshots) => {
    if (!node) {
        return undefined;
    }
    const content = snapshotNode(node, snapshots).content;
    if (content instanceof Uint8Array) {
        return refToBuffer(content);
    }
    if (typeof content === 'string' && content.length > 0) {
        return refToBuffer(content);
    }
    return undefined;
};
/**
 * Pull the pairing reference out of a companion-reg response: the bytes
 * of a `ref` child under the `link_code_companion_reg` node, or that
 * node's own byte/string content when it carries the ref directly.
 * Any other shape yields undefined — the caller treats a missing ref
 * as a failed request, never as an empty-but-usable ref.
 */
const extractPairingReference = (node) => {
    const snapshots = new WeakMap();
    const linkNode = findDescendant(node, 'link_code_companion_reg', snapshots);
    if (!linkNode) {
        return undefined;
    }
    const refNode = childrenOf(linkNode, snapshots).find((entry) => snapshotNode(entry, snapshots).tag === 'ref');
    return bytesOf(refNode, snapshots) ?? bytesOf(linkNode, snapshots);
};
exports.extractPairingReference = extractPairingReference;
/**
 * The companion-finish stanza (PARTIAL sub-shape: the record fixes the
 * stage name and that the ref sent is the one returned by the
 * companion-hello query, not the notification echo). Carries exactly
 * that stored ref at stage `companion_finish`.
 */
const buildCompanionFinishNode = (ref) => {
    // HB-1018 addendum 7: a whitespace-only (or whitespace-bearing)
    // string ref is no ref, and an empty ref used to ship as a
    // zero-byte content — refuse both structured instead. Byte refs
    // stay byte-exact (a space byte is legitimate binary content);
    // only the empty/oversized shapes refToBuffer rejects are refused.
    if (typeof ref === 'string' && (ref.trim().length === 0 || /[\s\u0000-\u001f\u007f]/.test(ref))) {
        throw new errors_js_1.SessionError('bad-pairing-ref', 'a pairing reference must be a non-empty string without whitespace, or non-empty bytes');
    }
    const bytes = typeof ref === 'string' || ref instanceof Uint8Array ? refToBuffer(ref) : undefined;
    if (bytes === undefined) {
        throw new errors_js_1.SessionError('bad-pairing-ref', 'a pairing reference must be a non-empty string without whitespace, or non-empty bytes');
    }
    return {
        tag: 'notification',
        attrs: { type: 'link_code_companion_reg' },
        content: [
            {
                tag: 'link_code_companion_reg',
                attrs: { stage: 'companion_finish' },
                content: [{ tag: 'ref', attrs: {}, content: Buffer.from(bytes) }]
            }
        ]
    };
};
exports.buildCompanionFinishNode = buildCompanionFinishNode;
// ---- node-error classification (D-1484-A) ----------------------------------------
const parseNonNegativeInt = (value) => {
    if (value === undefined || !/^[0-9]+$/.test(value.trim())) {
        return undefined;
    }
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) ? parsed : undefined;
};
const attrsOfErrorSource = (input) => {
    if (!input || typeof input !== 'object') {
        return undefined;
    }
    // A thrown Error is not an attrs record: only stanza attrs it
    // explicitly carries count — its own `code` property is a library
    // error code, never a stanza code, and must not be reclassified.
    if (input instanceof Error) {
        const carried = input.attrs;
        return carried && typeof carried === 'object' ? carried : undefined;
    }
    const candidate = input;
    if (typeof candidate.tag === 'string') {
        // A stanza: the <error> child wins, then the stanza's own attrs.
        // HB-1004 add. 47: match on the snapshot tag childrenOf already
        // took (add. 42) — a direct entry.tag re-read let a tag getter
        // hide a real error child or fabricate one from a non-error.
        const snapshots = new WeakMap();
        const errorChild = childrenOf(candidate, snapshots).find((entry) => snapshotNode(entry, snapshots).tag === 'error');
        return errorChild?.attrs ?? candidate.attrs;
    }
    const attrs = candidate.attrs;
    if (attrs && typeof attrs === 'object') {
        return attrs;
    }
    // A plain attrs record (the classifier's documented input shape).
    const record = input;
    if (typeof record['code'] === 'string' || typeof record['text'] === 'string') {
        return record;
    }
    return undefined;
};
/**
 * The single classifier for server node errors on the pairing path —
 * and for error nodes generally. Recorded facts: a stanza code of 429
 * or the text `rate-overlimit` classifies as a structured 429 carrying
 * isRateLimited, retryable:false, and retryAfterMs (from
 * `retry_after_ms`, or `retry_after` seconds converted to ms). Any
 * other coded/text error becomes a structured 'session/node-error'
 * carrying the stanza's own code and text. No error shape → undefined.
 */
const classifyNodeError = (input) => {
    const attrs = attrsOfErrorSource(input);
    if (!attrs) {
        return undefined;
    }
    const codeRaw = attrs['code'];
    const textRaw = attrs['text'];
    // HB-1018 addendum 7: trim before comparing — a whitespace-only
    // code/text is absent (it used to classify as a node-error
    // carrying stanzaCode ' '), and a padded ' 429 ' must still
    // classify as the rate limit it names.
    // HB-1018 addendum 22: code/text land in the error message and
    // its structured fields — control bytes (a newline above all)
    // inject log lines, and an unbounded text bloats every surface
    // that prints the error. Sanitize to plain text and cap both.
    const sanitize = (value, cap) => {
        if (typeof value !== 'string') {
            return undefined;
        }
        const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, cap);
        return cleaned.length > 0 ? cleaned : undefined;
    };
    const code = sanitize(codeRaw, MAX_NODE_ERROR_CODE_CHARS);
    const text = sanitize(textRaw, MAX_NODE_ERROR_TEXT_CHARS);
    if (code === undefined && text === undefined) {
        return undefined;
    }
    if (code === '429' || text === 'rate-overlimit') {
        const retryAfterMsRaw = attrs['retry_after_ms'];
        const retryAfterRaw = attrs['retry_after'];
        const retryAfterMs = parseNonNegativeInt(retryAfterMsRaw) ?? (() => {
            const seconds = parseNonNegativeInt(retryAfterRaw);
            // HB-547 add. 5: clamp after the seconds conversion.
            return seconds !== undefined ? Math.min(seconds * 1000, MAX_TIMER_MS) : undefined;
        })();
        return new PairingRateLimitError(retryAfterMs);
    }
    return new errors_js_1.SessionError('node-error', `server node error${text ? `: ${text}` : ''}${code ? ` (code ${code})` : ''}`, {
        ...(code !== undefined ? { stanzaCode: code } : {}),
        ...(text !== undefined ? { stanzaText: text } : {})
    });
};
exports.classifyNodeError = classifyNodeError;
/**
 * True when credentials carry ANY provisional pairing-code marker.
 * The provisional `me` written by a pairing-code request is a
 * placeholder the server has never acknowledged, so creds carrying a
 * marker must never be read as a registration (HB-611): registration
 * is proven only by a `me` with no marker beside it — the pair-success
 * completion path replaces the whole creds object, markers included,
 * and QR-flow registrations never carry markers at all.
 */
const hasProvisionalPairingMarkers = (creds) => creds.pairingCode !== undefined ||
    creds.pairingEphemeralKeyPair !== undefined ||
    creds.pairingCodeRef !== undefined ||
    creds.pairingCodeGeneratedAt !== undefined;
exports.hasProvisionalPairingMarkers = hasProvisionalPairingMarkers;
class PairingCodeManager {
    port;
    host;
    timeoutMs;
    saveTimeoutMs;
    now;
    setTimer;
    clearTimer;
    pending;
    /** Set synchronously at request entry, cleared when the request settles: the pending state only exists after the server answers, so without this flag two concurrent requests both pass the pending check (HB-628). */
    requestInFlight = false;
    /** Set by cancelPairingCode() while a request is still in flight (HB-677): the pending state does not exist yet at that point, so there is nothing to roll back yet — the flag is what the in-flight request checks before it may create the pending state. Cleared at the next request's entry. */
    requestCancelled = false;
    /** The in-flight request's own promise, tracked so dispose() can await its rollback before returning (HB-731 / HB-677 add. 2). */
    inFlightRequest;
    /** HB-924 add. 1: the live credentials a late-save repair already re-persisted, so a stalling store cannot spin a repair chain. */
    lastSaveRepair;
    /** HB-731 add. 1: set by dispose(); a disposed manager refuses new pairing-code requests instead of rolling a fresh snapshot back over a successor's credentials. */
    closed = false;
    /**
     * Serializes the UNDERLYING store saves in issue order (HB-958):
     * an expiry rollback save that is merely slow (inside its budget,
     * so no timeout repair applies) must not land after the NEXT
     * request's provisional save and diverge the store from memory.
     * The chain never rejects.
     */
    saveChain = Promise.resolve();
    /**
     * The underlying store saves currently in flight (HB-948 family):
     * a save that lost its timeout race — or a fire-and-forget repair
     * save — keeps writing in the background, and dispose() must not
     * return while any of them can still land over a successor's
     * credentials in a shared store. dispose() awaits this set to
     * quiescence, mirroring how it already awaits the in-flight
     * request's rollback (HB-731).
     */
    savesInFlight = new Set();
    constructor(options) {
        if (!options || typeof options !== 'object') {
            throw new errors_js_1.SessionError('bad-pairing-code-options', 'PairingCodeManager requires an options object with a port and a creds host');
        }
        // HB-1004 add. 35/42: read every option and method once, then
        // validate and store bound snapshots. A saveTimeoutMs getter
        // answering 5000 x3 then NaN stored NaN; port/host method
        // getters answering a function then 42 passed HB-840
        // validation and threw raw TypeErrors mid-request.
        const nowOption = options.now;
        const setTimerOption = options.setTimer;
        const clearTimerOption = options.clearTimer;
        const timeoutMsOption = options.timeoutMs;
        const saveTimeoutMsOption = options.saveTimeoutMs;
        for (const [name, value] of [
            ['now', nowOption],
            ['setTimer', setTimerOption],
            ['clearTimer', clearTimerOption]
        ]) {
            if (value !== undefined && typeof value !== 'function') {
                throw new errors_js_1.SessionError('bad-pairing-code-options', `PairingCodeManager option "${name}" must be a function when supplied`, {
                    received: typeof value
                });
            }
        }
        const port = options.port;
        const portQuery = port && typeof port === 'object' ? port.query : undefined;
        const portSendNode = port && typeof port === 'object' ? port.sendNode : undefined;
        if (!port || typeof port !== 'object' || typeof portQuery !== 'function' || typeof portSendNode !== 'function') {
            throw new errors_js_1.SessionError('bad-pairing-code-options', 'PairingCodeManager requires a port with query/sendNode functions');
        }
        const host = options.host;
        const hostGetCreds = host && typeof host === 'object' ? host.getCreds : undefined;
        const hostSetCreds = host && typeof host === 'object' ? host.setCreds : undefined;
        const hostSaveCreds = host && typeof host === 'object' ? host.saveCreds : undefined;
        const hostIsRegistered = host && typeof host === 'object' ? host.isRegistered : undefined;
        if (!host ||
            typeof host !== 'object' ||
            typeof hostGetCreds !== 'function' ||
            typeof hostSetCreds !== 'function' ||
            typeof hostSaveCreds !== 'function' ||
            typeof hostIsRegistered !== 'function') {
            throw new errors_js_1.SessionError('bad-pairing-code-options', 'PairingCodeManager requires a creds host with getCreds/setCreds/saveCreds/isRegistered functions');
        }
        this.port = {
            query: (node, timeoutMs) => portQuery.call(port, node, timeoutMs),
            sendNode: (node) => portSendNode.call(port, node)
        };
        this.host = {
            getCreds: () => hostGetCreds.call(host),
            setCreds: (creds) => hostSetCreds.call(host, creds),
            saveCreds: (creds) => hostSaveCreds.call(host, creds),
            isRegistered: () => hostIsRegistered.call(host)
        };
        this.timeoutMs = (0, exports.sanitizePairingCodeTimeoutMs)(timeoutMsOption);
        this.saveTimeoutMs =
            saveTimeoutMsOption !== undefined && Number.isFinite(saveTimeoutMsOption) && saveTimeoutMsOption > 0
                ? Math.min(Math.max(1, Math.round(saveTimeoutMsOption)), MAX_TIMER_MS)
                : exports.DEFAULT_PAIRING_CODE_SAVE_TIMEOUT_MS;
        this.now = nowOption ?? (() => Date.now());
        this.setTimer =
            setTimerOption ??
                ((fn, ms) => {
                    const handle = setTimeout(fn, ms);
                    handle.unref?.();
                    return handle;
                });
        this.clearTimer =
            clearTimerOption ??
                ((handle) => {
                    clearTimeout(handle);
                });
    }
    get hasPendingPairing() {
        return this.pending !== undefined;
    }
    /**
     * The injected clock, hardened (HB-676 addendum 10): the
     * constructor can only typeof-check the clock — one that throws
     * when CALLED surfaces here as a structured SessionError instead
     * of the raw host error, and a non-finite reading degrades to
     * the wall clock, the PairingMachine boundary pattern
     * (HB-676 addendum 4).
     */
    nowOrThrow() {
        let value;
        try {
            value = this.now();
        }
        catch (error) {
            throw new errors_js_1.SessionError('clock-failed', 'the injected pairing clock threw when called', {
                reason: error instanceof Error ? error.message : String(error)
            });
        }
        return Number.isFinite(value) ? value : Date.now();
    }
    /**
     * The clock for the notification path (HB-676 addendum 13):
     * unlike the request path, a throwing clock must never fail
     * validation here — the throw escaped the handler, was
     * swallowed by the stanza router, and a perfectly valid
     * primary_hello notification vanished with no finish ever
     * sent. Degrade to the wall clock, the same degradation
     * nowOrThrow already applies to a non-finite reading.
     */
    nowForNotification() {
        try {
            return this.nowOrThrow();
        }
        catch {
            return Date.now();
        }
    }
    /** The pending code, exposed only after the server returned a ref (the pending state exists only from that moment). */
    get pendingCode() {
        return this.pending?.code;
    }
    get companionFinishAttempts() {
        return this.pending?.finishAttempts ?? 0;
    }
    get lastCompanionFinishError() {
        return this.pending?.lastFinishError;
    }
    /**
     * Request a pairing code for `phoneInput`. The code is returned —
     * and the pending state created — only after the server answers the
     * companion-hello query with a pairing reference; every failure
     * before that point rolls the provisional credentials back from the
     * pre-request snapshot and leaves no pending state behind.
     */
    async requestPairingCode(phoneInput, customCode) {
        if (this.closed) {
            throw new errors_js_1.SessionError('client-closed', 'the pairing-code manager has been disposed', { reason: 'disposed' });
        }
        if (this.requestInFlight) {
            throw new errors_js_1.SessionError('pairing-in-progress', 'a pairing-code request is already in flight for this client', { reason: 'in-flight' });
        }
        this.requestInFlight = true;
        this.requestCancelled = false;
        const request = this.performRequestPairingCode(phoneInput, customCode);
        this.inFlightRequest = request;
        try {
            return await request;
        }
        finally {
            this.requestInFlight = false;
            if (this.inFlightRequest === request) {
                this.inFlightRequest = undefined;
            }
        }
    }
    async performRequestPairingCode(phoneInput, customCode) {
        if (this.pending) {
            throw new PairingConflictError('a pairing-code request is already pending for this client', { reason: 'pending' });
        }
        if (this.host.isRegistered()) {
            throw new PairingConflictError('this client is already registered; a pairing code cannot be requested', { reason: 'registered' });
        }
        const phone = (0, exports.normalizePairingPhone)(phoneInput);
        const code = customCode !== undefined ? (0, exports.validatePairingCustomCode)(customCode) : (0, exports.generatePairingCode)();
        const base = this.host.getCreds();
        if (!base) {
            throw new errors_js_1.SessionError('no-credentials', 'credentials were not loaded before requesting a pairing code');
        }
        const snapshot = (0, creds_js_1.snapshotCredentials)(base);
        const ephemeral = (0, crypto_js_1.generateX25519KeyPair)();
        const provisional = (0, creds_js_1.snapshotCredentials)(base);
        provisional.me = { id: `${phone}@s.whatsapp.net` };
        provisional.pairingCode = code;
        provisional.pairingEphemeralKeyPair = ephemeral;
        // HB-1004 add. 5: keep a private copy before handing the
        // provisional set to the host — the object given to setCreds
        // used to be re-read after the query, so a host mutating it
        // mid-flight rewrote the saved code/me.
        const provisionalSnapshot = (0, creds_js_1.snapshotCredentials)(provisional);
        this.host.setCreds(provisional);
        let response;
        try {
            response = await this.port.query((0, exports.buildPairingCompanionHelloNode)({ phone, code, ephemeralPublicKey: provisionalSnapshot.pairingEphemeralKeyPair?.publicKey ?? ephemeral.publicKey }), this.timeoutMs);
        }
        catch (err) {
            await this.rollbackUnlessRegistered(snapshot, code);
            // A thrown error carrying stanza attrs goes through the same
            // classifier as a returned error node (D-1484-A).
            const classified = (0, exports.classifyNodeError)(err);
            if (classified) {
                throw classified;
            }
            throw err;
        }
        if (this.registrationIntervened(code)) {
            // A QR pairing completed while the companion-hello query
            // was in flight (HB-819): the live credentials are the
            // server-issued registered ones. The provisional set this
            // request staged must not be saved over them, no pending
            // state may be created, and there is nothing of this
            // request's to roll back — refuse the request as-is.
            throw new PairingConflictError('this client is already registered; a pairing code cannot be requested', { reason: 'registered' });
        }
        if (this.requestCancelled) {
            // Cancelled while the companion-hello query was in flight
            // (HB-677): the server answered, but the host already
            // cancelled — roll the provisional credentials back and
            // refuse the request instead of creating a pending pairing
            // the host believes is dead.
            await this.rollbackUnlessRegistered(snapshot, code);
            throw new errors_js_1.SessionError('pairing-cancelled', 'the pairing-code request was cancelled while it was in flight');
        }
        const classified = (0, exports.classifyNodeError)(response);
        if (classified) {
            // Rate-limited or otherwise refused: provisional credentials
            // are rolled back and the error surfaces as-is — this layer
            // never auto-retries a pairing-code request.
            await this.rollbackUnlessRegistered(snapshot, code);
            throw classified;
        }
        const ref = (0, exports.extractPairingReference)(response);
        if (!ref) {
            await this.rollbackUnlessRegistered(snapshot, code);
            throw new errors_js_1.SessionError('pairing-no-ref', 'the companion-hello response carried no usable pairing reference');
        }
        // HB-676 addendum 10: a clock failure at this exact point
        // used to strand the provisional credentials — they were
        // staged in the host before the companion-hello query, and
        // the raw throw left them in memory with no pending record,
        // no expiry timer and no rollback. Roll back like every
        // other pre-pending failure and surface the structured
        // clock error.
        let generatedAt;
        try {
            generatedAt = this.nowOrThrow();
        }
        catch (error) {
            await this.rollbackUnlessRegistered(snapshot, code);
            throw error;
        }
        const withRef = (0, creds_js_1.snapshotCredentials)(provisionalSnapshot);
        withRef.pairingCodeRef = Buffer.from(ref);
        withRef.pairingCodeGeneratedAt = generatedAt;
        this.host.setCreds(withRef);
        try {
            await this.saveCredsBounded((0, creds_js_1.snapshotCredentials)(withRef));
        }
        catch (err) {
            await this.rollbackUnlessRegistered(snapshot, code);
            throw new errors_js_1.SessionError('creds-save-failed', `provisional pairing credentials could not be persisted: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (this.registrationIntervened(code)) {
            // Registration intervened while the provisional
            // credentials were being persisted (HB-819): the save
            // above may have landed over the registered set in the
            // store, so persist the live (registered) credentials
            // back before refusing — and never create the pending
            // state for a pairing that has already completed.
            const live = this.host.getCreds();
            if (live) {
                try {
                    await this.saveCredsBounded((0, creds_js_1.snapshotCredentials)(live));
                }
                catch {
                    // The refusal below stands either way; the store
                    // repair is best-effort.
                }
            }
            throw new PairingConflictError('this client is already registered; a pairing code cannot be requested', { reason: 'registered' });
        }
        if (this.requestCancelled) {
            // Cancelled while the provisional credentials were being
            // persisted (HB-677): the last await before the pending
            // state exists, so this is the final gate — never create
            // the pending state for a cancelled request.
            await this.rollbackUnlessRegistered(snapshot, code);
            throw new errors_js_1.SessionError('pairing-cancelled', 'the pairing-code request was cancelled while it was in flight');
        }
        const pending = {
            phone,
            code,
            ref: Buffer.from(ref),
            generatedAt,
            snapshot,
            timer: undefined,
            finishAttempts: 0,
            finishInFlight: undefined,
            lastFinishError: undefined,
            cancelled: false
        };
        pending.timer = this.setTimer(() => {
            void this.expirePending(pending).catch(() => {
                // Expiry is timer-driven housekeeping: expirePending
                // guards each of its own steps (HB-841), and this
                // catch is the final guarantee that nothing escapes
                // the timer callback as an unhandled rejection.
            });
        }, this.timeoutMs);
        this.pending = pending;
        return code;
    }
    /** Cancel the pending pairing-code request, rolling the provisional credentials back from the snapshot. Returns false when nothing was pending. */
    async cancelPairingCode() {
        if (this.requestInFlight) {
            // The request has not produced a pending state yet
            // (HB-677): there is nothing to roll back at this moment,
            // but the cancellation is real — flag it, and the
            // in-flight request rolls back and refuses with
            // 'session/pairing-cancelled' when the server answers,
            // instead of completing a pairing the host cancelled.
            this.requestCancelled = true;
            return true;
        }
        const pending = this.pending;
        if (!pending) {
            return false;
        }
        this.clearPending(pending);
        await this.rollbackUnlessRegistered(pending.snapshot, pending.code);
        return true;
    }
    /** Pairing completed through the normal completion path: the pending state ends without rollback. */
    markPairingCompleted() {
        if (this.pending) {
            this.clearPending(this.pending);
        }
    }
    /**
     * Client shutdown: a still-pending pairing is cancelled with
     * rollback, and its timer is cleared. A request still IN FLIGHT is
     * awaited until its own rollback settles (HB-731 / HB-677 add. 2):
     * flagging the cancellation and returning at once would let the
     * rollback save land after shutdown — and overwrite whatever a
     * successor client already stored in a shared store. The request's
     * rejection is its caller's to observe; dispose only waits for the
     * rollback inside it to finish.
     */
    async dispose() {
        this.closed = true;
        await this.cancelPairingCode();
        const inFlight = this.inFlightRequest;
        if (inFlight) {
            await inFlight.catch(() => {
                // The request's failure (including the cancellation
                // rejection) belongs to its caller; dispose waits only
                // for the rollback to land.
            });
        }
        // HB-948 (+ add. 1): the waits above only join the RACE
        // promises — a save that already lost its timeout race, and
        // the fire-and-forget repair save it triggers, have no race
        // promise left to await, yet their underlying store writes
        // are still in flight and would land after dispose()
        // returns, over whatever a successor stored meanwhile.
        // Await the underlying saves themselves to quiescence.
        // `closed` is already set, so a late settlement cannot
        // spawn a fresh repair save while this loop runs. The
        // wait is bounded by the same store budget the saves
        // themselves race (saveTimeoutMs): a store that never
        // answers must not park dispose() forever.
        if (this.savesInFlight.size > 0) {
            let boundTimer;
            const bound = new Promise((resolve) => {
                boundTimer = setTimeout(resolve, this.saveTimeoutMs);
                boundTimer.unref?.();
            });
            const quiescence = (async () => {
                while (this.savesInFlight.size > 0) {
                    await Promise.allSettled([...this.savesInFlight]);
                }
            })();
            try {
                // Whichever side loses keeps the race's handlers:
                // the quiescence loop can only settle, never reject.
                await Promise.race([quiescence, bound]);
            }
            finally {
                if (boundTimer !== undefined) {
                    clearTimeout(boundTimer);
                }
            }
        }
    }
    /**
     * Route one incoming stanza through the companion handler. Recorded
     * facts: only stage `primary_hello` triggers a `companion_finish`;
     * the ref is validated and the ref actually sent is the one stored
     * from the companion-hello response — never the notification echo;
     * at most 3 finish attempts; concurrent triggers are deduplicated
     * while a finish is in flight; the finish runs in the background so
     * the caller (the notification route, and its ACK) is never blocked
     * by it; and `registered` is NOT set here — registration waits for
     * the pair-success completion path.
     *
     * Returns true when a finish was started.
     */
    handleLinkCodeNotification(node) {
        const linkNode = findDescendant(node, 'link_code_companion_reg');
        if (!linkNode || linkNode.attrs?.['stage'] !== 'primary_hello') {
            return false;
        }
        const pending = this.pending;
        if (!pending || pending.finishInFlight || pending.finishAttempts >= exports.MAX_COMPANION_FINISH_ATTEMPTS) {
            return false;
        }
        const echoedRef = (0, exports.extractPairingReference)(linkNode);
        if (!echoedRef) {
            // A primary_hello carrying no ref has nothing to validate
            // (HB-648 / SCAN-S4): falling back to the stored ref would
            // validate it against itself — vacuously true — and burn
            // one of the three companion-finish attempts on a
            // notification that never proved it belongs to this
            // pairing. Ref-less notifications are ignored; the finish
            // budget is spent only on a notification echoing a ref.
            return false;
        }
        if (!(0, exports.isValidPairingRef)(echoedRef, pending.ref, pending.generatedAt, this.nowForNotification())) {
            return false;
        }
        pending.finishAttempts += 1;
        const finishNode = (0, exports.buildCompanionFinishNode)(pending.ref);
        const flight = Promise.resolve()
            .then(() => {
            // The pending state may have ended while this flight
            // was queued (cancel, expiry, completion — HB-677
            // add. 1): a cancelled pairing must not send its
            // finish node after the host was told it is cancelled.
            if (pending.cancelled) {
                return;
            }
            this.port.sendNode(finishNode);
        })
            .catch((err) => {
            // Background by design: a failed finish is recorded on
            // the pending state, never thrown into the receive loop
            // and never left as an orphan rejection.
            pending.lastFinishError = err instanceof Error ? err.message : String(err);
        })
            .finally(() => {
            if (pending.finishInFlight === flight) {
                pending.finishInFlight = undefined;
            }
        });
        pending.finishInFlight = flight;
        return true;
    }
    async expirePending(pending) {
        if (this.pending !== pending) {
            return;
        }
        // The registration probe runs BEFORE the pending state is
        // cleared (HB-841): it used to run after clearPending, so a
        // host callback that threw during expiry (the probe itself,
        // or the injected clearTimer inside clearPending) left the
        // provisional credentials stranded — pending gone, rollback
        // never run — and escaped the timer as an unhandled
        // rejection. A throwing probe cannot prove a registration
        // intervened, so the rollback below still runs.
        let registered = false;
        try {
            registered = this.host.isRegistered();
        }
        catch {
            registered = false;
        }
        try {
            this.clearPending(pending);
        }
        catch {
            // A throwing injected clearTimer must not strand the
            // pending state either: finish the detach by hand.
            pending.cancelled = true;
            pending.timer = undefined;
            if (this.pending === pending) {
                this.pending = undefined;
            }
        }
        if (registered) {
            // A completion is already in place (HB-750 add. 2): the
            // current credentials carry a server-issued `me` with no
            // provisional markers, so the pending state is simply over
            // — rolling back to the pre-request snapshot here would
            // strip a live registration out from under the machine.
            return;
        }
        await this.rollbackTo(pending.snapshot);
        // HB-819 add. 1: same post-save re-check as
        // rollbackUnlessRegistered — a registration that landed
        // during the rollback save (its own save landing first)
        // was overwritten by it; repair the store with the live
        // registered set. This path's probe is the host's
        // isRegistered(), re-read here for the same reason.
        let registeredAfter = false;
        try {
            registeredAfter = this.host.isRegistered();
        }
        catch {
            registeredAfter = false;
        }
        if (registeredAfter || this.registrationIntervened(pending.code)) {
            await this.repairStoreWithLiveCreds();
        }
    }
    clearPending(pending) {
        // Any finish flight already launched for this pending state is
        // cancelled with it (HB-677 add. 1): the flight checks this
        // flag before it sends.
        pending.cancelled = true;
        if (pending.timer !== undefined) {
            this.clearTimer(pending.timer);
            pending.timer = undefined;
        }
        if (this.pending === pending) {
            this.pending = undefined;
        }
    }
    /**
     * Race one credential-save against the save timeout (HB-685
     * facet P3): a host saveCreds that never settles must not wedge
     * the pairing path — cancel/dispose/end all await rollbackTo,
     * and the provisional persist awaits the save directly. On
     * timeout the save fails with a structured error; the timer is
     * owned here via the injected timers and always cleared, so a
     * late settlement can never surface as an orphan rejection.
     */
    async saveCredsBounded(creds) {
        // HB-924 add. 1: a save that loses the timeout race keeps
        // writing in the background — when it finally lands, the
        // store can hold credentials the host has already moved
        // past (a QR registration that intervened, or a registered
        // set saved after a timed-out rollback). The race itself
        // is unchanged, so a never-settling save still fails its
        // caller at the bound instead of wedging the path; but a
        // save that settles AFTER its race timed out triggers a
        // best-effort repair: the host's CURRENT credentials are
        // persisted again, so the store converges back to memory
        // (the HB-819 add. 1 repair pattern). The repair never
        // runs once this manager is disposed — a successor owns
        // the shared store by then (HB-731 add. 1).
        const snapshot = (0, creds_js_1.snapshotCredentials)(creds);
        // HB-958: the underlying save starts only after the previous
        // save's underlying write has settled, so store writes land
        // in the order they were issued (the pairing-window chain
        // pattern, HB-732) — a slow expiry rollback can no longer
        // land after a newer provisional save. The timeout race
        // below is unchanged: it bounds the CALLER's wait from the
        // moment the save is issued, not the write's landing.
        const underlying = this.saveChain.then(() => this.host.saveCreds(snapshot));
        // HB-949 add. 1: bound each chain link by the save budget,
        // mirroring runPairingWindowWrite — one never-settling save
        // used to park every later save (rollback and provisional
        // alike) behind it for the life of the manager, even though
        // the caller race below had already timed out. The chain
        // advances at the bound; a late landing is handled by the
        // HB-924 repair below.
        let chainTimer;
        const chainBound = new Promise((resolve) => {
            // HB-676 addendum 35: a throwing injected setTimer used to
            // reject this promise, poisoning saveChain (documented
            // never-rejecting) with an orphan rejection — every later
            // save, the rollback included, then never reached the host.
            // A broken timer degrades the chain bound to immediate;
            // serialization through `underlying` still orders writes.
            try {
                chainTimer = this.setTimer(resolve, this.saveTimeoutMs);
            }
            catch {
                resolve();
            }
        });
        this.saveChain = Promise.race([
            underlying.catch(() => {
                // The chain only serializes; a failed save surfaces to
                // its own caller through the race below, never here.
            }),
            chainBound
        ]).then(() => {
            if (chainTimer !== undefined) {
                try {
                    this.clearTimer(chainTimer);
                }
                catch {
                    // A throwing injected clearTimer must not reject
                    // the chain (HB-841): the link has already settled.
                }
            }
        });
        this.savesInFlight.add(underlying);
        let timedOut = false;
        underlying.then(() => {
            this.savesInFlight.delete(underlying);
            if (timedOut) {
                this.repairStoreAfterLateSave(snapshot);
            }
        }, () => {
            this.savesInFlight.delete(underlying);
            // A rejected save lands nothing; the race below
            // surfaces the failure to this save's caller.
        });
        let timer;
        try {
            await Promise.race([
                underlying,
                new Promise((_resolve, reject) => {
                    // HB-676 addendum 35: same broken-timer guard on the
                    // caller race — a raw host throw must not escape as
                    // the save's failure shape.
                    try {
                        timer = this.setTimer(() => {
                            timedOut = true;
                            reject(new errors_js_1.SessionError('creds-save-timeout', `the credential store did not answer "saveCreds" within ${this.saveTimeoutMs}ms`, { operation: 'saveCreds', timeoutMs: this.saveTimeoutMs }));
                        }, this.saveTimeoutMs);
                    }
                    catch {
                        reject(new errors_js_1.SessionError('creds-save-failed', 'the injected save timer threw before the credential save could be bounded', {
                            operation: 'saveCreds'
                        }));
                    }
                })
            ]);
        }
        finally {
            if (timer !== undefined) {
                this.clearTimer(timer);
            }
        }
    }
    /**
     * HB-924 add. 1 repair: a timed-out save landed late.
     * Re-persist the host's live credentials so the store matches
     * memory again. Skipped when this manager is disposed, when
     * the host has no credentials, when the late write already
     * carries the live identity, and when this exact live object
     * was already the subject of a repair — the last guard keeps
     * a permanently stalling store from spinning an endless
     * repair chain.
     */
    repairStoreAfterLateSave(lateSnapshot) {
        if (this.closed) {
            return;
        }
        const live = this.host.getCreds();
        if (live === undefined || live === this.lastSaveRepair || sameCredsIdentity(live, lateSnapshot)) {
            return;
        }
        this.lastSaveRepair = live;
        void this.saveCredsBounded(live).catch(() => {
            // Best-effort repair: a failed repair leaves the
            // store divergence to the next save.
        });
    }
    /**
     * Roll back to the pre-request snapshot UNLESS a registration
     * has intervened since the request started (HB-819): a QR
     * pairing that completed while this request was in flight
     * replaced the credentials with server-issued ones, and
     * restoring the snapshot over them — in memory or in the
     * store — would strip a live registration. Mirrors the guard
     * expirePending carries (HB-750 add. 2). A throwing probe is
     * NOT swallowed here: at the request's own failure gates the
     * caller must see its failure, and an unproven registration
     * means the rollback is owed.
     */
    async rollbackUnlessRegistered(snapshot, stagedCode) {
        if (this.registrationIntervened(stagedCode)) {
            return;
        }
        await this.rollbackTo(snapshot);
        // HB-819 add. 1: the probe above ran BEFORE the rollback
        // save — a registration that landed DURING that save was
        // overwritten by it (the rollback's save landed last), so
        // the store diverged from the live registered credentials
        // in memory. Re-check after the save lands and repair the
        // store with the live set, mirroring the post-save gate on
        // the success path.
        if (this.registrationIntervened(stagedCode)) {
            await this.repairStoreWithLiveCreds();
        }
    }
    /** Persist the live credentials back over a store a racing save overwrote; best-effort (HB-819 add. 1). */
    async repairStoreWithLiveCreds() {
        const live = this.host.getCreds();
        if (live) {
            try {
                await this.saveCredsBounded((0, creds_js_1.snapshotCredentials)(live));
            }
            catch {
                // The repair is best-effort; the caller's outcome stands.
            }
        }
    }
    /**
     * Did a registration replace the credentials this request
     * staged, while the request was awaiting something (HB-819)?
     * The evidence is the request's own staging record, NOT the
     * host's isRegistered(): a host may answer that from a bare
     * `me !== undefined` check, and the staged provisional set
     * carries a `me` of its own — so a naive host reports
     * "registered" for the very credentials this request just
     * staged, and an isRegistered()-based gate would refuse every
     * request for such a host (the fixr2 HB-611-addendum rig
     * caught exactly this). An intervening registration replaces
     * the whole creds object, markers included — so the live set
     * is foreign exactly when it no longer carries this request's
     * pairing code AND it looks registered (a `me` with no
     * provisional marker beside it). Anything else — the staged
     * set intact, or no live creds at all — is not an
     * intervention, and the request proceeds / rolls back as
     * before.
     */
    registrationIntervened(stagedCode) {
        const live = this.host.getCreds();
        return (live !== undefined &&
            live.pairingCode !== stagedCode &&
            live.me !== undefined &&
            !(0, exports.hasProvisionalPairingMarkers)(live));
    }
    /**
     * Rollback is always a whole-snapshot restore (invariant B): the
     * in-memory creds are replaced by the snapshot and the snapshot is
     * persisted again. A persistence failure during rollback is
     * swallowed — rollback runs from expiry/cancel/shutdown paths that
     * must not throw into timers or close handling; the in-memory
     * restore has already happened. A never-settling save is bounded
     * by saveCredsBounded, so rollback itself always settles (HB-685
     * P3): its timeout failure is swallowed exactly like any other
     * persistence failure.
     */
    async rollbackTo(snapshot) {
        this.host.setCreds(snapshot ? (0, creds_js_1.snapshotCredentials)(snapshot) : undefined);
        if (snapshot) {
            try {
                await this.saveCredsBounded((0, creds_js_1.snapshotCredentials)(snapshot));
            }
            catch {
                // See the note above: in-memory state is already restored.
            }
        }
    }
}
exports.PairingCodeManager = PairingCodeManager;
//# sourceMappingURL=pairing-code.js.map