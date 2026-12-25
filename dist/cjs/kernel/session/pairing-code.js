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
const safe_render_js_1 = require("../safe-render.js");
const thenable_js_1 = require("../thenable.js");
const creds_js_1 = require("./creds.js");
const crypto_js_1 = require("./crypto.js");
const typedArrayByteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array).prototype, 'byteLength')?.get;
// HB-1004 addendum 149: the intrinsic getter throws a raw
// TypeError on a Proxy-wrapped view (incompatible receiver).
// An unmeasurable view reports -1 — a length no exact-length
// gate accepts — so callers refuse it through their own
// structured paths instead of leaking the raw throw.
const intrinsicByteLength = (bytes) => {
    try {
        return typedArrayByteLength ? typedArrayByteLength.call(bytes) : bytes.byteLength;
    }
    catch {
        return -1;
    }
};
// HB-1004 addendum 302: the intrinsic subarray still builds
// its result through Symbol.species — a subclass whose
// species fabricates another buffer silently substituted
// foreign bytes for the measured ref/ephemeral view.
// Allocate and copy per index instead (the creds copyBytes
// shape): no species is ever consulted.
const copyBytesOwned = (bytes) => {
    const length = intrinsicByteLength(bytes);
    const out = Buffer.alloc(length);
    for (let index = 0; index < length; index += 1) {
        out[index] = bytes[index];
    }
    return out;
};
// HB-1004 addendum 219: shape probes must survive a revoked
// Proxy — `Array.isArray` and `instanceof` run the proxy's
// getPrototypeOf trap, which throws a raw TypeError once the
// proxy is revoked. A value that cannot answer its own shape
// is simply not that shape: false here lets every site's
// structured refusal (or the extractor's shapeless verdict)
// speak instead of the raw throw.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
// HB-1015 addenda 86/87 + HB-676 addenda 205/219
// (fix1986/1987/1988/2008): a host/port ack is lawful
// only as void or a non-array object (a driver-style
// result record). Every primitive or array ack —
// false/null, but equally 0, '', 'ERR', true, NaN, a
// symbol, a function, [] — is a definitive refusal:
// the callee answered without performing the write,
// gate charge, or send it was asked for, so the ack
// takes the same path a false/null refusal already
// took at each site instead of resolving as success.
// fix2102 (HB-1015 addendum 106): a result record carrying
// acknowledged:false or a non-empty error field is the same
// definitive refusal in record form — it used to read as a
// stored creds set/save, so a pairing code issued over
// provisional credentials that never landed. Only those
// definitive fields judge; no per-dialect count is guessed.
// A throwing field getter proves nothing and is guarded.
const isDefinitiveRefusalRecord = (ack) => {
    try {
        const record = ack;
        if (record['acknowledged'] === false) {
            return true;
        }
        const error = record['error'];
        if (error === undefined || error === null || error === false || error === '') {
            return false;
        }
        if (typeof error === 'object') {
            return !(Array.isArray(error) && error.length === 0);
        }
        return error !== 0;
    }
    catch {
        return false;
    }
};
const isRefusedAck = (ack) => ack !== undefined &&
    (typeof ack !== 'object' || ack === null || isArrayValue(ack) || isDefinitiveRefusalRecord(ack));
// fix2317 (HB-945 addendum 7): the same definitive fields
// riding on otherwise lawful material — the port/host method
// functions and the now/setTimer/clearTimer functions — state
// that material failed, so it must never become the manager's
// foundation. This is the isDefinitiveRefusalRecord field
// judgement above (acknowledged false, or a non-empty
// error/errors; this file's legacy error: 0 / [] no-data
// reading stays lawful) applied to callables, which the ack
// predicate refuses wholesale. A throwing field getter
// proves nothing and is guarded.
const hasDefinitiveFields = (value) => {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
        return false;
    }
    try {
        const record = value;
        if (record.acknowledged === false) {
            return true;
        }
        const error = record.error;
        if (error !== undefined &&
            error !== null &&
            error !== false &&
            error !== '' &&
            error !== 0 &&
            !(isArrayValue(error) && error.length === 0)) {
            return true;
        }
        const errors = record.errors;
        return (errors !== undefined &&
            errors !== null &&
            errors !== false &&
            errors !== '' &&
            errors !== 0 &&
            !(isArrayValue(errors) && errors.length === 0));
    }
    catch {
        return false;
    }
};
// fix2579-fix2581 (batch 3.1.9): a lawful answer inside a
// Promise carrying a definitive refusal field on the
// Promise object itself declared that call failed beside
// its lawful settlement — every slot below judged the
// settled value, never the carrier. Only a thenable
// carrier judges here: a plain (non-thenable) answer is
// the settled value itself and keeps its downstream
// verdict, and a throwing then getter beside a definitive
// field reads as the refusal. The judgement is captured
// before adoption; the adopted settlement is swallowed
// wherever the verdict leaves before it lands, so a late
// rejection never orphans.
const isDefinitiveThenableAnswer = (value) => {
    if (!hasDefinitiveFields(value)) {
        return false;
    }
    try {
        return typeof value.then === 'function';
    }
    catch {
        return true;
    }
};
const isByteArray = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
const isErrorValue = (value) => {
    try {
        return value instanceof Error;
    }
    catch {
        return false;
    }
};
const isSessionError = (value) => {
    try {
        return value instanceof errors_js_1.SessionError;
    }
    catch {
        return false;
    }
};
const isKernelError = (value) => {
    try {
        return value instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 250: `typeof` alone answers 'function' for a
// revoked callable Proxy, yet every call on it throws — a dead
// port/host method was accepted at construction and died
// silently at first use. A function that cannot answer its own
// prototype is not callable in any usable sense.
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
// HB-1004 addenda 134/141: read one host-supplied value, converting
// a throwing getter into the structured refusal for that boundary.
const hostRead = (read, code, message) => {
    try {
        return read();
    }
    catch (error) {
        if (isSessionError(error)) {
            throw error;
        }
        throw new errors_js_1.SessionError(code, message);
    }
};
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
/**
 * fix1342/fix1343 reconciliation: the monotonic deadline
 * governs the cooldown and the ref age, but a wall
 * reading landing just past a deadline is observed
 * passage (a host clock advanced by its owner, a check
 * running late), while a wall reading landing far past
 * it with monotonic time still inside the span is a
 * clock correction. The wall reading expires the span
 * only inside this overshoot; beyond it monotonic time
 * decides, so a correction neither kills a cooldown
 * into hammering nor refuses a live ref.
 */
const CLOCK_CORRECTION_OVERSHOOT_MS = 30_000;
/** HB-974 addendum 21: epoch-millisecond ceiling (year 2100) for ref timestamps. */
const MAX_EPOCH_MS = 4_102_444_800_000;
const MAX_PAIRING_REF_BYTES = 4096;
/** HB-948 addendum 9: newest in-flight saves kept under repair tracking; older ones release their snapshot (see savesInFlight). */
const MAX_TRACKED_SAVES = 8;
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
    // HB-906 addendum 1: the case fold is ASCII a-z only.
    // String.prototype.toUpperCase folds Unicode lookalikes
    // onto alphabet letters (U+017F long-s folds to S), so a
    // code spelled with them passed here verbatim while the
    // server's Crockford decoding reads ASCII bytes only —
    // pairing then failed opaquely instead of refusing the
    // code up front. Any non-ASCII character is simply not
    // in the alphabet.
    const inAlphabet = (ch) => {
        const folded = ch >= 'a' && ch <= 'z' ? String.fromCharCode(ch.charCodeAt(0) - 32) : ch;
        return CODE_ALPHABET.includes(folded);
    };
    if (typeof input !== 'string' ||
        input.length !== exports.PAIRING_CODE_LENGTH ||
        ![...input].every(inAlphabet)) {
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
const refToBuffer = (ref) => {
    if (ref === undefined) {
        return undefined;
    }
    // fix2213 (HB-945 addendum 5): ref bytes carrying a
    // definitive refusal record (acknowledged:false or a
    // non-empty error) are not a ref — the read that
    // produced them was refused, so they must not validate
    // or compare equal to a lawful ref.
    if (typeof ref !== 'string' && isDefinitiveRefusalRecord(ref)) {
        return undefined;
    }
    // HB-982 addendum 15: judge the length before copying/encoding —
    // a string's UTF-8 byte length is never below its character
    // count, so an over-cap character count is already over cap.
    if (typeof ref === 'string') {
        // HB-1018 addendum 59: Buffer.from(..., 'utf8') mangles a
        // lone surrogate to the U+FFFD bytes, so a ref carrying
        // one compared EQUAL to the ref carrying U+FFFD itself —
        // two different refs collided. A lone-surrogate string
        // is not a ref.
        if (ref.length === 0 || ref.length > MAX_PAIRING_REF_BYTES || (0, safe_render_js_1.hasLoneSurrogate)(ref)) {
            return undefined;
        }
    }
    else if (intrinsicByteLength(ref) <= 0 || intrinsicByteLength(ref) > MAX_PAIRING_REF_BYTES) {
        // HB-1004 addendum 83: judge the intrinsic byte length —
        // a shadowed byteLength claim (999999 over 4 real bytes)
        // rejected a legitimate ref as over-cap.
        return undefined;
    }
    const bytes = typeof ref === 'string' ? Buffer.from(ref, 'utf8') : copyBytesOwned(ref);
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
    // HB-974 addendum 21: both timestamps take the epoch
    // domain — a fractional generatedAt/nowMs used to
    // validate a ref against a window measured in times
    // that are not epoch milliseconds at all.
    if (!Number.isSafeInteger(generatedAt) ||
        generatedAt < 0 ||
        generatedAt > MAX_EPOCH_MS ||
        !Number.isSafeInteger(nowMs) ||
        nowMs < 0 ||
        nowMs > MAX_EPOCH_MS) {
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
    // fix2213 (HB-945 addendum 5): a lawful input beside a
    // definitive refusal record (acknowledged:false or a
    // non-empty error) is a refused input — it must not
    // compose a companion-hello stanza. The refusal takes
    // the builder's head verdict, like a shapeless input.
    if (input && typeof input === 'object' && !isArrayValue(input) && isDefinitiveRefusalRecord(input)) {
        throw new errors_js_1.SessionError('bad-pairing-phone', 'a pairing companion-hello input carries a definitive refusal record');
    }
    // HB-1018 addendum 7: snapshot each field once and refuse a
    // whitespace-only (or whitespace-bearing) phone/code — both used
    // to ride into the stanza verbatim. The manager only ever passes
    // a normalized phone and an alphabet code, so no legitimate
    // caller carries whitespace here.
    // HB-982 addendum 34: the builder applies the same domains as
    // the pairing entry points — a direct caller could stamp a
    // 100,000-character or non-digit phone and an off-alphabet
    // code verbatim, values normalizePairingPhone and
    // validatePairingCustomCode both refuse. Route through them
    // so the stanza only ever carries the normalized forms.
    const phoneInput = hostRead(() => (input && typeof input === 'object' && !isArrayValue(input) ? input.phone : undefined), 'bad-pairing-phone', 'a pairing phone number could not be read (an accessor threw)');
    const codeInput = hostRead(() => (input && typeof input === 'object' && !isArrayValue(input) ? input.code : undefined), 'bad-pairing-code', 'a pairing code could not be read (an accessor threw)');
    const ephemeralPublicKey = hostRead(() => (input && typeof input === 'object' && !isArrayValue(input) ? input.ephemeralPublicKey : undefined), 'bad-pairing-ephemeral', 'a pairing ephemeral public key could not be read (an accessor threw)');
    const phone = (0, exports.normalizePairingPhone)(phoneInput);
    const code = (0, exports.validatePairingCustomCode)(codeInput);
    // HB-1004 addendum 72: judge the intrinsic view length, not a
    // shadowable own `length` — a 1-byte view claiming 32 used to
    // pass and Buffer.from copied bytes from outside it.
    // fix2213: ephemeral bytes carrying a definitive
    // refusal record are refused with the ephemeral
    // verdict, however lawful their length and point are.
    if (!isByteArray(ephemeralPublicKey) || intrinsicByteLength(ephemeralPublicKey) !== 32 || isDefinitiveRefusalRecord(ephemeralPublicKey)) {
        throw new errors_js_1.SessionError('bad-pairing-ephemeral', 'a pairing ephemeral public key must be a 32-byte Uint8Array');
    }
    // fix2069 (HB-945 addendum 4): shape is not point validity —
    // an all-zero, low-order (u=1) or non-canonical (0xff..)
    // ephemeral composed into a companion-hello stanza the
    // server cannot use, burning a pairing attempt on an opaque
    // failure. Judge the owned copy: canonical u (below
    // p = 2^255-19, top bit clear), then a DH probe through
    // the kernel primitive, whose blacklist + low-order
    // rejection is the tree's one point verdict. The judged
    // copy is the copy that ships.
    const ephemeralCopy = copyBytesOwned(ephemeralPublicKey);
    const top = ephemeralCopy[31];
    let canonical = top <= 0x7f;
    if (canonical && top === 0x7f) {
        canonical = false;
        for (let index = 30; index >= 1; index -= 1) {
            if (ephemeralCopy[index] < 0xff) {
                canonical = true;
                break;
            }
        }
        if (!canonical) {
            canonical = ephemeralCopy[0] < 0xed;
        }
    }
    if (!canonical) {
        throw new errors_js_1.SessionError('bad-pairing-ephemeral', 'a pairing ephemeral public key must be a canonical curve point');
    }
    try {
        const shared = (0, crypto_js_1.x25519SharedSecret)((0, crypto_js_1.generateX25519KeyPair)(), ephemeralCopy);
        if (shared.every((byte) => byte === 0)) {
            throw new errors_js_1.SessionError('bad-pairing-ephemeral', 'a pairing ephemeral public key must not be a low-order curve point');
        }
    }
    catch (error) {
        if (error instanceof errors_js_1.SessionError && error.code === 'session/bad-pairing-ephemeral') {
            throw error;
        }
        throw new errors_js_1.SessionError('bad-pairing-ephemeral', 'a pairing ephemeral public key must not be a low-order curve point');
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
                    { tag: 'ephemeral', attrs: {}, content: ephemeralCopy }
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
    // HB-1004 addendum 149: a getter that THROWS on the first
    // read escaped raw from extractPairingReference and from
    // classifyNodeError (whose contract is no-error-shape →
    // undefined). An unreadable node snapshots as shapeless:
    // no tag, no content, nothing extractable, nothing
    // classifiable.
    let snapshot;
    try {
        snapshot = { tag: node.tag, content: node.content };
    }
    catch {
        snapshot = { tag: undefined, content: undefined };
    }
    snapshots?.set(node, snapshot);
    return snapshot;
};
// HB-982 addendum 22: walk children lazily and stop at the first
// match — materializing (and tag-reading) every child up front made
// a ref/error search pay for the whole sibling list even when the
// wanted child sat first.
// HB-1004 addendum 253: the entries themselves are copied once,
// index by index under a guard — returning the live content
// array left every walk reading host indices raw, so a Proxy
// array whose get trap threw on '0' escaped classifyNodeError
// and extractPairingReference as a bare Error, breaking the
// classifier's unreadable-shape-means-undefined contract. An
// unreadable index is skipped (the snapshotNode verdict of
// addendum 149, one level down); the copy is capped at the
// decoder's own node ceiling so a lying length cannot make
// the copy itself the denial of service. Tag reads stay lazy:
// the copy moves references, it never inspects them.
const MAX_CHILD_ENTRIES = 100_000;
const childEntriesOf = (node, snapshots) => {
    if (!node || typeof node !== 'object') {
        return [];
    }
    const content = snapshotNode(node, snapshots).content;
    if (!isArrayValue(content)) {
        return [];
    }
    let length;
    try {
        length = content.length;
    }
    catch {
        return [];
    }
    if (!Number.isSafeInteger(length) || length < 0) {
        return [];
    }
    const bounded = Math.min(length, MAX_CHILD_ENTRIES);
    const entries = [];
    for (let index = 0; index < bounded; index += 1) {
        try {
            entries.push(content[index]);
        }
        catch {
            // Unreadable entry: skipped, never thrown.
        }
    }
    return entries;
};
const isChildNode = (entry, snapshots) => typeof entry === 'object' && entry !== null && typeof snapshotNode(entry, snapshots).tag === 'string';
const findChildOfTag = (node, tag, snapshots) => {
    for (const entry of childEntriesOf(node, snapshots)) {
        if (isChildNode(entry, snapshots) && snapshotNode(entry, snapshots).tag === tag) {
            return entry;
        }
    }
    return undefined;
};
// HB-1004 addendum 199: the node walks below are iterative
// with a depth cap and a visited set. Wire-decoded nodes are
// acyclic and depth-capped by the decoder (MAX_NODE_DEPTH),
// but these walks also serve public surfaces that accept
// host-built nodes verbatim — a cyclic node or one nested
// 200.000 levels deep used to blow the stack with a raw
// RangeError carrying no code. Past the cap (or on a revisit)
// the walk simply finds nothing, the same verdict as an
// absent node.
const MAX_PAIRING_NODE_DEPTH = 512;
/**
 * HB-1032 addendum 3: every descendant carrying the tag,
 * in pre-order, children in document order (an explicit
 * stack, children pushed in reverse). The
 * companion-hello handler needs any-match semantics over
 * the link nodes — the first-match walk this replaces let
 * a non-primary first node (a companion_hello echo) mask
 * a valid primary_hello behind it, and the pairing hung
 * until the ref expired.
 */
const findDescendants = (node, tag, snapshots) => {
    if (!node || typeof node !== 'object') {
        return [];
    }
    const matches = [];
    const visited = new WeakSet();
    const stack = [{ node, depth: 0 }];
    while (stack.length > 0) {
        const current = stack.pop();
        if (current.depth > MAX_PAIRING_NODE_DEPTH || visited.has(current.node)) {
            continue;
        }
        visited.add(current.node);
        // fix2447 (HB-1032 addendum 6): a definitive node is
        // not descended into and never matches, and a
        // definitive content array falls with its children —
        // a declared-failed notification must not spend the
        // companion-finish budget.
        if (hasDefinitiveFields(current.node)) {
            continue;
        }
        if (snapshotNode(current.node, snapshots).tag === tag) {
            matches.push(current.node);
        }
        const content = snapshotNode(current.node, snapshots).content;
        const children = isArrayValue(content) && hasDefinitiveFields(content) ? [] : childEntriesOf(current.node, snapshots);
        for (let index = children.length - 1; index >= 0; index -= 1) {
            const entry = children[index];
            if (isChildNode(entry, snapshots)) {
                stack.push({ node: entry, depth: current.depth + 1 });
            }
        }
    }
    return matches;
};
const bytesOf = (node, snapshots) => {
    if (!node) {
        return undefined;
    }
    // fix2262 (HB-1015 addendum 129): a ref/link node or its
    // ref bytes carrying a definitive refusal field is a
    // fallen candidate, not a usable ref — the nested walk
    // takes the judgement fix2170 gave the top-level answer.
    // fix2447 (HB-1032 addendum 6): the judgement is the
    // full definitive-fields one (errors included), and the
    // node's attrs record takes it too.
    if (hasDefinitiveFields(node)) {
        return undefined;
    }
    let nodeAttrs;
    try {
        nodeAttrs = node.attrs;
    }
    catch {
        nodeAttrs = undefined;
    }
    if (hasDefinitiveFields(nodeAttrs)) {
        return undefined;
    }
    const content = snapshotNode(node, snapshots).content;
    if (isByteArray(content)) {
        return hasDefinitiveFields(content) ? undefined : refToBuffer(content);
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
    // HB-609 addendum 48: the first USABLE ref wins, not the
    // first ref-shaped child — an empty leading ref (or an
    // empty leading link node) used to shadow a valid ref
    // behind it and fail the request as ref-less. Every
    // link node is tried in order, every ref child within
    // it, then the link node's own bytes.
    // HB-982 addendum 22: the walk stops at the first usable
    // ref — collecting every link node first tag-read the
    // whole sibling list even when the wanted ref sat first.
    // The pre-order search below tries each link node in
    // document order (its ref children, then its own bytes)
    // and returns as soon as one yields a usable ref.
    // HB-1004 addendum 199: iterative pre-order with the
    // depth cap and visited set findDescendant carries — a
    // cyclic or over-deep host node yields no ref instead of
    // a raw RangeError. Each link node is still tried in
    // document order (its ref children, then its own bytes)
    // before the walk descends.
    if (!node || typeof node !== 'object') {
        return undefined;
    }
    // fix2262: children ride only through a lawful content
    // array — a definitive array falls with its candidates,
    // and a definitive node is not descended into at all.
    const judgedChildrenOf = (candidate) => {
        const content = snapshotNode(candidate, snapshots).content;
        if (isArrayValue(content) && hasDefinitiveFields(content)) {
            return [];
        }
        return childEntriesOf(candidate, snapshots);
    };
    const visited = new WeakSet();
    const stack = [{ node, depth: 0 }];
    while (stack.length > 0) {
        const current = stack.pop();
        if (current.depth > MAX_PAIRING_NODE_DEPTH || visited.has(current.node)) {
            continue;
        }
        visited.add(current.node);
        if (hasDefinitiveFields(current.node)) {
            continue;
        }
        if (snapshotNode(current.node, snapshots).tag === 'link_code_companion_reg') {
            for (const entry of judgedChildrenOf(current.node)) {
                if (!isChildNode(entry, snapshots) || snapshotNode(entry, snapshots).tag !== 'ref') {
                    continue;
                }
                const bytes = bytesOf(entry, snapshots);
                if (bytes !== undefined) {
                    return bytes;
                }
            }
            const own = bytesOf(current.node, snapshots);
            if (own !== undefined) {
                return own;
            }
        }
        const children = judgedChildrenOf(current.node);
        for (let index = children.length - 1; index >= 0; index -= 1) {
            const entry = children[index];
            if (isChildNode(entry, snapshots)) {
                stack.push({ node: entry, depth: current.depth + 1 });
            }
        }
    }
    return undefined;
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
    if (typeof ref === 'string' && (ref.trim().length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(ref))) {
        throw new errors_js_1.SessionError('bad-pairing-ref', 'a pairing reference must be a non-empty string without whitespace, or non-empty bytes');
    }
    const bytes = typeof ref === 'string' || isByteArray(ref) ? refToBuffer(ref) : undefined;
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
    // HB-1004 addendum 112: the classifier consumes a snapshot of
    // the four fields it reads, each read exactly once under a
    // guard. The shape check used to read `code`/`text` and the
    // classifier re-read them, so a changing getter classified
    // '429' as a plain node-error with no retryAfterMs. A field
    // whose read throws counts as absent.
    const snapshot = (attrs) => {
        const out = {};
        for (const key of ['code', 'text', 'retry_after_ms', 'retry_after']) {
            let value;
            try {
                value = attrs[key];
            }
            catch {
                continue;
            }
            if (typeof value === 'string') {
                out[key] = value;
            }
        }
        return out;
    };
    if (!input || typeof input !== 'object') {
        return undefined;
    }
    // fix2442 (HB-1015 addendum 143): a lawful stanza (or a
    // plain attrs record) carrying a definitive refusal
    // field is a failed read, not a classifiable server
    // error — the content/child/attrs layers below take
    // the same judgement, so no layer of a declared-failed
    // NACK still classifies rate-limited.
    if (hasDefinitiveFields(input)) {
        return undefined;
    }
    // A thrown Error is not an attrs record: only stanza attrs it
    // explicitly carries count — its own `code` property is a library
    // error code, never a stanza code, and must not be reclassified.
    if (isErrorValue(input)) {
        let carried;
        try {
            carried = input.attrs;
        }
        catch {
            return undefined;
        }
        return carried && typeof carried === 'object' && !hasDefinitiveFields(carried)
            ? snapshot(carried)
            : undefined;
    }
    const candidate = input;
    let tag;
    try {
        tag = candidate.tag;
    }
    catch {
        tag = undefined;
    }
    if (typeof tag === 'string') {
        // A stanza: the <error> child wins, then the stanza's own attrs.
        // HB-1004 add. 47: match on the snapshot tag childrenOf already
        // took (add. 42) — a direct entry.tag re-read let a tag getter
        // hide a real error child or fabricate one from a non-error.
        // HB-609 addendum 48: the first error child CARRYING a
        // code or text wins — an empty leading <error/> used
        // to shadow a coded one behind it and the stanza
        // classified as no error at all.
        const snapshots = new WeakMap();
        const content = snapshotNode(candidate, snapshots).content;
        const children = isArrayValue(content) && hasDefinitiveFields(content) ? [] : childEntriesOf(candidate, snapshots);
        for (const entry of children) {
            if (!isChildNode(entry, snapshots) || snapshotNode(entry, snapshots).tag !== 'error' || hasDefinitiveFields(entry)) {
                continue;
            }
            let childAttrs;
            try {
                childAttrs = entry.attrs;
            }
            catch {
                childAttrs = undefined;
            }
            if (childAttrs && typeof childAttrs === 'object' && !hasDefinitiveFields(childAttrs)) {
                const childSnapshot = snapshot(childAttrs);
                const usable = (value) => value !== undefined && value.trim().length > 0;
                if (usable(childSnapshot['code']) || usable(childSnapshot['text'])) {
                    return childSnapshot;
                }
            }
        }
        let ownAttrs;
        try {
            ownAttrs = candidate.attrs;
        }
        catch {
            return undefined;
        }
        return ownAttrs && typeof ownAttrs === 'object' && !hasDefinitiveFields(ownAttrs)
            ? snapshot(ownAttrs)
            : undefined;
    }
    let attrs;
    try {
        attrs = candidate.attrs;
    }
    catch {
        attrs = undefined;
    }
    if (attrs && typeof attrs === 'object') {
        return hasDefinitiveFields(attrs) ? undefined : snapshot(attrs);
    }
    // A plain attrs record (the classifier's documented input shape):
    // the snapshot's own code/text verdict decides, read once.
    const record = snapshot(input);
    if (record['code'] !== undefined || record['text'] !== undefined) {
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
        // HB-1018 addendum 65: the cap slice must not split a
        // surrogate pair either — a cleaned text ending in half
        // an emoji is the manufactured lone surrogate again.
        const cleaned = (0, safe_render_js_1.sliceWellFormed)(value.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, ' ').trim(), cap);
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
const hasProvisionalPairingMarkers = (creds) => {
    // HB-1004 addendum 358: a null (or otherwise
    // non-record) creds value from a JS host dereferenced
    // raw here — every sibling boundary answers a
    // structured verdict, and a value that cannot answer
    // whether it carries markers must not be read as
    // carrying none.
    if (!creds || typeof creds !== 'object' || isArrayValue(creds)) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials must be an object to judge provisional pairing markers');
    }
    // fix2378 (HB-611 addendum 4): a lawful creds record
    // carrying a definitive field is a failed read, not a
    // clean registration — answering false here read it as
    // registered. The definitive judgement is the one the
    // manager's method functions already take.
    if (hasDefinitiveFields(creds)) {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials carry a definitive refusal field');
    }
    try {
        return (creds.pairingCode !== undefined ||
            creds.pairingEphemeralKeyPair !== undefined ||
            creds.pairingCodeRef !== undefined ||
            creds.pairingCodeGeneratedAt !== undefined);
    }
    catch {
        throw new errors_js_1.SessionError('bad-credentials', 'credentials could not be read (an accessor threw)');
    }
};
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
    /** HB-721 addendum 7: the rollback a pairing reset kicked off — tracked so the next request (and dispose) waits for the reset attempt's snapshot restore instead of racing it. */
    resetRollback;
    /** The in-flight request's own promise, tracked so dispose() can await its rollback before returning (HB-731 / HB-677 add. 2). */
    inFlightRequest;
    /** HB-948 addendum 10: the running expiry pass, tracked so dispose() can join it — an untracked expiry's post-rollback repair save landed after dispose() resolved. */
    expiryInFlight;
    /** HB-721 addendum 6: monotonic ms until which a classified 429 cooldown refuses new requests locally, before any query leaves (fix1342: the deadline is performance.now()-based — a wall-clock jump must neither kill the cooldown into hammering nor stretch it past the server's retryAfter). */
    rateLimitCooldownMonoUntil = 0;
    /** Wall-clock companion of the monotonic cooldown deadline: a wall reading landing just past it is observed passage and expires the cooldown; landing far past it is a clock correction the monotonic deadline overrules (CLOCK_CORRECTION_OVERSHOOT_MS). */
    rateLimitCooldownWallUntil = 0;
    /** HB-721 addendum 8: a classified 429 whose arming clock read threw — the retryAfterMs awaiting the first answering clock read to arm the cooldown deadline. While set, the gate refuses locally (fail closed). */
    rateLimitCooldownPendingMs;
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
     *
     * HB-948 addendum 9: retention is capped. A save whose
     * host never settles used to stay tracked forever,
     * holding its full credentials snapshot (private keys
     * included) in the repair closure — repeated requests
     * against a dead store grew the set without bound, and
     * dispose() paid one save budget per retained save in
     * sequence. Only the newest saves need repair tracking
     * (the chain serializes writes, so the newest save's
     * late-settle repair is the one that converges the
     * store); past the cap the oldest tracked save is
     * released — its snapshot reference drops and its late
     * settlement repairs nothing. The map value is that
     * release.
     */
    savesInFlight = new Map();
    constructor(options) {
        if (!options || typeof options !== 'object' || isArrayValue(options)) {
            throw new errors_js_1.SessionError('bad-pairing-code-options', 'PairingCodeManager requires an options object with a port and a creds host');
        }
        // HB-729 addendum 23: a typo'd option key (`timeoutMS`)
        // used to drop silently and the manager ran on defaults
        // the host never chose. Unknown keys refuse up front;
        // the enumeration is guarded against a throwing trap.
        {
            let keys;
            try {
                keys = Object.keys(options);
            }
            catch {
                throw new errors_js_1.SessionError('bad-pairing-code-options', 'PairingCodeManager options could not be read (an accessor threw)');
            }
            const known = new Set(['port', 'host', 'timeoutMs', 'saveTimeoutMs', 'now', 'setTimer', 'clearTimer']);
            if (keys.length > 64) {
                throw new errors_js_1.SessionError('bad-pairing-code-options', 'PairingCodeManager options carry too many keys');
            }
            for (const key of keys) {
                if (!known.has(key)) {
                    throw new errors_js_1.SessionError('bad-pairing-code-options', `PairingCodeManager options received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`, { key: (0, safe_render_js_1.sliceWellFormed)(key, 512) });
                }
            }
        }
        // HB-1004 add. 35/42: read every option and method once, then
        // validate and store bound snapshots. A saveTimeoutMs getter
        // answering 5000 x3 then NaN stored NaN; port/host method
        // getters answering a function then 42 passed HB-840
        // validation and threw raw TypeErrors mid-request.
        const optFail = 'PairingCodeManager options could not be read (an accessor threw)';
        const nowOption = hostRead(() => options.now, 'bad-pairing-code-options', optFail);
        const setTimerOption = hostRead(() => options.setTimer, 'bad-pairing-code-options', optFail);
        const clearTimerOption = hostRead(() => options.clearTimer, 'bad-pairing-code-options', optFail);
        const timeoutMsOption = hostRead(() => options.timeoutMs, 'bad-pairing-code-options', optFail);
        const saveTimeoutMsOption = hostRead(() => options.saveTimeoutMs, 'bad-pairing-code-options', optFail);
        for (const [name, value] of [
            ['now', nowOption],
            ['setTimer', setTimerOption],
            ['clearTimer', clearTimerOption]
        ]) {
            // fix2317: a timer/clock function carrying a definitive
            // failure field is a function stated failed.
            if (value !== undefined && (!isLiveFunction(value) || hasDefinitiveFields(value))) {
                throw new errors_js_1.SessionError('bad-pairing-code-options', `PairingCodeManager option "${name}" must be a function when supplied`, {
                    received: typeof value
                });
            }
        }
        const port = hostRead(() => options.port, 'bad-pairing-code-options', optFail);
        const portQuery = hostRead(() => (port && typeof port === 'object' ? port.query : undefined), 'bad-pairing-code-options', optFail);
        const portSendNode = hostRead(() => (port && typeof port === 'object' ? port.sendNode : undefined), 'bad-pairing-code-options', optFail);
        if (!port ||
            typeof port !== 'object' ||
            isArrayValue(port) ||
            typeof portQuery !== 'function' ||
            !isLiveFunction(portQuery) ||
            hasDefinitiveFields(portQuery) ||
            typeof portSendNode !== 'function' ||
            !isLiveFunction(portSendNode) ||
            hasDefinitiveFields(portSendNode)) {
            throw new errors_js_1.SessionError('bad-pairing-code-options', 'PairingCodeManager requires a port with query/sendNode functions');
        }
        // fix2263 (HB-945 addendum 6): a lawful port/host beside
        // a definitive refusal field is a foundation declared
        // failed — it refuses like the error-only port.
        if (isDefinitiveRefusalRecord(port)) {
            throw new errors_js_1.SessionError('bad-pairing-code-options', 'PairingCodeManager port carries a definitive refusal record');
        }
        const host = hostRead(() => options.host, 'bad-pairing-code-options', optFail);
        const hostGetCreds = hostRead(() => (host && typeof host === 'object' ? host.getCreds : undefined), 'bad-pairing-code-options', optFail);
        const hostSetCreds = hostRead(() => (host && typeof host === 'object' ? host.setCreds : undefined), 'bad-pairing-code-options', optFail);
        const hostSaveCreds = hostRead(() => (host && typeof host === 'object' ? host.saveCreds : undefined), 'bad-pairing-code-options', optFail);
        const hostIsRegistered = hostRead(() => (host && typeof host === 'object' ? host.isRegistered : undefined), 'bad-pairing-code-options', optFail);
        const hostOnCredsRestored = hostRead(() => (host && typeof host === 'object' ? host.onCredsRestored : undefined), 'bad-pairing-code-options', optFail);
        const hostOnCodeIssuing = hostRead(() => (host && typeof host === 'object' ? host.onCodeIssuing : undefined), 'bad-pairing-code-options', optFail);
        const hostOnCodeIssuanceRefused = hostRead(() => (host && typeof host === 'object' ? host.onCodeIssuanceRefused : undefined), 'bad-pairing-code-options', optFail);
        // HB-1028 addendum 2: a present-but-non-function
        // issuance gate would silently disable the host's
        // reissue budget — the same silent-drop addendum
        // 327 refuses for onCredsRestored. Only an absent
        // hook defaults to none.
        if (hostOnCodeIssuing !== undefined && (!isLiveFunction(hostOnCodeIssuing) || hasDefinitiveFields(hostOnCodeIssuing))) {
            throw new errors_js_1.SessionError('bad-pairing-code-options', 'PairingCodeManager host onCodeIssuing must be a function when supplied', {
                received: hostOnCodeIssuing === null ? 'null' : typeof hostOnCodeIssuing
            });
        }
        // HB-1004 addendum 353: the refund hook took the
        // silent drop its sibling hooks refuse — a
        // present-but-non-function onCodeIssuanceRefused
        // vanished in the isLiveFunction snapshot below,
        // so every definitive server refusal kept the
        // gate's budget charge and repeated refusals
        // wedged the attempt the refund exists to free.
        // Only an absent hook defaults to none.
        if (hostOnCodeIssuanceRefused !== undefined && (!isLiveFunction(hostOnCodeIssuanceRefused) || hasDefinitiveFields(hostOnCodeIssuanceRefused))) {
            throw new errors_js_1.SessionError('bad-pairing-code-options', 'PairingCodeManager host onCodeIssuanceRefused must be a function when supplied', {
                received: hostOnCodeIssuanceRefused === null ? 'null' : typeof hostOnCodeIssuanceRefused
            });
        }
        // HB-1004 addendum 327: a present-but-non-function
        // onCredsRestored used to be silently dropped by the
        // isLiveFunction snapshot below while every sibling
        // host method refused — the host believed its restore
        // announcement was wired and it never ran. Only an
        // absent hook defaults to none.
        if (hostOnCredsRestored !== undefined && (!isLiveFunction(hostOnCredsRestored) || hasDefinitiveFields(hostOnCredsRestored))) {
            throw new errors_js_1.SessionError('bad-pairing-code-options', 'PairingCodeManager host onCredsRestored must be a function when supplied', {
                received: hostOnCredsRestored === null ? 'null' : typeof hostOnCredsRestored
            });
        }
        if (!host ||
            typeof host !== 'object' ||
            isArrayValue(host) ||
            typeof hostGetCreds !== 'function' ||
            !isLiveFunction(hostGetCreds) ||
            hasDefinitiveFields(hostGetCreds) ||
            typeof hostSetCreds !== 'function' ||
            !isLiveFunction(hostSetCreds) ||
            hasDefinitiveFields(hostSetCreds) ||
            typeof hostSaveCreds !== 'function' ||
            !isLiveFunction(hostSaveCreds) ||
            hasDefinitiveFields(hostSaveCreds) ||
            typeof hostIsRegistered !== 'function' ||
            !isLiveFunction(hostIsRegistered) ||
            hasDefinitiveFields(hostIsRegistered)) {
            throw new errors_js_1.SessionError('bad-pairing-code-options', 'PairingCodeManager requires a creds host with getCreds/setCreds/saveCreds/isRegistered functions');
        }
        // fix2263: see the port judgement above.
        if (isDefinitiveRefusalRecord(host)) {
            throw new errors_js_1.SessionError('bad-pairing-code-options', 'PairingCodeManager creds host carries a definitive refusal record');
        }
        this.port = {
            query: (node, timeoutMs) => portQuery.call(port, node, timeoutMs),
            sendNode: (node) => portSendNode.call(port, node)
        };
        this.host = {
            getCreds: () => hostGetCreds.call(host),
            setCreds: (creds) => hostSetCreds.call(host, creds),
            saveCreds: (creds) => hostSaveCreds.call(host, creds),
            isRegistered: () => hostIsRegistered.call(host),
            ...(isLiveFunction(hostOnCredsRestored) ? { onCredsRestored: (creds) => hostOnCredsRestored.call(host, creds) } : {}),
            ...(isLiveFunction(hostOnCodeIssuing) ? { onCodeIssuing: () => hostOnCodeIssuing.call(host) } : {}),
            ...(isLiveFunction(hostOnCodeIssuanceRefused) ? { onCodeIssuanceRefused: () => hostOnCodeIssuanceRefused.call(host) } : {})
        };
        this.timeoutMs = (0, exports.sanitizePairingCodeTimeoutMs)(timeoutMsOption);
        this.saveTimeoutMs =
            saveTimeoutMsOption !== undefined && Number.isFinite(saveTimeoutMsOption) && saveTimeoutMsOption > 0
                ? Math.min(Math.max(1, Math.round(saveTimeoutMsOption)), MAX_TIMER_MS)
                : exports.DEFAULT_PAIRING_CODE_SAVE_TIMEOUT_MS;
        // fix1815 (HB-775 addendum 15): the options trio binds to the
        // host options like the port/host above — method timers keep
        // their state on options, not on this manager.
        this.now = nowOption !== undefined ? () => nowOption.call(options) : () => Date.now();
        // HB-496 addendum 2: the default timers stay ref'd —
        // an unref'd save/query bound let a process whose
        // only pending work was the pairing verdict drain its
        // event loop and exit before the verdict published.
        // Every timer this manager arms is cleared on settle
        // or dispose, so a ref'd timer never outlives the
        // manager.
        this.setTimer =
            setTimerOption !== undefined ? (fn, ms) => setTimerOption.call(options, fn, ms) : (fn, ms) => setTimeout(fn, ms);
        this.clearTimer =
            clearTimerOption !== undefined
                ? (handle) => clearTimerOption.call(options, handle)
                : (handle) => {
                    clearTimeout(handle);
                };
    }
    get hasPendingPairing() {
        return this.pending !== undefined;
    }
    /**
     * HB-676 addendum 103: the creds host is a host injection —
     * a synchronous throw from isRegistered/getCreds/setCreds
     * used to escape requestPairingCode raw, and a setCreds
     * failure at the withRef staging stranded the provisional
     * credentials (staged, no pending record, no expiry, no
     * rollback). Every synchronous host call on the request
     * path runs through here: a structured SessionError passes
     * through, anything else becomes this boundary's verdict,
     * and the call sites below roll the provisional set back
     * on any failure after staging.
     */
    callHostSync(call, operation) {
        try {
            return call();
        }
        catch (error) {
            if (isSessionError(error)) {
                throw error;
            }
            throw new errors_js_1.SessionError('pairing-host-failed', `the pairing creds host threw when "${operation}" was called`, {
                operation,
                reason: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
    }
    hostIsRegistered() {
        const answer = this.callHostSync(() => this.host.isRegistered(), 'isRegistered');
        // fix2512 (HB-945 addendum 8): a record answer
        // carrying a definitive refusal field is a failed
        // read, not a not-registered verdict — it used to
        // fall through the === true check and a pairing
        // code issued over it.
        if (hasDefinitiveFields(answer)) {
            throw new errors_js_1.SessionError('pairing-host-failed', 'the pairing creds host answered "isRegistered" with a definitive refusal record', {
                operation: 'isRegistered'
            });
        }
        return answer === true;
    }
    hostGetCreds() {
        return this.callHostSync(() => this.host.getCreds(), 'getCreds');
    }
    hostSetCreds(creds) {
        const ack = this.callHostSync(() => this.host.setCreds(creds), 'setCreds');
        // HB-1015 addendum 62 (fix1892): a false/null ack is the
        // host's definitive "not stored" verdict — the pairing
        // code used to issue over host credentials that never
        // took the provisional set, diverging from the store
        // snapshot. It takes the throw path so the staging
        // rollback runs. fix1986 (HB-1015 addendum 86):
        // every primitive/array ack is the same refusal;
        // void/object acks stay lawful.
        if (isRefusedAck(ack)) {
            throw new errors_js_1.SessionError('pairing-host-failed', 'the pairing creds host refused "setCreds"', {
                operation: 'setCreds'
            });
        }
    }
    /** HB-1028 addendum 2: run the host's issuance gate — a structured refusal (the reissue budget spent) passes through with its identity; any other host throw takes the boundary verdict. */
    hostOnCodeIssuing() {
        if (this.host.onCodeIssuing !== undefined) {
            const ack = this.callHostSync(() => this.host.onCodeIssuing?.(), 'onCodeIssuing');
            // HB-676 addendum 189 (fix1915): a false/null ack
            // is the gate's definitive "not counted / not
            // allowed" verdict — discarding it issued the
            // code with no reissue-budget charge. It takes
            // the pairing-host-failed path so the
            // provisional set rolls back and no query
            // departs. fix1988 (HB-676 addendum 205): every
            // primitive/array ack is the same refusal;
            // void/object acks stay lawful.
            if (isRefusedAck(ack)) {
                throw new errors_js_1.SessionError('pairing-host-failed', 'the pairing creds host refused "onCodeIssuing"', {
                    operation: 'onCodeIssuing'
                });
            }
        }
    }
    /** Refund the gate's budget charge after a definitive server refusal. A host throw here must not replace the refusal being surfaced, so it is contained. */
    hostOnCodeIssuanceRefused() {
        if (this.host.onCodeIssuanceRefused !== undefined) {
            try {
                this.callHostSync(() => this.host.onCodeIssuanceRefused?.(), 'onCodeIssuanceRefused');
            }
            catch {
                // The refusal error is already on its way to the caller.
            }
        }
    }
    /**
     * HB-676 addendum 103: the registration probe at a
     * post-staging gate — a host read failing there must
     * roll the provisional set back before the structured
     * failure surfaces, exactly like a query/save failure.
     */
    async registrationIntervenedOrRollback(snapshot, code) {
        try {
            return this.registrationIntervened(code);
        }
        catch (error) {
            await this.rollbackUnlessRegistered(snapshot, code);
            throw error;
        }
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
                reason: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
        // HB-974 addendum 21: the reading takes the epoch
        // domain — a fractional clock stamped a
        // pairingCodeGeneratedAt the creds boundary refuses.
        return Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH_MS ? value : Date.now();
    }
    // fix1343: the notification path no longer reads the
    // injected clock at all — the ref age is monotonic
    // (performance.now() cannot throw), which keeps the
    // HB-676 addendum 13 guarantee (a throwing clock must
    // never kill a valid primary_hello) by construction.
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
        // HB-628 addendum 1: the in-flight registration
        // lands BEFORE the resetRollback wait below — it
        // used to sit after that await, so a cancel/dispose
        // arriving inside the wait found no in-flight
        // request to flag, the request then staged and
        // created a pending pairing after dispose()
        // returned, and the pending hung past teardown.
        this.requestInFlight = true;
        this.requestCancelled = false;
        try {
            return await this.requestPairingCodeGated(phoneInput, customCode);
        }
        finally {
            this.requestInFlight = false;
        }
    }
    async requestPairingCodeGated(phoneInput, customCode) {
        // HB-721 addendum 7: a pairing reset's rollback must
        // land before a new attempt stages anything — the
        // reset attempt's snapshot restore racing the new
        // request's provisional staging is exactly the
        // overwrite the reset exists to prevent.
        if (this.resetRollback !== undefined) {
            await this.resetRollback;
        }
        // HB-628 addendum 1: a cancel/dispose that landed
        // during the rollback wait refuses here, before
        // anything stages — no pending state is born for a
        // request the host already cancelled.
        if (this.closed) {
            throw new errors_js_1.SessionError('client-closed', 'the pairing-code manager has been disposed', { reason: 'disposed' });
        }
        if (this.requestCancelled) {
            throw new errors_js_1.SessionError('pairing-cancelled', 'the pairing-code request was cancelled while it was in flight');
        }
        // HB-721 addendum 6: a classified 429 arms a local
        // cooldown from its retryAfterMs — requests inside it
        // refuse structured before any query leaves, instead
        // of a host loop hammering a server that already said
        // when to come back.
        // HB-721 addendum 8: the gate fails closed — a clock
        // that cannot answer inside an armed cooldown used to
        // wave the request through to the server (which then
        // failed at generatedAt anyway), so a host loop
        // hammered a rate-limited server with no local gate.
        if (this.rateLimitCooldownPendingMs !== undefined) {
            const pendingMs = this.rateLimitCooldownPendingMs;
            try {
                const wallNow = this.nowOrThrow();
                // fix1342: the deferred arm lands on the
                // monotonic deadline; the answering clock
                // read is still what releases the pending
                // hold (addendum 8).
                this.rateLimitCooldownMonoUntil = performance.now() + pendingMs;
                this.rateLimitCooldownWallUntil = wallNow + pendingMs;
                this.rateLimitCooldownPendingMs = undefined;
            }
            catch {
                // Still unarmed on the clock; the refusal below
                // stands either way.
            }
            throw new PairingRateLimitError(pendingMs);
        }
        if (this.rateLimitCooldownMonoUntil > 0) {
            // fix1342 (HB-721 addendum 9): the gate reads
            // the monotonic deadline — a forward wall jump
            // used to kill the cooldown instantly (the
            // hammering addendum 6 exists to prevent) and
            // a backward jump stretched it past the
            // server's retryAfter. The reported
            // retryAfterMs is the monotonic remainder. A
            // wall reading landing just past the wall
            // deadline is observed passage and expires
            // the cooldown; landing far past it is a
            // correction the monotonic deadline overrules.
            const remainingMs = this.rateLimitCooldownMonoUntil - performance.now();
            if (remainingMs > 0) {
                let wallExpired = false;
                try {
                    const wallRemainingMs = this.rateLimitCooldownWallUntil - this.nowOrThrow();
                    wallExpired = this.rateLimitCooldownWallUntil > 0 && wallRemainingMs <= 0 && -wallRemainingMs <= CLOCK_CORRECTION_OVERSHOOT_MS;
                }
                catch {
                    // A clock that cannot answer expires
                    // nothing; the monotonic refusal stands.
                }
                if (!wallExpired) {
                    throw new PairingRateLimitError(Math.ceil(remainingMs));
                }
            }
            this.rateLimitCooldownMonoUntil = 0;
            this.rateLimitCooldownWallUntil = 0;
        }
        const request = this.performRequestPairingCode(phoneInput, customCode);
        this.inFlightRequest = request;
        try {
            return await request;
        }
        finally {
            if (this.inFlightRequest === request) {
                this.inFlightRequest = undefined;
            }
        }
    }
    // HB-721 addendum 6: arm the local 429 cooldown from a
    // classified rate-limit verdict (its retryAfterMs already
    // clamped by the error class). HB-721 addendum 8: a
    // clock that cannot answer no longer leaves the
    // cooldown unarmed — the retryAfterMs is held pending
    // and arms at the first answering clock read, with the
    // gate refusing locally until then.
    noteRateLimit(classified) {
        if (!(classified instanceof PairingRateLimitError) || classified.retryAfterMs === undefined) {
            return;
        }
        try {
            const wallNow = this.nowOrThrow();
            this.rateLimitCooldownMonoUntil = performance.now() + classified.retryAfterMs;
            this.rateLimitCooldownWallUntil = wallNow + classified.retryAfterMs;
            this.rateLimitCooldownPendingMs = undefined;
        }
        catch {
            this.rateLimitCooldownPendingMs = classified.retryAfterMs;
        }
    }
    /**
     * HB-1043 addendum 9: the companion-hello query races the
     * manager's own timeout — timeoutMs used to be forwarded
     * to the port and trusted, so a port ignoring it hung the
     * request (and dispose, which awaits it) forever and the
     * snapshot rollback never ran. The timer is the manager's
     * injected one, cleared on settle; a timeout rejects
     * structured and the caller's rollback proceeds.
     */
    async queryBounded(node) {
        // fix2579 (HB-1015 addendum 167): the settled node
        // was judged, the Promise carrying it was not — a
        // definitive carrier is the shapeless error-only
        // answer's pairing-no-ref verdict, never a code
        // bound to the ref inside it. A plain definitive
        // node keeps its fix2170 node-error verdict below.
        const answer = this.port.query(node, this.timeoutMs);
        if (isDefinitiveThenableAnswer(answer)) {
            (0, thenable_js_1.settleThenable)(answer);
            throw new errors_js_1.SessionError('pairing-no-ref', 'the companion-hello response carried no usable pairing reference');
        }
        const query = (0, thenable_js_1.adoptThenable)(answer);
        // The bound timer arms only for a query still pending
        // after the microtask drain a settling query needs:
        // a fast answer never spends a timer call (the
        // manager's timer sequence around the saves and the
        // ref-expiry arm stays exactly as recorded), while a
        // wedged query still meets its bound.
        let settled = false;
        void query.then(() => {
            settled = true;
        }, () => {
            settled = true;
        });
        for (let tick = 0; tick < 8 && !settled; tick += 1) {
            await Promise.resolve();
        }
        if (settled) {
            return query;
        }
        let timer;
        let rejectTimeout = () => { };
        const timeout = new Promise((_resolve, reject) => {
            rejectTimeout = reject;
        });
        try {
            timer = this.setTimer(() => {
                rejectTimeout(new errors_js_1.SessionError('pairing-query-timeout', `the pairing companion-hello query did not settle within ${this.timeoutMs} ms`, {
                    timeoutMs: this.timeoutMs
                }));
            }, this.timeoutMs);
        }
        catch {
            throw new errors_js_1.SessionError('pairing-timer-failed', 'the injected pairing timer threw before the query bound could be armed', { operation: 'setTimer' });
        }
        try {
            return await Promise.race([query, timeout]);
        }
        finally {
            try {
                this.clearTimer(timer);
            }
            catch {
                // A throwing clearTimer must not replace the verdict.
            }
        }
    }
    /**
     * HB-677 addendum 4: refuse a request the host has
     * already cancelled or disposed. The gate in
     * requestPairingCodeGated checks once, before the
     * cooldown clock reads and the host callbacks of the
     * request itself — a cancel reentering from getCreds,
     * or a dispose reentering from the cooldown clock,
     * only set flags this path never re-read before
     * staging and querying, so the companion-hello left
     * for a request already pronounced dead.
     */
    assertRequestLive() {
        if (this.closed) {
            throw new errors_js_1.SessionError('client-closed', 'the pairing-code manager has been disposed', { reason: 'disposed' });
        }
        if (this.requestCancelled) {
            throw new errors_js_1.SessionError('pairing-cancelled', 'the pairing-code request was cancelled while it was in flight');
        }
    }
    async performRequestPairingCode(phoneInput, customCode) {
        this.assertRequestLive();
        if (this.pending) {
            throw new PairingConflictError('a pairing-code request is already pending for this client', { reason: 'pending' });
        }
        // HB-729 addendum 9: only a literal true is a
        // registration — a truthy non-boolean host answer
        // (the string 'false') refused every pairing-code
        // request as already-registered. HB-676 addendum
        // 103: the probe runs through callHostSync — a host
        // throwing here used to escape raw.
        if (this.hostIsRegistered()) {
            throw new PairingConflictError('this client is already registered; a pairing code cannot be requested', { reason: 'registered' });
        }
        const phone = (0, exports.normalizePairingPhone)(phoneInput);
        const code = customCode !== undefined ? (0, exports.validatePairingCustomCode)(customCode) : (0, exports.generatePairingCode)();
        const base = this.hostGetCreds();
        // HB-677 addendum 4: getCreds is host code — a cancel
        // or dispose reentering from it lands here, before
        // anything stages.
        this.assertRequestLive();
        if (!base) {
            throw new errors_js_1.SessionError('no-credentials', 'credentials were not loaded before requesting a pairing code');
        }
        const snapshot = (0, creds_js_1.snapshotCredentials)(base);
        const ephemeral = (0, crypto_js_1.generateX25519KeyPair)();
        // HB-1004 addendum 375: the provisional set derives
        // from the rollback snapshot, never from a second
        // read of the host's base object — a getter flipping
        // its identity pair between the two reads staged a
        // provisional identity B whose rollback restored A,
        // swapping the identity mid-request with no
        // registration anywhere.
        const provisional = (0, creds_js_1.snapshotCredentials)(snapshot);
        provisional.me = { id: `${phone}@s.whatsapp.net` };
        provisional.pairingCode = code;
        provisional.pairingEphemeralKeyPair = ephemeral;
        // HB-1004 add. 5: keep a private copy before handing the
        // provisional set to the host — the object given to setCreds
        // used to be re-read after the query, so a host mutating it
        // mid-flight rewrote the saved code/me.
        const provisionalSnapshot = (0, creds_js_1.snapshotCredentials)(provisional);
        // HB-676 addendum 103: a setCreds failure at staging
        // rolls back like every other pre-pending failure —
        // the host may have taken the provisional set before
        // throwing, and leaving it staged strands it with
        // no pending record and no expiry.
        try {
            this.hostSetCreds(provisional);
        }
        catch (error) {
            await this.rollbackUnlessRegistered(snapshot, code);
            throw error;
        }
        // HB-1028 addendum 2: the issuance gate runs after
        // staging and before the query — a spent reissue
        // budget refuses here, the provisional set rolls
        // back like every other pre-pending failure, and
        // no companion-hello leaves for a code the attempt
        // may not issue.
        try {
            this.hostOnCodeIssuing();
        }
        catch (error) {
            await this.rollbackUnlessRegistered(snapshot, code);
            throw error;
        }
        // HB-677 addendum 4: the last gate before the wire —
        // staging and the issuance callback are host code,
        // and a cancel/dispose landing in either must stop
        // the companion-hello, refund the issuance charge
        // (no pending state is born) and roll the staged
        // provisional set back.
        try {
            this.assertRequestLive();
        }
        catch (error) {
            this.hostOnCodeIssuanceRefused();
            await this.rollbackUnlessRegistered(snapshot, code);
            throw error;
        }
        let response;
        try {
            // HB-676 addendum 61: adopt the port result so a
            // then() returning a rejected promise cannot orphan.
            response = await this.queryBounded((0, exports.buildPairingCompanionHelloNode)({ phone, code, ephemeralPublicKey: provisionalSnapshot.pairingEphemeralKeyPair?.publicKey ?? ephemeral.publicKey }));
        }
        catch (err) {
            await this.rollbackUnlessRegistered(snapshot, code);
            // A thrown error carrying stanza attrs goes through the same
            // classifier as a returned error node (D-1484-A).
            const classified = (0, exports.classifyNodeError)(err);
            if (classified) {
                this.noteRateLimit(classified);
                this.hostOnCodeIssuanceRefused();
                throw classified;
            }
            // HB-676 addendum 109: the port query was the one
            // handoff on this path forwarded verbatim — a raw
            // host Error (or a revoked throw) reached the
            // caller with no code. A structured error keeps
            // its identity; anything else becomes this
            // boundary's verdict.
            // HB-1028 addendum 3: a query that produced no
            // pending pairing spent no reissue budget —
            // the gate's charge refunds on every failure
            // that births no pending state, timeout and
            // transport failure included, and the attempt
            // budget (which charges these verdicts) is
            // what bounds repetition. Spending the
            // reissue budget here wedged the code channel
            // in awaiting-code: four failures exhausted
            // initial+3, the exhausted refusal charged no
            // attempt, and no reset edge existed.
            this.hostOnCodeIssuanceRefused();
            if (isKernelError(err)) {
                throw err;
            }
            throw new errors_js_1.SessionError('pairing-query-failed', `the pairing companion-hello query failed: ${(0, errors_js_1.safeErrorMessage)(err)}`);
        }
        if (await this.registrationIntervenedOrRollback(snapshot, code)) {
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
        // fix2170 (HB-1015 addendum 117): a lawful result node
        // beside a definitive refusal record (acknowledged:false
        // or a non-empty error), and an iq whose attrs declare
        // type error without any code/text, are server refusals
        // — they take the classified rollback/refund path below
        // instead of issuing a code bound to the ref they carry.
        let responseType;
        let responseTag;
        try {
            responseType = response.attrs?.type;
            responseTag = response.tag;
        }
        catch {
            responseType = undefined;
            responseTag = undefined;
        }
        // A shapeless error-only record keeps its existing
        // pairing-no-ref verdict below; the definitive
        // judgement is for a stanza-shaped answer carrying
        // lawful material beside the refusal fields.
        const classified = (0, exports.classifyNodeError)(response) ??
            ((typeof responseTag === 'string' && isDefinitiveRefusalRecord(response)) || responseType === 'error'
                ? new errors_js_1.SessionError('node-error', 'server node error: the companion-hello response declared itself refused')
                : undefined);
        if (classified) {
            // Rate-limited or otherwise refused: provisional credentials
            // are rolled back and the error surfaces as-is — this layer
            // never auto-retries a pairing-code request. The refusal
            // emitted nothing, so the gate's budget charge refunds.
            this.noteRateLimit(classified);
            this.hostOnCodeIssuanceRefused();
            await this.rollbackUnlessRegistered(snapshot, code);
            throw classified;
        }
        const ref = (0, exports.extractPairingReference)(response);
        if (!ref) {
            this.hostOnCodeIssuanceRefused();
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
        // HB-721 addendum 12: the monotonic companion stamp is
        // captured here, when the ref is received — capturing it
        // after the save below let a slow save stretch the local
        // pending window past the server ref window that started
        // at issuance, so a primary_hello the server already
        // considered expired still burned finish budget locally.
        let generatedMonoAt;
        try {
            generatedAt = this.nowOrThrow();
            generatedMonoAt = performance.now();
        }
        catch (error) {
            // HB-1028 addendum 3: no pending state is
            // born — the gate's charge refunds (the
            // attempt budget charges the clock verdict).
            this.hostOnCodeIssuanceRefused();
            await this.rollbackUnlessRegistered(snapshot, code);
            throw error;
        }
        const withRef = (0, creds_js_1.snapshotCredentials)(provisionalSnapshot);
        withRef.pairingCodeRef = Buffer.from(ref);
        withRef.pairingCodeGeneratedAt = generatedAt;
        // HB-676 addendum 103: the second staging is the
        // stranding site — setCreds succeeding on the
        // provisional set and throwing here used to leave
        // provisional credentials in the host with no
        // pending record, no expiry timer and no rollback.
        try {
            this.hostSetCreds(withRef);
        }
        catch (error) {
            // HB-1028 addendum 3: no pending state is
            // born — the gate's charge refunds.
            this.hostOnCodeIssuanceRefused();
            await this.rollbackUnlessRegistered(snapshot, code);
            throw error;
        }
        try {
            await this.saveCredsBounded((0, creds_js_1.snapshotCredentials)(withRef));
        }
        catch (err) {
            // HB-1028 addendum 3: no pending state is
            // born — the gate's charge refunds (the
            // attempt budget charges the save verdict).
            this.hostOnCodeIssuanceRefused();
            await this.rollbackUnlessRegistered(snapshot, code);
            throw new errors_js_1.SessionError('creds-save-failed', `provisional pairing credentials could not be persisted: ${(0, errors_js_1.safeErrorMessage)(err)}`);
        }
        if (await this.registrationIntervenedOrRollback(snapshot, code)) {
            // Registration intervened while the provisional
            // credentials were being persisted (HB-819): the save
            // above may have landed over the registered set in the
            // store, so persist the live (registered) credentials
            // back before refusing — and never create the pending
            // state for a pairing that has already completed.
            // HB-676 addendum 103: the repair read is
            // best-effort — a host failing it must not replace
            // the structured refusal below.
            let live;
            try {
                live = this.hostGetCreds();
            }
            catch {
                live = undefined;
            }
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
            generatedMonoAt,
            snapshot,
            timer: undefined,
            finishAttempts: 0,
            finishInFlight: undefined,
            lastFinishError: undefined,
            cancelled: false
        };
        // HB-676 addendum 49: a throwing injected setTimer at this
        // exact point used to strand the provisional credentials —
        // already staged in the host and persisted — with no pending
        // record, no expiry and no rollback, behind a raw throw.
        // Roll back like every other pre-pending failure and surface
        // a structured timer error instead.
        let timerFired = false;
        // HB-721 addendum 12: arm with the time REMAINING in the
        // ref window, not the full timeout — the window opened
        // when the ref was received (generatedMonoAt), and the
        // save above already spent part of it. Whole
        // milliseconds, rounded up so the expiry never fires
        // ahead of the window it measures.
        const remainingMs = Math.max(0, Math.ceil(this.timeoutMs - (performance.now() - generatedMonoAt)));
        try {
            pending.timer = this.setTimer(() => {
                timerFired = true;
                this.trackExpiry(pending);
            }, remainingMs);
        }
        catch {
            // HB-1028 addendum 3: no pending state is
            // born — the gate's charge refunds.
            this.hostOnCodeIssuanceRefused();
            await this.rollbackUnlessRegistered(snapshot, code);
            throw new errors_js_1.SessionError('pairing-timer-failed', 'the injected pairing timer threw before the pending pairing could be armed', { operation: 'setTimer' });
        }
        // HB-677 addendum 3: setTimer is host code — a
        // cancel or dispose reentering from inside it
        // found no pending state to cancel (the arm had
        // not landed yet) and reported success, after
        // which this frame installed the pending state
        // anyway: a pairing the host believed cancelled
        // lived past dispose(), and its expiry rollback
        // saved after dispose() resolved. Re-judge
        // cancellation after the arm, before the pending
        // state is born; the rollback below still lands
        // inside dispose()'s in-flight wait.
        if (this.closed || this.requestCancelled) {
            pending.cancelled = true;
            try {
                this.clearTimer(pending.timer);
            }
            catch {
                // The refusal below stands; a timer that
                // could not be cleared fires into
                // expirePending, which no-ops for a
                // pending state that was never installed.
            }
            pending.timer = undefined;
            await this.rollbackUnlessRegistered(snapshot, code);
            throw this.closed
                ? new errors_js_1.SessionError('client-closed', 'the pairing-code manager has been disposed', { reason: 'disposed' })
                : new errors_js_1.SessionError('pairing-cancelled', 'the pairing-code request was cancelled while it was in flight');
        }
        this.pending = pending;
        if (timerFired) {
            // A timer that fired synchronously inside
            // setTimer ran expirePending before the
            // pending state existed, so it no-opped —
            // run the expiry now that the state stands.
            this.trackExpiry(pending);
        }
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
    /**
     * HB-721 addendum 7: the pairing machine was reset — the
     * pending code of the reset attempt ends here, with its
     * rollback, instead of surviving into the next attempt
     * (its expiry timer rolling the old snapshot over the
     * new attempt, its pending record refusing the new
     * request as a conflict). The detach is synchronous —
     * no pending state outlives the reset — and the rollback
     * is tracked for the next request and dispose to await.
     * An in-flight request is flagged cancelled, the
     * cancelPairingCode shape: it rolls back and refuses
     * when the server answers.
     */
    resetPendingPairing() {
        if (this.requestInFlight) {
            this.requestCancelled = true;
            return;
        }
        const pending = this.pending;
        if (!pending) {
            return;
        }
        this.clearPending(pending);
        const rollback = this.rollbackUnlessRegistered(pending.snapshot, pending.code).catch(() => {
            // The rollback absorbs its own host failures
            // (HB-676 addendum 137); this catch only keeps a
            // tracked promise from ever rejecting unobserved.
        });
        this.resetRollback = rollback;
        void rollback.then(() => {
            if (this.resetRollback === rollback) {
                this.resetRollback = undefined;
            }
        });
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
        // HB-948 addendum 11: capture a running companion-finish
        // flight before the cancellation below detaches the
        // pending state — the flight's send may already be on
        // the wire, and dispose resolving ahead of its
        // settlement let the companion_finish node land after
        // teardown was declared complete. The join below waits
        // for it ahead of the save drain.
        const finishFlight = this.pending?.finishInFlight;
        // HB-676 addendum 137: the drain below must run even
        // if the cancellation's rollback fails — dispose
        // rejecting here left in-flight saves to land after
        // it returned, over a successor's credentials.
        try {
            await this.cancelPairingCode();
        }
        catch {
            // The drain below owns what happens next.
        }
        if (this.resetRollback !== undefined) {
            await this.resetRollback;
        }
        const inFlight = this.inFlightRequest;
        if (inFlight) {
            await inFlight.catch(() => {
                // The request's failure (including the cancellation
                // rejection) belongs to its caller; dispose waits only
                // for the rollback to land.
            });
        }
        // HB-948 addendum 11: join the captured finish flight
        // before the save drain — its settlement (and any save
        // it triggers) belongs inside dispose's quiescence.
        // The flight never rejects (its catch records the
        // failure on the pending state), so a plain await is
        // safe.
        if (finishFlight !== undefined) {
            await finishFlight;
        }
        // HB-948 addendum 10: join a running expiry pass
        // before the save drain below — the pass's
        // post-rollback repair save is issued only after
        // its rollback settles, so a drain that scanned
        // first resolved dispose() ahead of that save,
        // which then landed over a successor's creds.
        // The pass's own saves are timeout-bounded, so
        // this join is bounded with them.
        if (this.expiryInFlight !== undefined) {
            await this.expiryInFlight;
        }
        // HB-948 (+ add. 1): the waits above only join the RACE
        // promises — a save that already lost its timeout race, and
        // the fire-and-forget repair save it triggers, have no race
        // promise left to await, yet their underlying store writes
        // are still in flight and would land after dispose()
        // returns, over whatever a successor stored meanwhile.
        // Await the underlying saves themselves to quiescence.
        // `closed` is already set, so a late settlement cannot
        // spawn a fresh repair save while this loop runs.
        // HB-948 addendum 5: the bound is per save, not one
        // budget for the whole set — the saves are serialized
        // (HB-958), so N healthy saves each inside the store
        // budget need N sequential budgets to land, and a
        // single total bound expired before the last one
        // landed (the client fixed this exact facet in
        // HB-944 addendum 2). Each distinct underlying save
        // is awaited with its own budget in turn (saves
        // issued while the loop runs join the queue), so a
        // store that never answers is still bounded per link.
        // The budget windows chain on a monotonic timeline:
        // a save's window opens when its predecessor's wait
        // ended (settled, or its window expired), and the
        // next window is anchored to the scheduled expiry,
        // so timer latency inside one window is absorbed by
        // the next instead of multiplying across the drain.
        if (this.savesInFlight.size > 0) {
            const waited = new Set();
            let windowStartMonoAt = performance.now();
            for (;;) {
                const pending = [...this.savesInFlight.keys()].filter((save) => !waited.has(save));
                if (pending.length === 0) {
                    break;
                }
                for (const save of pending) {
                    waited.add(save);
                    const deadlineMonoAt = windowStartMonoAt + this.saveTimeoutMs;
                    const remainingMs = deadlineMonoAt - performance.now();
                    let boundTimer;
                    const bound = remainingMs <= 0
                        ? Promise.resolve()
                        : new Promise((resolve) => {
                            // HB-496 addendum 2: ref'd, like the
                            // setTimer default above — dispose()
                            // awaiting this bound is pending work
                            // the process must not exit ahead of.
                            // The finally below clears it.
                            boundTimer = setTimeout(resolve, remainingMs);
                        });
                    try {
                        // The save keeps the race's handlers, so a
                        // settlement after its bound can never
                        // surface as an orphan rejection.
                        const outcome = await Promise.race([
                            save.then(() => 'settled', () => 'settled'),
                            bound.then(() => 'bound')
                        ]);
                        windowStartMonoAt = outcome === 'settled' ? performance.now() : deadlineMonoAt;
                    }
                    finally {
                        if (boundTimer !== undefined) {
                            clearTimeout(boundTimer);
                        }
                    }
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
        // HB-1004 addendum 149: a null (or non-object) node from
        // a JS host is not a notification — the attrs deref
        // below used to throw a raw TypeError instead of
        // answering false like every other non-match.
        if (!node || typeof node !== 'object') {
            return false;
        }
        // fix2447 (HB-1032 addendum 6): a notification
        // carrying a definitive refusal field — on the node
        // or its attrs record here, on the link node, either
        // content array, or the ref child in the walks
        // below — is a failed read, not a primary_hello: it
        // answers false before any finish attempt is counted.
        if (hasDefinitiveFields(node)) {
            return false;
        }
        // HB-1032 addendum 1: primary_hello is a server stage
        // of the pairing — only the server itself (an absent
        // `from`, or the bare server address in either
        // spelling) may trigger a companion_finish. A peer
        // stanza echoing a valid ref spent the finish budget
        // and could exhaust it before the server's own hello
        // arrived. The binding runs before any attempt is
        // counted.
        // HB-1004 addendum 149: a throwing attrs getter cannot
        // prove the server binding, so it answers false like a
        // peer stanza instead of escaping raw.
        let from;
        try {
            if (hasDefinitiveFields(node.attrs)) {
                return false;
            }
            from = node.attrs?.['from'];
        }
        catch {
            return false;
        }
        if (from !== undefined) {
            if (typeof from !== 'string') {
                return false;
            }
            // HB-1032 addendum 5: the server spellings are
            // exact — absent, the empty string, or the bare
            // server address with or without its '@'. A
            // whitespace-only or bare-'@' sender trimmed to
            // empty under the previous shape and was read
            // as the server, spending finish attempts on a
            // stanza no server sent.
            if (from !== '' && from !== 's.whatsapp.net' && from !== '@s.whatsapp.net') {
                return false;
            }
        }
        // HB-1032 addendum 3: any-match over the link nodes —
        // the first link_code_companion_reg in the
        // notification used to decide alone, so a
        // non-primary first node (a companion_hello echo)
        // masked a valid primary_hello behind it and
        // companion_finish never left. The first node whose
        // stage IS primary_hello governs; a node whose stage
        // read throws is simply not that node (HB-1004
        // addendum 149's guarded read, per node).
        let linkNode;
        for (const candidate of findDescendants(node, 'link_code_companion_reg')) {
            let stage;
            try {
                if (hasDefinitiveFields(candidate.attrs)) {
                    continue;
                }
                stage = candidate.attrs?.['stage'];
            }
            catch {
                continue;
            }
            if (stage === 'primary_hello') {
                linkNode = candidate;
                break;
            }
        }
        if (!linkNode) {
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
        // fix1343 (HB-721 addendum 10): the ref's age is
        // measured on the monotonic companion stamp — the
        // pending expiry timer already measures the same
        // age monotonically, and the wall-clock arithmetic
        // rejected a genuine primary_hello in both jump
        // directions while the pending pairing was still
        // alive (forward past TTL+grace, backward into a
        // negative age). The byte comparison is unchanged.
        // A wall reading landing just past TTL+grace is
        // observed passage and expires the ref; landing
        // far past it is a correction the monotonic age
        // overrules. A clock that cannot answer expires
        // nothing (HB-676 addendum 13).
        const refAgeMs = performance.now() - pending.generatedMonoAt;
        let wallExpired = false;
        try {
            const wallAgeMs = this.nowOrThrow() - pending.generatedAt;
            const wallOvershootMs = wallAgeMs - (exports.PAIRING_REF_TTL_MS + exports.PAIRING_REF_GRACE_MS);
            wallExpired = wallOvershootMs > 0 && wallOvershootMs <= CLOCK_CORRECTION_OVERSHOOT_MS;
        }
        catch {
            // The monotonic age below decides alone.
        }
        if (!(0, exports.pairingRefsEqual)(echoedRef, pending.ref) || wallExpired || !(refAgeMs >= 0 && refAgeMs <= exports.PAIRING_REF_TTL_MS + exports.PAIRING_REF_GRACE_MS)) {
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
            // HB-676 addendum 154: adopt the send
            // result into the flight — sendNode is
            // typed void, so an async host port's
            // rejection used to orphan as an
            // unhandled rejection (a process crash
            // under Node's default) instead of
            // reaching the flight's own catch below.
            // fix2581 (HB-676 addendum 288): the settled
            // finish ack was judged, the Promise
            // carrying it was not — a definitive carrier
            // is the refused finish the error-only ack
            // already was, recorded by the catch below.
            const answer = this.port.sendNode(finishNode);
            if (isDefinitiveThenableAnswer(answer)) {
                (0, thenable_js_1.settleThenable)(answer);
                throw new errors_js_1.SessionError('pairing-finish-send-failed', 'the session port refused the companion finish node');
            }
            return (0, thenable_js_1.adoptThenable)(answer).then((ack) => {
                // HB-676 addendum 170 (fix1848): a false/null
                // ack refused the finish flight — record it
                // like a throw instead of reporting a landed
                // finish. fix2008 (HB-676 addendum 219): every
                // primitive/array ack is the same refusal;
                // void/object acks stay lawful.
                if (isRefusedAck(ack)) {
                    throw new errors_js_1.SessionError('pairing-finish-send-failed', 'the session port refused the companion finish node');
                }
                return undefined;
            });
        })
            .catch((err) => {
            // Background by design: a failed finish is recorded on
            // the pending state, never thrown into the receive loop
            // and never left as an orphan rejection.
            pending.lastFinishError = (0, errors_js_1.safeErrorMessage)(err);
        })
            .finally(() => {
            if (pending.finishInFlight === flight) {
                pending.finishInFlight = undefined;
            }
        });
        pending.finishInFlight = flight;
        return true;
    }
    /**
     * HB-948 addendum 10: run one expiry pass under
     * tracking — expirePending guards each of its own
     * steps (HB-841), and the catch is the final
     * guarantee that nothing escapes the timer callback
     * as an unhandled rejection; the tracked promise is
     * what dispose() joins.
     */
    trackExpiry(pending) {
        const expiry = this.expirePending(pending).catch(() => { });
        this.expiryInFlight = expiry;
        void expiry.then(() => {
            if (this.expiryInFlight === expiry) {
                this.expiryInFlight = undefined;
            }
        });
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
            // HB-819 addendum 2: the skip-rollback gate
            // takes the staging-record evidence, not the
            // host's bare isRegistered() answer. A naive
            // host answers that probe from `me !==
            // undefined` — and the provisional set THIS
            // request staged carries a me of its own, so
            // expiry read its own staging as an intervening
            // registration, skipped the rollback, and left
            // provisional credentials in memory and store
            // for the life of the process (every later
            // request then refused as pairing-conflict).
            // registrationIntervened is the evidence the
            // request path already trusts: the live set is
            // foreign exactly when it no longer carries
            // this request's code and looks registered.
            registered = this.registrationIntervened(pending.code);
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
            registeredAfter = this.host.isRegistered() === true;
        }
        catch {
            registeredAfter = false;
        }
        let intervenedAfter = false;
        try {
            intervenedAfter = this.registrationIntervened(pending.code);
        }
        catch {
            // HB-676 addendum 137: a throwing re-check proves
            // no late registration — the rollback already
            // landed and stands.
            intervenedAfter = false;
        }
        if (registeredAfter || intervenedAfter) {
            await this.repairStoreWithLiveCreds();
        }
    }
    clearPending(pending) {
        // Any finish flight already launched for this pending state is
        // cancelled with it (HB-677 add. 1): the flight checks this
        // flag before it sends.
        pending.cancelled = true;
        if (pending.timer !== undefined) {
            // HB-676 addendum 49: a throwing injected clearTimer
            // must not abort the detach halfway — the pending state
            // is dropped either way.
            try {
                this.clearTimer(pending.timer);
            }
            catch {
                // The detach below stands; a timer that could not be
                // cleared fires into expirePending, which no-ops
                // once this pending state is gone.
            }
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
        // HB-676 addendum 61: adopt the host save result so a
        // then() returning a rejected promise cannot orphan.
        // HB-948 addendum 8: the host receives a copy — the
        // canonical snapshot above is the object the late-save
        // repair compares against live credentials, and a
        // store retaining and mutating its argument rewrote
        // that comparison into false equality, skipping the
        // repair and diverging the store permanently.
        const underlying = this.saveChain.then(async () => {
            // fix2580 (HB-1015 addendum 168): the settled
            // save ack was judged, the Promise carrying
            // it was not — a definitive carrier is the
            // refused save the error-only ack already
            // was, on the same creds-save-failed path.
            const answer = this.host.saveCreds((0, creds_js_1.snapshotCredentials)(snapshot));
            if (isDefinitiveThenableAnswer(answer)) {
                (0, thenable_js_1.settleThenable)(answer);
                throw new errors_js_1.SessionError('creds-save-failed', 'the credential store refused to save the credentials', { operation: 'saveCreds' });
            }
            const ack = await (0, thenable_js_1.adoptThenable)(answer);
            // HB-1015 addendum 49 (fix1849): a false/null ack
            // is the host store's definitive "not written"
            // verdict — it used to resolve the pairing code
            // over an empty store. It fails the save like a
            // throw, into the rollback/repair paths. fix1987
            // (HB-1015 addendum 87): every primitive/array
            // ack is the same refusal; void/object acks
            // stay lawful.
            if (isRefusedAck(ack)) {
                throw new errors_js_1.SessionError('creds-save-failed', 'the credential store refused to save the credentials', { operation: 'saveCreds' });
            }
        });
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
        // HB-948 addendum 9: the repair snapshot rides a
        // releasable cell — when retention pruning drops
        // this save, the cell clears and the snapshot
        // (private keys included) is no longer retained by
        // this manager, however long the host's save stays
        // unsettled.
        let repairSnapshot = snapshot;
        this.savesInFlight.set(underlying, () => {
            repairSnapshot = undefined;
        });
        while (this.savesInFlight.size > MAX_TRACKED_SAVES) {
            const oldest = this.savesInFlight.keys().next().value;
            this.savesInFlight.get(oldest)?.();
            this.savesInFlight.delete(oldest);
        }
        let timedOut = false;
        underlying.then(() => {
            this.savesInFlight.delete(underlying);
            if (timedOut && repairSnapshot !== undefined) {
                this.repairStoreAfterLateSave(repairSnapshot);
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
                // HB-676 addendum 49: a throwing injected
                // clearTimer in this finally used to replace the
                // save outcome and surface mislabelled as a
                // credentials-save failure.
                try {
                    this.clearTimer(timer);
                }
                catch {
                    // The save outcome above stands either way.
                }
            }
        }
    }
    /**
     * HB-924 add. 1 repair: a timed-out save landed late.
     * Re-persist the host's live credentials so the store matches
     * memory again. Skipped when this manager is disposed, when
     * the host has no credentials, and when the late write
     * already carries the live content in full. HB-924 addendum
     * 2: the comparison is full snapshot equality, not identity
     * alone — a late snapshot differing only in a session-sync
     * mark still regressed the store. The equality itself bounds
     * the repair chain (a repair landing identical to live draws
     * no further repair), so no already-repaired reference guard
     * stands in front of a second, distinct late landing.
     */
    repairStoreAfterLateSave(lateSnapshot) {
        if (this.closed) {
            return;
        }
        // HB-676 addendum 103: this runs from a promise
        // continuation — a throwing host read here would
        // orphan as an unhandled rejection. The repair is
        // best-effort; an unreadable host simply draws none.
        let live;
        try {
            live = this.hostGetCreds();
        }
        catch {
            return;
        }
        if (live === undefined || (0, creds_js_1.sameCredentialsSnapshot)(live, lateSnapshot)) {
            return;
        }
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
     * expirePending carries (HB-750 add. 2). HB-676 addendum
     * 103: a probe whose host read throws proves no
     * registration, so the rollback is still owed — the probe
     * failure is absorbed here (the failure gate's own
     * structured error stands) instead of escaping raw and
     * stranding the provisional set this rollback exists to
     * clear.
     */
    async rollbackUnlessRegistered(snapshot, stagedCode) {
        let intervened = false;
        try {
            intervened = this.registrationIntervened(stagedCode);
        }
        catch {
            intervened = false;
        }
        if (intervened) {
            return;
        }
        await this.rollbackTo(snapshot);
        // HB-819 add. 1: the probe above ran BEFORE the rollback
        // save — a registration that landed DURING that save was
        // overwritten by it (the rollback's save landed last), so
        // the store diverged from the live registered credentials
        // in memory. Re-check after the save lands and repair the
        // store with the live set, mirroring the post-save gate on
        // the success path. HB-676 addendum 103: a re-check
        // whose host read throws proves no late registration —
        // the rollback already landed and stands.
        let intervenedAfter = false;
        try {
            intervenedAfter = this.registrationIntervened(stagedCode);
        }
        catch {
            intervenedAfter = false;
        }
        if (intervenedAfter) {
            await this.repairStoreWithLiveCreds();
        }
    }
    /** Persist the live credentials back over a store a racing save overwrote; best-effort (HB-819 add. 1). */
    async repairStoreWithLiveCreds() {
        // HB-676 addendum 103: the repair read is best-effort
        // like the repair save — a throwing host read must
        // not escape the rollback that already landed.
        let live;
        try {
            live = this.hostGetCreds();
        }
        catch {
            return;
        }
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
        // HB-676 addendum 103: the probe read runs through
        // callHostSync, so a throwing host surfaces the
        // structured pairing-host-failed verdict; callers
        // that must not strand staged credentials catch it
        // and roll back (see rollbackUnlessRegistered).
        const live = this.hostGetCreds();
        // The live set's own field reads take the same
        // structured verdict — a throwing getter on the
        // host's credentials object is a host read failure,
        // not a raw escape from the probe.
        return this.callHostSync(() => {
            if (live === undefined) {
                return false;
            }
            // HB-819 addendum 4: every field is read
            // exactly once and judged from those
            // locals. The previous shape read
            // pairingCode here and again inside
            // hasProvisionalPairingMarkers — a getter
            // flipping its answer between the reads
            // ('ZZZZZZZZ', then the staged code) made
            // a genuine intervening registration read
            // as the staged set, and the rollback
            // overwrote it.
            const livePairingCode = live.pairingCode;
            const liveEphemeral = live.pairingEphemeralKeyPair;
            const liveRef = live.pairingCodeRef;
            const liveGeneratedAt = live.pairingCodeGeneratedAt;
            const liveMe = live.me;
            // The marker judged here is THIS request's
            // staged marker set, from the same single
            // reads: the staged code itself, or its
            // companion ephemeral/ref/stamp. A foreign
            // code string beside a valid registered
            // `me` is no coherent provisional set (the
            // creds boundary refuses code-without-
            // ephemeral), so it cannot veto the
            // intervention verdict the way the second
            // read used to.
            const hasMarkers = livePairingCode === stagedCode || liveEphemeral !== undefined || liveRef !== undefined || liveGeneratedAt !== undefined;
            // HB-819 addendum 3: `me` counts as a
            // registration only as a record carrying a
            // valid registered identity id. A garbage
            // live set ({ me: null }) passed the old
            // `!== undefined` probe, read as a foreign
            // registration, and stranded the staged
            // provisional set with no pending state
            // and no expiry.
            const meId = liveMe && typeof liveMe === 'object' && !isArrayValue(liveMe) ? liveMe.id : undefined;
            const registeredMe = typeof meId === 'string' &&
                (/^[1-9]\d{5,14}(?::\d{1,5})?@(s\.whatsapp\.net|hosted)$/.test(meId) || /^[1-9]\d*(?::\d{1,5})?@(lid|hosted\.lid)$/.test(meId));
            return livePairingCode !== stagedCode && registeredMe && !hasMarkers;
        }, 'getCreds');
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
    /**
     * HB-1050 addendum 4: the snapshot a rollback restores.
     * The pre-request snapshot predates any advSecretKey
     * the QR channel minted and persisted while the code
     * was pending — restoring it verbatim stripped the mint
     * out from under an already-issued (possibly scanned)
     * QR, whose device-identity verification then failed
     * against the live set forever. The adv secret is
     * identity material, not provisional pairing state: a
     * live mint the snapshot lacks rides the restore. A
     * live set that cannot be read or whose adv the creds
     * boundary refuses falls back to the plain snapshot.
     */
    rollbackSnapshot(snapshot) {
        const restored = (0, creds_js_1.snapshotCredentials)(snapshot);
        let liveAdv;
        try {
            const live = this.hostGetCreds();
            liveAdv = live?.advSecretKey;
        }
        catch {
            return restored;
        }
        if (liveAdv === undefined) {
            return restored;
        }
        // HB-1050 addendum 5: the live adv rides the restore
        // whenever it differs from the snapshot's — a mint
        // (addendum 4) and a rotation alike. Restoring the
        // snapshot's adv A verbatim after the live set
        // rotated to B discarded the rotated identity
        // secret, and a QR issued under B then failed
        // device-identity verification against the restored
        // set forever. An unreadable or boundary-refused
        // live adv falls back to the plain snapshot.
        if (restored.advSecretKey !== undefined) {
            let same = false;
            try {
                same =
                    isByteArray(liveAdv) &&
                        intrinsicByteLength(liveAdv) === intrinsicByteLength(restored.advSecretKey) &&
                        restored.advSecretKey.every((byte, index) => byte === liveAdv[index]);
            }
            catch {
                same = false;
            }
            if (same) {
                return restored;
            }
        }
        try {
            return (0, creds_js_1.snapshotCredentials)({ ...restored, advSecretKey: liveAdv });
        }
        catch {
            return restored;
        }
    }
    async rollbackTo(snapshot) {
        const restored = snapshot ? this.rollbackSnapshot(snapshot) : undefined;
        // HB-676 addendum 137: the restore write used to throw
        // structured out of rollbackTo — dispose rejected
        // before draining in-flight saves, and expiry (pending
        // already cleared) stranded the provisional set with
        // no timer. A setCreds failure is absorbed like a
        // persist failure: the restore is retried once, and
        // the snapshot is still persisted below so the store
        // converges even when the host refuses the in-memory
        // write.
        try {
            this.hostSetCreds(restored ? (0, creds_js_1.snapshotCredentials)(restored) : undefined);
        }
        catch {
            try {
                this.hostSetCreds(restored ? (0, creds_js_1.snapshotCredentials)(restored) : undefined);
            }
            catch {
                // The persist below still lands the restored
                // set in the store.
            }
        }
        if (restored) {
            try {
                await this.saveCredsBounded((0, creds_js_1.snapshotCredentials)(restored));
                // HB-1050 addendum 2: the restored set is
                // persisted — announce it so no earlier
                // creds event keeps naming the replaced set.
                try {
                    this.host.onCredsRestored?.((0, creds_js_1.snapshotCredentials)(restored));
                }
                catch {
                    // The announcement is observational; the
                    // rollback itself already landed.
                }
            }
            catch {
                // See the note above: in-memory state is already restored.
            }
        }
    }
}
exports.PairingCodeManager = PairingCodeManager;
//# sourceMappingURL=pairing-code.js.map