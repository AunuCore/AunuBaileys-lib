"use strict";
// IQ transport helper shared by the L5 domain services.
//
// Every domain method in this layer is built on one pattern: build an
// iq stanza, hand it to SessionPort.query (the facade fills the id and
// matches the response), then parse the response defensively. Two
// invariants live here so no domain re-implements them badly:
//
// - a response stanza of type "error" (or carrying an <error> child)
//   always becomes a KernelError with code 'iq/error' that carries the
//   stanza's own code/text — never a fabricated success;
// - an empty or wrongly-shaped response is a structured error, never
//   an empty result dressed up as success.
Object.defineProperty(exports, "__esModule", { value: true });
exports.unsupportedError = exports.IqClient = exports.MAX_IQ_XMLNS_LENGTH = exports.MAX_IQ_TARGET_LENGTH = exports.MAX_IQ_EXTRA_ATTR_VALUE_LENGTH = exports.MAX_IQ_EXTRA_ATTR_KEY_LENGTH = exports.MAX_IQ_EXTRA_ATTRS = exports.requireIqResult = exports.assertIqOk = exports.stanzaErrorOf = exports.sanitizeLimit = exports.sanitizeInt = exports.attrOf = exports.childText = exports.participantIdOf = exports.barePhonePnAddressOf = exports.textOf = exports.childrenNamed = exports.childOf = exports.childrenOf = exports.isCleanIdentifier = exports.MAX_IDENTIFIER_LENGTH = exports.GROUP_SERVER_JID = exports.isServerJid = exports.SERVER_JID = void 0;
exports.iterateChildren = iterateChildren;
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
// HB-1004 addendum 231: `Array.isArray` runs a revoked
// proxy's getPrototypeOf trap and throws a raw TypeError;
// a value that cannot answer its own shape is not an
// array, so the structured refusal (or the walk's
// no-children verdict) speaks instead of the raw throw.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 231: a revoked port object answers
// typeof 'object' and is not an array, so the shape
// verdict alone would accept a port whose every read
// throws. Liveness (the prototype read a revoked proxy
// cannot answer) is part of the port verdict.
const isLiveValue = (value) => {
    try {
        Object.getPrototypeOf(value);
        return true;
    }
    catch {
        return false;
    }
};
/** HB-1004 addendum 211: a revoked-proxy error makes the catch-block instanceof throw raw; an unprobeable value is not a KernelError. */
const isKernelErrorValue = (value) => {
    try {
        return value instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
/**
 * Whether a value carries the definitive failure fields —
 * acknowledged false, or a non-empty error/errors field —
 * beside whatever material it also carries. The same field
 * judgement the messages service applies to its host
 * answers; an empty error spelling (undefined/null/false/
 * 0/''/[]) states nothing, and a throwing accessor is a
 * failure verdict, never a raw throw out of the predicate.
 * fix2167 judged the iq result node with it; fix2506–2508
 * and fix2533 extend the same judgement to the port, the
 * request layers, the answer's content carrier and mex
 * result layers, and the answer Promise itself.
 */
const hasDefinitiveFailureFields = (value) => {
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
        return false;
    }
    try {
        const record = value;
        if (record['acknowledged'] === false) {
            return true;
        }
        const errors = record['errors'];
        if (Array.isArray(errors) ? errors.length > 0 : errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '') {
            return true;
        }
        const error = record['error'];
        return error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(Array.isArray(error) && error.length === 0);
    }
    catch {
        return true;
    }
};
/**
 * The server address most iq namespaces are addressed to.
 * HB-1035 addendum 32, correcting addendum 14: the canonical
 * spelling is the bare domain 's.whatsapp.net', which the
 * encoder writes as a JID pair with an empty user
 * (fa 00 03) — the byte form the recorded donor encoder emits
 * for server-bound iq `to`. Addendum 14 read the same address
 * as the single dictionary token (0x03); the addendum-32
 * donor dive refuted the token reading. Inbound stanzas
 * decode `from` as the JID-pair spelling ('@s.whatsapp.net'),
 * and response binding strips '@' on both sides, so the two
 * spellings bind to each other.
 */
exports.SERVER_JID = 's.whatsapp.net';
/** True for the server address in either spelling ('s.whatsapp.net' canonical, '@s.whatsapp.net' as inbound JID pairs decode) — HB-1029, HB-1035 addenda 14/32. */
const isServerJid = (value) => value === exports.SERVER_JID || value === '@s.whatsapp.net';
exports.isServerJid = isServerJid;
/** The group server address used by group-level iq addressing — the bare domain, encoded as a JID pair with empty user like SERVER_JID (HB-1035 addendum 32). */
exports.GROUP_SERVER_JID = 'g.us';
// ---- identifier shape --------------------------------------------------------
// HB-1018 addendum 24 / HB-982 addendum 17: the whitespace-only guards
// across the domain services let C0/DEL control bytes (which are not
// \s) ride into ghost metadata, rosters, stanzas and patch indexes,
// and no identifier carried a length cap, so a megabyte-long id
// departed verbatim and was embedded whole in error context. One
// shared predicate: a clean identifier is a non-empty string of at
// most MAX_IDENTIFIER_LENGTH chars with no whitespace or control
// byte anywhere. Display text keeps its trim-empty guard elsewhere.
exports.MAX_IDENTIFIER_LENGTH = 256;
const IDENTIFIER_FORBIDDEN = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const isCleanIdentifier = (value) => typeof value === 'string' &&
    value.length > 0 &&
    value.length <= exports.MAX_IDENTIFIER_LENGTH &&
    !IDENTIFIER_FORBIDDEN.test(value);
exports.isCleanIdentifier = isCleanIdentifier;
// ---- guarded node access ---------------------------------------------------
/**
 * HB-982 addendum 8 / HB-1004 addendum 60: the child helpers used to
 * filter the WHOLE content array (re-reading node.content and every
 * entry's tag) before callers sliced to their cap, and childOf
 * rescanned from zero per tag — a 100k-participant group node cost
 * ~20 full scans in one parse. Content is snapshotted once, entries
 * are walked directly, and a cap stops the walk as soon as it is
 * filled. iterateChildren yields each guarded entry with its tag
 * read exactly once, for single-pass parsers.
 */
/**
 * HB-982 addendum 111: junk entries were free — a
 * non-object entry (or a wrong-tag child in the
 * scanners below) never counted against any budget, so
 * a hostile iterator could spin the walk without bound
 * and a target buried behind junk was reached only
 * after unbounded work. Every step of the walk now
 * counts: the iterator itself is bounded, and the
 * tag scanners share an examined budget.
 */
const MAX_CHILD_STEPS = 131_072;
const MAX_CHILD_EXAMINED = 8192;
function* iterateChildren(node) {
    if (!node) {
        return;
    }
    // HB-1004 addenda 136/143: a throwing content/tag/iterator
    // getter on a wire-shaped node reads as "no (further)
    // children" — the guarded-access contract of this section —
    // instead of escaping raw into the parser above.
    let content;
    try {
        content = node.content;
    }
    catch {
        return;
    }
    if (!isArrayValue(content)) {
        return;
    }
    // fix2508: a content array carrying a definitive
    // refusal field is a refused container — it yields no
    // children, like an absent one, instead of handing its
    // entries to the parser as authoritative.
    if (hasDefinitiveFailureFields(content)) {
        return;
    }
    let iterator;
    try {
        iterator = content[Symbol.iterator]();
    }
    catch {
        return;
    }
    let steps = 0;
    for (;;) {
        steps += 1;
        if (steps > MAX_CHILD_STEPS) {
            return;
        }
        // HB-1004 addendum 158: the step's own done/value reads
        // sat outside the guard, so a host-assembled iterator
        // answering null — or a step whose done/value getter
        // throws — escaped raw past the "no (further)
        // children" contract above. The reads share the
        // next() guard, and a non-object step ends the walk.
        let step;
        try {
            step = iterator.next();
        }
        catch {
            return;
        }
        if (typeof step !== 'object' || step === null) {
            return;
        }
        let entry;
        try {
            if (step.done) {
                return;
            }
            entry = step.value;
        }
        catch {
            return;
        }
        // HB-975 addendum 40: an array carrying node
        // properties is no child node — it decrypted and
        // committed as an <enc> entry.
        if (typeof entry !== 'object' || entry === null || isArrayValue(entry)) {
            continue;
        }
        const child = entry;
        let tag;
        try {
            tag = child.tag;
        }
        catch {
            continue;
        }
        if (typeof tag === 'string') {
            yield { tag, node: child };
        }
    }
}
/** Children of a node (at most cap), or an empty list when the node carries none. */
const childrenOf = (node, cap = Number.POSITIVE_INFINITY) => {
    const children = [];
    if (cap <= 0) {
        return children;
    }
    for (const { node: entry } of iterateChildren(node)) {
        children.push(entry);
        if (children.length >= cap) {
            break;
        }
    }
    return children;
};
exports.childrenOf = childrenOf;
/** First child with the given tag, guarded; stops at the match. HB-982 addendum 111: every examined child counts — wrong-tag junk ahead of the target is bounded work, not free. */
const childOf = (node, tag) => {
    let examined = 0;
    for (const entry of iterateChildren(node)) {
        examined += 1;
        if (examined > MAX_CHILD_EXAMINED) {
            break;
        }
        if (entry.tag === tag) {
            return entry.node;
        }
    }
    return undefined;
};
exports.childOf = childOf;
/** All children with the given tag (at most cap), guarded. HB-982 addendum 111: the examined budget scales with the cap so a small cap still scans past a bounded junk prefix. */
const childrenNamed = (node, tag, cap = Number.POSITIVE_INFINITY) => {
    const children = [];
    if (cap <= 0) {
        return children;
    }
    const examinedBudget = Number.isFinite(cap) ? Math.max(cap, Math.min(cap * 32, MAX_CHILD_EXAMINED)) : MAX_CHILD_EXAMINED;
    let examined = 0;
    for (const entry of iterateChildren(node)) {
        examined += 1;
        if (examined > examinedBudget) {
            break;
        }
        if (entry.tag === tag) {
            children.push(entry.node);
            if (children.length >= cap) {
                break;
            }
        }
    }
    return children;
};
exports.childrenNamed = childrenNamed;
/** Text payload of a node: string content, or UTF-8 decoded bytes. */
const textOf = (node) => {
    if (!node) {
        return undefined;
    }
    // fix2508: a node carrying a definitive refusal field
    // states no text payload, like an absent one.
    if (hasDefinitiveFailureFields(node)) {
        return undefined;
    }
    // HB-1004 addendum 60: snapshot content once — re-reading it per
    // branch let a flipping getter change the answer's type mid-check.
    // HB-1004 addendum 143: a throwing content getter reads as no
    // text payload, like an absent one.
    let content;
    try {
        content = node.content;
    }
    catch {
        return undefined;
    }
    if (typeof content === 'string') {
        return content;
    }
    // fix2508: bytes (or an array) carrying a definitive
    // refusal field state no text payload either.
    if (hasDefinitiveFailureFields(content)) {
        return undefined;
    }
    // HB-1004 addendum 204: the instanceof/decode pair sat
    // outside any guard — a proxy-wrapped or revoked view
    // threw raw out of a helper whose contract is "no text
    // payload -> undefined", like the attrOf read below.
    try {
        if (content instanceof Uint8Array) {
            return new TextDecoder().decode(content);
        }
    }
    catch {
        return undefined;
    }
    return undefined;
};
exports.textOf = textOf;
/**
 * HB-849 addendum 20: a bare phone_number is a formatted
 * number, not a digit mine — extracting every digit from
 * 'abc123def' fabricated the PN 123@s.whatsapp.net (and
 * the LID slot beside it locked onto the same ghost).
 * The bare form takes the phone-format alphabet only:
 * digits with an optional leading '+' and space/dot/
 * dash/parenthesis grouping; a letter anywhere refuses
 * the value. The extracted digits then take the same
 * canonical cap as every roster identity (a leading-zero
 * spelling does not qualify). This one predicate is the
 * identity source and the roster field gate alike, so a
 * spaced number the source accepts is the number the
 * field surfaces — one person, one roster slot.
 */
const barePhonePnAddressOf = (value) => {
    if (value === undefined || value.length > exports.MAX_IDENTIFIER_LENGTH || !/^\+?[0-9(][0-9 .()-]*$/.test(value)) {
        return undefined;
    }
    const digits = value.replace(/\D/g, '');
    return /^(?:0|[1-9][0-9]{0,31})$/.test(digits) ? `${digits}@s.whatsapp.net` : undefined;
};
exports.barePhonePnAddressOf = barePhonePnAddressOf;
/**
 * Resolve the participant id carried by a wire node: the `jid`
 * attribute wins, then `phone_number` normalised to a phone JID (a
 * bare digit string is not routable, so it never leaks downstream as
 * an id), then `lid`. Absent all three, the node names no participant.
 */
const participantIdOf = (node) => {
    // HB-1018 addendum 2: a whitespace-only attribute names no
    // participant — it used to pass through verbatim, so a ghost
    // ' ' participant was emitted and entered the roster. Each
    // branch treats trim-empty as absent, the empty pattern.
    // HB-1018 addendum 24: internal whitespace and C0/DEL control
    // bytes name nobody either — '6281 11@…' entered the roster
    // verbatim under the trim-only guard. A jid/lid must be a clean
    // identifier; a bare phone number may still carry formatting
    // spaces (digits are extracted) but never control bytes.
    // HB-682 addendum 2: a participant identity is bound to
    // the user domains — a channel/group/broadcast address in
    // a participant slot names no participant, yet it used to
    // be emitted and entered rosters as a ghost member. A
    // wrong-domain value falls through to the next identity
    // source instead of being returned.
    // HB-849 addendum 6: the userpart's canonical spelling was
    // never checked — a leading-zero participant
    // ('00628111@s.whatsapp.net', '00123@lid') entered rosters
    // verbatim as a ghost member no canonical lookup could
    // match, and a device suffix split one member into two
    // roster entries. A participant is a decimal userpart in
    // canonical spelling, device-stripped; a non-canonical
    // value falls through to the next identity source.
    const canonicalUserAddress = (value) => {
        const kind = (0, identity_js_1.classifyAddress)(value);
        if (kind !== 'user-pn' && kind !== 'user-lid') {
            return undefined;
        }
        const parsed = (0, jid_js_1.parseJid)(value);
        if (parsed === undefined || !/^(?:0|[1-9][0-9]{0,31})$/.test(parsed.user)) {
            return undefined;
        }
        return `${parsed.user}@${parsed.server}`;
    };
    const jid = (0, exports.attrOf)(node, 'jid');
    if ((0, exports.isCleanIdentifier)(jid)) {
        const canonical = canonicalUserAddress(jid);
        if (canonical !== undefined) {
            return canonical;
        }
    }
    const phoneNumber = (0, exports.attrOf)(node, 'phone_number');
    if (phoneNumber && phoneNumber.length <= exports.MAX_IDENTIFIER_LENGTH && !/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(phoneNumber)) {
        if (phoneNumber.includes('@')) {
            if ((0, exports.isCleanIdentifier)(phoneNumber)) {
                const canonical = canonicalUserAddress(phoneNumber);
                if (canonical !== undefined) {
                    return canonical;
                }
            }
        }
        else {
            // HB-849 addendum 20: the bare branch takes
            // the phone-format alphabet — letters no
            // longer mine digits into a fabricated PN.
            const bare = (0, exports.barePhonePnAddressOf)(phoneNumber);
            if (bare !== undefined) {
                return bare;
            }
        }
    }
    const lid = (0, exports.attrOf)(node, 'lid');
    if ((0, exports.isCleanIdentifier)(lid) && (0, identity_js_1.classifyAddress)(lid) === 'user-lid') {
        return canonicalUserAddress(lid);
    }
    return undefined;
};
exports.participantIdOf = participantIdOf;
/** Text payload of the first child with the given tag. */
const childText = (node, tag) => {
    return (0, exports.textOf)((0, exports.childOf)(node, tag));
};
exports.childText = childText;
/** A string attribute, or undefined when absent/not a string. */
const attrOf = (node, name) => {
    // HB-1004 addenda 136/143: a throwing attrs getter reads as
    // an absent attribute — parsers above already refuse or omit
    // on absence, structurally.
    let value;
    try {
        value = node?.attrs?.[name];
    }
    catch {
        return undefined;
    }
    return typeof value === 'string' && value.length > 0 ? value : undefined;
};
exports.attrOf = attrOf;
/**
 * Sanitise a wire number: non-finite or out-of-range input collapses to
 * the fallback instead of leaking NaN/Infinity downstream.
 */
const sanitizeInt = (value, fallback, min = 0, max = Number.MAX_SAFE_INTEGER) => {
    const num = typeof value === 'string' ? Number(value) : typeof value === 'number' ? value : NaN;
    if (!Number.isFinite(num)) {
        return fallback;
    }
    return Math.min(max, Math.max(min, Math.trunc(num)));
};
exports.sanitizeInt = sanitizeInt;
/** Sanitise a caller-supplied count/limit into a bounded positive int. */
const sanitizeLimit = (value, fallback, max) => {
    if (value === undefined || !Number.isFinite(value)) {
        return fallback;
    }
    return Math.min(max, Math.max(1, Math.trunc(value)));
};
exports.sanitizeLimit = sanitizeLimit;
/**
 * HB-1018 addendum 95: the stanza error code/text rode
 * verbatim into the KernelError message and context — a
 * newline-bearing 5000-char text injected log lines into
 * every host surface printing the error and bloated its
 * context without bound (the HB-1032 token class). The
 * code passes only as a short plain token; the text is
 * control-stripped and capped before it enters any error.
 */
const MAX_ERROR_CODE_LENGTH = 64;
const MAX_ERROR_TEXT_LENGTH = 256;
const ERROR_TEXT_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const sanitizeErrorCode = (value) => value !== undefined && value.length <= MAX_ERROR_CODE_LENGTH && /^[A-Za-z0-9_.:-]+$/.test(value) ? value : undefined;
const sanitizeErrorText = (value) => {
    if (value === undefined) {
        return undefined;
    }
    // HB-1018 addendum 119: cap through the kernel renderer so a
    // slice between surrogate halves drops whole, never U+FFFD.
    const cleaned = (0, safe_render_js_1.sliceWellFormed)(value.replace(ERROR_TEXT_FORBIDDEN, ' ').replace(/\s+/g, ' ').trim(), MAX_ERROR_TEXT_LENGTH).trim();
    return cleaned.length > 0 ? cleaned : undefined;
};
/** Extract the <error> child of a stanza, if it carries one. */
const stanzaErrorOf = (node) => {
    if (!node) {
        return undefined;
    }
    const errorNode = (0, exports.childOf)(node, 'error');
    // HB-1004 addendum 187: the attrs read was unguarded — a
    // throwing attrs getter escaped raw from a predicate whose
    // contract is "no error shape -> undefined". An unreadable
    // type proves no error stanza.
    let type;
    try {
        type = node.attrs?.type;
    }
    catch {
        type = undefined;
    }
    if (!errorNode && type !== 'error') {
        return undefined;
    }
    const source = errorNode ?? node;
    const info = {};
    const code = sanitizeErrorCode((0, exports.attrOf)(source, 'code'));
    if (code !== undefined) {
        info.code = code;
    }
    const text = sanitizeErrorText((0, exports.attrOf)(source, 'text'));
    if (text !== undefined) {
        info.text = text;
    }
    return info;
};
exports.stanzaErrorOf = stanzaErrorOf;
/** Throw the structured 'iq/error' for a stanza, when it is an error stanza. */
const assertIqOk = (node, operation) => {
    const info = (0, exports.stanzaErrorOf)(node);
    if (info) {
        throw new errors_js_1.KernelError('iq/error', `${operation} failed on the server${info.text ? `: ${info.text}` : ''}`, {
            operation,
            ...(info.code !== undefined ? { stanzaCode: info.code } : {}),
            ...(info.text !== undefined ? { stanzaText: info.text } : {})
        });
    }
};
exports.assertIqOk = assertIqOk;
/** A response that is missing or not an iq stanza is a structured failure. */
const requireIqResult = (node, operation) => {
    // HB-1004 addendum 187: a throwing tag getter escaped raw
    // instead of this function's structured verdict.
    let tag;
    try {
        tag = node && typeof node === 'object' ? node.tag : undefined;
    }
    catch {
        tag = undefined;
    }
    if (!node || typeof node !== 'object' || tag !== 'iq') {
        throw new errors_js_1.KernelError('iq/invalid-response', `${operation} received no usable iq response`, { operation });
    }
    // fix2167 (HB-1056 addendum 8): an iq result carrying the
    // definitive failure fields beside lawful content is an
    // answer its port marked failed — processing it pinned a
    // peer identity from a refused bundle fetch, while the
    // type:'error' spelling of the same answer refused. It
    // is no usable response, judged here so every iq surface
    // inherits the verdict instead of re-deriving it.
    if (hasDefinitiveFailureFields(node)) {
        throw new errors_js_1.KernelError('iq/invalid-response', `${operation} received an iq result its port marked failed`, { operation });
    }
    // fix2508: the judgement stopped at the top node — a
    // lawful answer whose content carrier (the children
    // array or the bytes body) carried the definitive
    // fields was still accepted as a result. The carrier
    // takes the same verdict; the children themselves stay
    // the domain parser's call, so a lawful candidate
    // behind a refused one still wins there.
    let content;
    try {
        content = node.content;
    }
    catch {
        content = undefined;
    }
    if (hasDefinitiveFailureFields(content)) {
        throw new errors_js_1.KernelError('iq/invalid-response', `${operation} received an iq result whose content its port marked failed`, { operation });
    }
    (0, exports.assertIqOk)(node, operation);
    return node;
};
exports.requireIqResult = requireIqResult;
// ---- the client --------------------------------------------------------------
/** HB-982 addendum 188 (fix1551): bounds on one queryIq stanza's caller-built attributes and address fields. */
exports.MAX_IQ_EXTRA_ATTRS = 64;
exports.MAX_IQ_EXTRA_ATTR_KEY_LENGTH = 128;
exports.MAX_IQ_EXTRA_ATTR_VALUE_LENGTH = 1024;
exports.MAX_IQ_TARGET_LENGTH = 512;
exports.MAX_IQ_XMLNS_LENGTH = 256;
class IqClient {
    port;
    /**
     * HB-1004 addendum 211: the port.query slot,
     * snapshotted and bound at construction — every
     * query read it live off the port, so a getter
     * flipping after construction (or a mutated shared
     * port) threw raw out of queryIq/queryMex.
     */
    queryPort;
    constructor(port) {
        this.port = port;
        // HB-850: refuse a missing port at construction with a
        // structured error instead of letting the first query throw
        // a raw TypeError (mirrors the HB-776/HB-785 service guards).
        // Every service that builds its client here (newsletter,
        // mex-transport, privacy, business, …) inherits the guard.
        if (typeof port !== 'object' || port === null || isArrayValue(port) || !isLiveValue(port)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'IqClient requires a session port', {});
        }
        // fix2506: only liveness was judged — a lawful port
        // record carrying a definitive refusal field was
        // accepted and bound. It takes the same verdict an
        // error-only port takes.
        if (hasDefinitiveFailureFields(port)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'IqClient port carried a definitive refusal field', {});
        }
        let querySlot;
        try {
            querySlot = port.query;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'IqClient port.query could not be read', {});
        }
        if (typeof querySlot !== 'function' || !isLiveValue(querySlot)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'IqClient port.query must be a function', {});
        }
        // fix2506: the query slot takes the same definitive
        // judgement as the port record carrying it.
        if (hasDefinitiveFailureFields(querySlot)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'IqClient port.query carried a definitive refusal field', {});
        }
        try {
            this.queryPort = querySlot.bind(port);
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'IqClient port.query could not be bound', {});
        }
    }
    /**
     * HB-1004 addendum 211: run the bound query slot
     * wrapped — a host query throwing synchronously at
     * call time escaped raw; a structured failure passes
     * through, anything else is the iq query verdict. A
     * rejection of the returned promise is the query's
     * own failure and travels as-is: the domain layers
     * above wrap it with their context (partial
     * outcomes, the original error), and re-wrapping it
     * here would replace both.
     */
    async runQuery(node, timeoutMs) {
        let result;
        try {
            result = this.queryPort(node, timeoutMs);
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('iq/query-failed', 'the session port threw when an iq query was sent', {});
        }
        // fix2533/fix2534: the answer node was judged, the
        // Promise carrying it was not — a lawful metadata
        // node inside a Promise carrying a definitive
        // refusal field was accepted, cached and emitted.
        // The Promise takes the slot's invalid-response
        // verdict before adoption; it is settled first so
        // its rejection cannot orphan.
        if (hasDefinitiveFailureFields(result)) {
            (0, thenable_js_1.settleThenable)(result);
            throw new errors_js_1.KernelError('iq/invalid-response', 'the session port answer carried a definitive refusal field', {});
        }
        return (0, thenable_js_1.adoptThenable)(result);
    }
    /** Build one iq stanza, send it through the port, and validate the reply. */
    async queryIq(request) {
        // HB-1004 addendum 257: the request was dereferenced
        // verbatim — a null request, a non-array children, a
        // revoked children list or a throwing extraAttrs
        // getter escaped raw, and wrong-typed fields were
        // dropped by the encoder into a stanza nobody asked
        // for. The request shape is judged and snapshotted
        // here, before any stanza is built.
        const invalid = (message) => {
            throw new errors_js_1.KernelError('service/invalid-request', message, {});
        };
        if (typeof request !== 'object' || request === null || isArrayValue(request) || !isLiveValue(request)) {
            invalid('queryIq requires a request object');
        }
        // fix2507: a lawful request record carrying a
        // definitive refusal field was still sent and
        // answered. It takes the same verdict an error-only
        // request takes, before any stanza is built.
        if (hasDefinitiveFailureFields(request)) {
            invalid('queryIq request carried a definitive refusal field');
        }
        const readField = (read) => {
            try {
                return read();
            }
            catch (error) {
                if (isKernelErrorValue(error)) {
                    throw error;
                }
                return invalid('queryIq request could not be read (an accessor threw)');
            }
        };
        const to = readField(() => request.to);
        const type = readField(() => request.type);
        const xmlns = readField(() => request.xmlns);
        const timeoutMs = readField(() => request.timeoutMs);
        // HB-982 addendum 188 (fix1551): the target and
        // namespace carried no length cap — a 100,000-char
        // value rode the stanza whole. Both take the
        // identifier-scale caps their wire roles allow.
        if (typeof to !== 'string' || to.length === 0 || to.length > exports.MAX_IQ_TARGET_LENGTH) {
            invalid('queryIq requires a non-empty string target within the length cap');
        }
        if (type !== 'get' && type !== 'set') {
            invalid('queryIq type must be get or set');
        }
        if (typeof xmlns !== 'string' || xmlns.length === 0 || xmlns.length > exports.MAX_IQ_XMLNS_LENGTH) {
            invalid('queryIq requires a non-empty string xmlns within the length cap');
        }
        if (timeoutMs !== undefined && (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0)) {
            invalid('queryIq timeoutMs must be a finite non-negative number when present');
        }
        const snapshotChild = (child) => {
            if (typeof child !== 'object' || child === null || isArrayValue(child) || !isLiveValue(child)) {
                invalid('queryIq children must be stanza nodes');
            }
            const tag = readField(() => child.tag);
            if (typeof tag !== 'string' || tag.length === 0) {
                invalid('queryIq children must carry a non-empty string tag');
            }
            // fix2507: the child node and its content
            // carrier take the same definitive judgement
            // as the request record carrying them.
            if (hasDefinitiveFailureFields(child)) {
                invalid('queryIq child carried a definitive refusal field');
            }
            const childContent = readField(() => child.content);
            if (hasDefinitiveFailureFields(childContent)) {
                invalid('queryIq child content carried a definitive refusal field');
            }
            return child;
        };
        const content = [];
        const children = readField(() => request.children);
        const child = readField(() => request.child);
        if (children !== undefined) {
            if (!isArrayValue(children)) {
                invalid('queryIq children must be an array when present');
            }
            // fix2507: the children array itself takes the
            // same definitive judgement as its entries.
            if (hasDefinitiveFailureFields(children)) {
                invalid('queryIq children carried a definitive refusal field');
            }
            try {
                let examined = 0;
                for (const entry of children) {
                    examined += 1;
                    if (examined > 8192) {
                        invalid('queryIq accepts at most 8192 children');
                    }
                    content.push(snapshotChild(entry));
                }
            }
            catch (error) {
                if (isKernelErrorValue(error)) {
                    throw error;
                }
                invalid('queryIq children could not be read (an accessor threw)');
            }
        }
        else if (child !== undefined) {
            content.push(snapshotChild(child));
        }
        const extraAttrsRaw = readField(() => request.extraAttrs);
        const extraAttrs = {};
        if (extraAttrsRaw !== undefined) {
            if (typeof extraAttrsRaw !== 'object' || extraAttrsRaw === null || isArrayValue(extraAttrsRaw) || !isLiveValue(extraAttrsRaw)) {
                invalid('queryIq extraAttrs must be an object when present');
            }
            // HB-1004 addendum 360 (fix1550): extraAttrs
            // spread AFTER the validated to/type/xmlns,
            // so {type:'set', to:'123@g.us', xmlns:'evil'}
            // silently re-aimed a judged get stanza —
            // the addendum 257 validation judged fields
            // the stanza never carried. The reserved
            // keys refuse here, so the spread below can
            // only add attributes, never replace the
            // validated ones.
            // HB-982 addendum 188 (fix1551): the entry
            // loop carried no bound — 5,000 entries and
            // a 100,000-char value rode the stanza whole
            // (children beside them cap at 8192). Entry
            // count, key length and value length cap
            // like every other caller-built collection.
            let keys = [];
            try {
                keys = Object.keys(extraAttrsRaw);
            }
            catch {
                invalid('queryIq extraAttrs could not be read (an accessor threw)');
            }
            if (keys.length > exports.MAX_IQ_EXTRA_ATTRS) {
                invalid(`queryIq extraAttrs carries at most ${exports.MAX_IQ_EXTRA_ATTRS} entries`);
            }
            for (const key of keys) {
                if (key === 'to' || key === 'type' || key === 'xmlns') {
                    invalid(`queryIq extraAttrs must not override the validated ${key} attribute`);
                }
                if (key.length === 0 || key.length > exports.MAX_IQ_EXTRA_ATTR_KEY_LENGTH) {
                    invalid('queryIq extraAttrs keys must be non-empty strings within the length cap');
                }
                const value = readField(() => extraAttrsRaw[key]);
                if (typeof value !== 'string' || value.length > exports.MAX_IQ_EXTRA_ATTR_VALUE_LENGTH) {
                    invalid('queryIq extraAttrs values must be strings within the length cap');
                }
                extraAttrs[key] = value;
            }
        }
        const node = {
            tag: 'iq',
            attrs: {
                to: to,
                type: type,
                xmlns: xmlns,
                ...extraAttrs
            },
            ...(content.length > 0 ? { content } : {})
        };
        const result = await this.runQuery(node, timeoutMs);
        return (0, exports.requireIqResult)(result, `${xmlns}:${type}`);
    }
    /**
     * Mex-style query: an iq to the server in the 'w:mex' namespace whose
     * <query> child carries a JSON { variables } body keyed by query_id;
     * the reply's <result> child is a JSON envelope { data, errors? } and
     * the payload lives under data[dataPath]. Any deviation — GraphQL
     * errors, non-JSON body, missing data path — is a structured error.
     */
    async queryMex(variables, queryId, dataPath) {
        // Serialise before the stanza is built: a circular structure or
        // a BigInt leaf makes JSON.stringify throw a raw TypeError, so
        // that failure is translated into a structured error here at
        // the boundary instead of escaping to the caller (HB-595).
        let body;
        try {
            body = JSON.stringify({ variables });
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'mex variables are not JSON-serialisable (circular structure or BigInt value)', {
                dataPath,
                queryId
            });
        }
        const result = await this.runQuery({
            tag: 'iq',
            attrs: { type: 'get', to: exports.SERVER_JID, xmlns: 'w:mex' },
            content: [
                {
                    tag: 'query',
                    attrs: { query_id: queryId },
                    content: new TextEncoder().encode(body)
                }
            ]
        });
        (0, exports.requireIqResult)(result, 'w:mex');
        const resultChild = (0, exports.childOf)(result, 'result');
        // fix2508: a lawful mex answer whose result child or
        // its content carrier (the bytes body) carried a
        // definitive refusal field still yielded its
        // payload. Both layers take the invalid-response
        // verdict the answer node itself takes.
        if (resultChild !== undefined) {
            let childContent;
            try {
                childContent = resultChild.content;
            }
            catch {
                childContent = undefined;
            }
            if (hasDefinitiveFailureFields(resultChild) || hasDefinitiveFailureFields(childContent)) {
                throw new errors_js_1.KernelError('iq/invalid-response', 'mex response result carried a definitive refusal field', { dataPath });
            }
        }
        const raw = (0, exports.textOf)(resultChild);
        if (raw === undefined || raw.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-response', 'mex response carried no result body', { dataPath });
        }
        let parsed;
        try {
            parsed = JSON.parse(raw);
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-response', 'mex response body was not valid JSON', { dataPath });
        }
        if (!parsed || typeof parsed !== 'object') {
            throw new errors_js_1.KernelError('service/invalid-response', 'mex response body was not an object', { dataPath });
        }
        const envelope = parsed;
        if (Array.isArray(envelope.errors) && envelope.errors.length > 0) {
            const first = envelope.errors[0];
            // HB-1018 addendum 95: the mex error message is
            // wire text like the stanza error text — it
            // takes the same control-strip and cap before
            // it enters the error message.
            const message = sanitizeErrorText(first && typeof first === 'object' && typeof first.message === 'string'
                ? first.message
                : undefined) ?? 'unknown mex error';
            throw new errors_js_1.KernelError('iq/error', `mex query failed: ${message}`, { dataPath, queryId });
        }
        if (!envelope.data || typeof envelope.data !== 'object') {
            throw new errors_js_1.KernelError('service/invalid-response', 'mex response carried no data object', { dataPath });
        }
        const payload = envelope.data[dataPath];
        if (payload === undefined) {
            throw new errors_js_1.KernelError('service/invalid-response', `mex response had no payload at "${dataPath}"`, { dataPath });
        }
        return payload;
    }
}
exports.IqClient = IqClient;
/** Build a structured unsupported error for an out-of-scope surface. */
const unsupportedError = (family, method, reason) => {
    return new errors_js_1.KernelError('service/unsupported', `${family}.${method} is not supported by this session layer: ${reason}`, {
        family,
        method,
        reason
    });
};
exports.unsupportedError = unsupportedError;
//# sourceMappingURL=iq.js.map