"use strict";
// PDO resend-key enumeration (D-1715-B) — LOCAL pure logic.
//
// Recorded facts this module implements (farmed donor diff, ledger
// entry D-1715-B): when a peer-data-operation resend looks a stored
// message up, one key is not enough — the stored record may sit under
// the alternate (LID/PN) form of the chat or of the participant, so
// the candidate keys enumerate the base key plus the alternate-form
// variants. The direction flag is computed from the participant when
// the caller does not know it: a participant matching one of the own
// identities (phone-number form or LID form, device suffix ignored)
// means fromMe. The D-1715-B delta itself: the quoted context's
// participant joins that computation as a fallback identity hint, and
// when the direction is genuinely UNCERTAIN (the caller supplied no
// fromMe at all) the enumeration ALSO carries the opposite-direction
// keys — the base key with the flipped flag, plus the
// alternate-chat variant with the flipped flag — because a resend
// answered under the wrong direction is a resend that never lands.
// The addendum to that delta completes the cross product: the
// alternate-participant variants (with and without the alternate
// chat) also join the opposite-direction set.
//
// Pure and synchronous: alternate forms arrive pre-resolved or via
// the caller's resolver callback (the same seam the recorded code
// used for its own alternate-JID resolution); no port, no I/O, no
// state. Duplicate candidates collapse, order is stable: base,
// alternate-participant, alternate-chat, both-alternates, then the
// opposite-direction pair when the direction is uncertain.
//
// HB-1063 (response-side hardening, recorded donor delta): the
// answer to a placeholder-resend request is trusted only from the
// account's own primary device, a request never names a message
// older than fourteen days, a response is correlated to its
// message key through the request id the request carried, and a
// response that arrives empty or undecodable surfaces as a
// 'messages.unrecoverable' event carrying its reason instead of
// leaving the placeholder pending forever. The verdicts below
// allocate that surface as pure functions beside the key
// enumeration; the receive pipeline owns the stanza plumbing.
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildPdoUnrecoverableEvent = exports.classifyPdoResponse = exports.correlatePdoResponse = exports.isPdoResponseFromPrimary = exports.isPdoMessageWithinAge = exports.PDO_MAX_AGE_SECONDS = exports.buildPdoResendKeys = void 0;
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const message_proto_js_1 = require("./message-proto.js");
/** Own identities accepted per enumeration (HB-982 addendum 13). */
const MAX_OWN_JIDS = 64;
// HB-1004 addendum 240: `instanceof` runs getPrototypeOf on
// the caught value, which throws afresh on a revoked proxy
// a host getter threw — inside the catches below that
// exist to produce the structured invalid-input verdict,
// the raw TypeError replaced it. A value that cannot
// answer the prototype question is not structured.
const isKernelErrorValue = (error) => {
    try {
        return error instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 241: Array.isArray throws on a revoked
// proxy too — the ownJids shape probe ran outside any try,
// so a revoked ownJids escaped raw instead of taking the
// structured refusal every other malformed ownJids takes.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 348: typeof alone answers 'function' for a
// revoked callable Proxy, yet every call on it throws.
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
/**
 * fix2358–fix2362 (HB-1063 addenda 9–13): whether lawful
 * PDO material carries the definitive failure fields —
 * acknowledged false, or a non-empty error/errors — beside
 * the material itself. Such material is a read its port
 * marked failed, so each site below gives it the verdict
 * malformed material already takes there instead of
 * trusting it. The empty spellings (0, '', []) stay
 * non-definitive, and an unreadable field is no data, not
 * a failure verdict.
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
// HB-953 addendum 2: candidate keys name stored messages —
// a remote chat must be a known digit chat domain and a
// participant (or own identity) a digit user address, the
// same bindings the receive pipeline stores under. Ghost
// domains used to enumerate verbatim, and a ghost
// participant matching a ghost own identity computed a
// fabricated fromMe.
const DIGIT_USER_PART = /^\d+$/;
// HB-953 addendum 6: the digit bindings carried no
// segment cap — a 200-digit userpart passed both, and a
// ghost participant matching a ghost own identity
// computed a fabricated fromMe (the addendum-2 hazard
// reopened by length). The cap counts significant
// digits (leading zeros strip first), mirroring the
// receive pipeline's capped segment discipline, so a
// leading-zero spelling still binds.
const isCappedDigitSegment = (segment) => DIGIT_USER_PART.test(segment) && /^(?:0|[1-9][0-9]{0,31})$/.test(segment.replace(/^0+(?=\d)/, ''));
/**
 * HB-858 addendum 24 (fix1292): user "0" is no account —
 * the receive bindings took the non-zero segment
 * (HB-688 addendum 4) while this copy stayed capped, so
 * a ghost participant matching a ghost own identity
 * computed a fabricated fromMe.
 */
const isNonZeroDigitSegment = (segment) => isCappedDigitSegment(segment) && segment.replace(/^0+(?=\d)/, '') !== '0';
const isDigitChatAddress = (jid) => {
    const parsed = (0, jid_js_1.parseJid)(jid);
    if (parsed === undefined) {
        return false;
    }
    switch ((0, identity_js_1.classifyAddress)(jid)) {
        case 'user-pn':
        case 'user-lid':
            // HB-953 addendum 8 (fix1295): the device
            // arms join the segment verdict — an
            // unkeyable suffix enumerated verbatim
            // into keys no stored record can sit
            // under (the receive pipeline's addendum
            // 19/22 verdicts).
            return isNonZeroDigitSegment(parsed.user) && (parsed.device === undefined || parsed.device <= 255);
        case 'newsletter':
            return isNonZeroDigitSegment(parsed.user) && (parsed.device === undefined || parsed.device === 0);
        case 'broadcast':
            // fix1295: the status broadcast is a real
            // remote a stored status message sits
            // under (the correlation snapshot already
            // names it so) — the enumeration refused
            // it, so a status placeholder could
            // correlate but never enumerate.
            return parsed.user === 'status' || isNonZeroDigitSegment(parsed.user);
        case 'group': {
            const segments = parsed.user.split('-');
            return segments.length <= 2 && segments.every(isNonZeroDigitSegment) && (parsed.device === undefined || parsed.device === 0);
        }
        default:
            return false;
    }
};
const isDigitUserAddress = (jid) => {
    const kind = (0, identity_js_1.classifyAddress)(jid);
    if (kind !== 'user-pn' && kind !== 'user-lid') {
        return false;
    }
    const parsed = (0, jid_js_1.parseJid)(jid);
    return parsed !== undefined && isNonZeroDigitSegment(parsed.user) && (parsed.device === undefined || parsed.device <= 255);
};
/**
 * fix1295 (HB-953 addendum 8): a participant whose user
 * segment binds but whose device suffix names no keyable
 * device (past 255) is not a ghost — the receive
 * pipeline's session derivation keeps the bare name for
 * an unkeyable device, so the stored record sits under
 * the bare participant. The enumeration normalises the
 * suffix away instead of refusing the whole lookup or
 * enumerating the verbatim suffix no record can sit
 * under. A segment that does not bind (zero, over-cap,
 * ghost domain) still refuses outright (addendum 6).
 */
const isUnkeyableDeviceUserAddress = (jid) => {
    const kind = (0, identity_js_1.classifyAddress)(jid);
    if (kind !== 'user-pn' && kind !== 'user-lid') {
        return false;
    }
    const parsed = (0, jid_js_1.parseJid)(jid);
    return parsed !== undefined && isNonZeroDigitSegment(parsed.user) && parsed.device !== undefined && parsed.device > 255;
};
const normalizeParticipantJid = (jid) => {
    const canonical = canonicalPdoJid(jid);
    if (!isUnkeyableDeviceUserAddress(jid)) {
        return canonical;
    }
    const parsed = (0, jid_js_1.parseJid)(canonical);
    return parsed === undefined ? canonical : `${parsed.user}@${parsed.server}`;
};
/**
 * HB-1063 addendum 3: the server class a spelling belongs
 * to — 'hosted' and 's.whatsapp.net' are one phone-number
 * class, 'hosted.lid' and 'lid' one LID class (the
 * identity map's canonicalKey classes). Identity equality
 * in this tree is class + normalised user, never the
 * verbatim server.
 */
const serverClassOf = (server) => server === 'hosted' ? 's.whatsapp.net' : server === 'hosted.lid' ? 'lid' : server;
/**
 * HB-737 addendum 8: the canonical spelling a PDO key
 * names — leading zeros drop from each digit segment
 * (the read path's canonical spelling), the device
 * suffix stays. Keys enumerated under a leading-zero
 * spelling matched no record the canonical store holds.
 * HB-1063 addendum 3: the server folds to its class's
 * plain form for the same reason — the store's canonical
 * spelling carries the plain server.
 */
const canonicalPdoJid = (value) => {
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        return value;
    }
    const user = parsed.user
        .split('-')
        .map((segment) => segment.replace(/^0+(?=\d)/, ''))
        .join('-');
    const server = serverClassOf(parsed.server);
    return parsed.device === undefined ? `${user}@${server}` : `${user}:${parsed.device}@${server}`;
};
/**
 * Same user = same normalised user part in the same server
 * class, device suffix ignored. HB-1063 addendum 3: the
 * verbatim server comparison discarded a genuine primary
 * PDO response spelled '123@hosted' when the account's
 * own JIDs carried '123@s.whatsapp.net' — the response
 * classified non-primary and the placeholder neither
 * recovered nor became unrecoverable.
 */
const isSameUser = (a, b) => {
    const parsedA = (0, jid_js_1.parseJid)(a);
    const parsedB = (0, jid_js_1.parseJid)(b);
    if (parsedA === undefined || parsedB === undefined) {
        return a === b;
    }
    return (parsedA.user.replace(/^0+(?=\d)/, '') === parsedB.user.replace(/^0+(?=\d)/, '') &&
        serverClassOf(parsedA.server) === serverClassOf(parsedB.server));
};
const isParticipantMe = (ownJids, candidates) => candidates.some((candidate) => typeof candidate === 'string' &&
    candidate.length > 0 &&
    ownJids.some((own) => typeof own === 'string' && own.length > 0 && isSameUser(candidate, own)));
/**
 * Enumerate the candidate keys for one PDO resend lookup, per the
 * recorded facts in the module header. Throws a structured
 * 'pdo-resend/invalid-input' when the target id is missing — an id is
 * the one field no candidate can be formed without.
 */
const buildPdoResendKeys = (input) => {
    if (!input || typeof input !== 'object') {
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'a PDO resend key enumeration needs a non-empty targetId', {});
    }
    // fix2358: an enumeration input carrying the definitive
    // failure fields is a read marked failed, not material
    // to enumerate keys from.
    if (hasDefinitiveFailureFields(input)) {
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'a PDO resend key enumeration input carrying definitive failure fields cannot be enumerated', {});
    }
    // Snapshot every caller field once (HB-1004 addendum 40):
    // validating one read and using a later one let a getter-backed
    // input smuggle an empty id, a string ownJids (raw TypeError)
    // or a string fromMe past the checks below.
    // HB-1004 addendum 185: the snapshot reads themselves are
    // guarded — a throwing field getter used to escape raw,
    // with no code, from the very snapshot meant to pin it.
    let targetId;
    let targetRemoteJid;
    let altRemoteJid;
    let targetParticipant;
    let altParticipant;
    let fallbackParticipant;
    let targetFromMe;
    let ownJidsInput;
    let resolveAltJid;
    try {
        targetId = input.targetId;
        targetRemoteJid = input.targetRemoteJid;
        altRemoteJid = input.altRemoteJid;
        targetParticipant = input.targetParticipant;
        altParticipant = input.altParticipant;
        fallbackParticipant = input.fallbackParticipant;
        targetFromMe = input.targetFromMe;
        ownJidsInput = input.ownJids;
        resolveAltJid = input.resolveAltJid;
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'a PDO resend key enumeration input could not be read (an accessor threw)', {});
    }
    // fix2358: the ownJids array and the resolveAltJid
    // function take the same judgement as the input record
    // itself — either one marked failed refuses the whole
    // enumeration instead of computing a direction or an
    // alternate form from refused material.
    if (hasDefinitiveFailureFields(ownJidsInput) || hasDefinitiveFailureFields(resolveAltJid)) {
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'a PDO resend key enumeration ownJids or resolveAltJid carrying definitive failure fields cannot be used', {});
    }
    // HB-1018 addendum 10: a whitespace-bearing target id is no
    // id — the length-only check enumerated keys under a ghost.
    // HB-1018 addendum 31: C0/DEL control bytes join the refusal
    // at every identifier site in this enumeration.
    // HB-953 addendum 6: the id takes the receive identifier
    // cap — a 5.000-char targetId enumerated verbatim into
    // keys no stored record can sit under.
    if (typeof targetId !== 'string' || targetId.length > 1024 || targetId.trim().length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(targetId)) {
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'a PDO resend key enumeration needs a non-empty targetId', {});
    }
    // HB-806 addendum 1: the JID fields join the boundary checks —
    // a number/object remoteJid or participant used to land verbatim
    // in the result keys, which then match no stored record.
    // Null/undefined stay tolerated as "omitted".
    const jidFields = [
        ['targetRemoteJid', targetRemoteJid],
        ['altRemoteJid', altRemoteJid],
        ['targetParticipant', targetParticipant],
        ['altParticipant', altParticipant],
        ['fallbackParticipant', fallbackParticipant]
    ];
    for (const [field, value] of jidFields) {
        // HB-1018 addendum 10: whitespace-bearing JID fields
        // (' ', ' @s.whatsapp.net') passed the length-only check
        // and landed verbatim in the candidate keys.
        if (value !== undefined &&
            value !== null &&
            (typeof value !== 'string' || value.trim().length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value))) {
            throw new errors_js_1.KernelError('pdo-resend/invalid-input', `${field} must be a non-empty JID string when present`, {});
        }
        // HB-953 addendum 2: the domain binding per role —
        // remote fields name chats, participant fields name
        // users; a ghost-domain value enumerates keys no
        // stored record can sit under.
        if (typeof value === 'string') {
            const isRemote = field === 'targetRemoteJid' || field === 'altRemoteJid';
            // fix1295: a participant field also takes the
            // unkeyable-device form — it normalises to the
            // bare participant below, the spelling the
            // stored record sits under.
            if (isRemote ? !isDigitChatAddress(value) : !isDigitUserAddress(value) && !isUnkeyableDeviceUserAddress(value)) {
                throw new errors_js_1.KernelError('pdo-resend/invalid-input', `${field} must be a ${isRemote ? 'known chat address' : 'user address'} when present`, {});
            }
        }
    }
    // HB-806: the optional direction inputs are shape-checked at
    // the boundary — a non-array ownJids used to throw a raw
    // TypeError out of isParticipantMe, and a non-boolean
    // targetFromMe leaked verbatim into every result key's fromMe.
    // Null stays tolerated as "omitted", matching the existing
    // ?? / uncertain semantics below.
    if (ownJidsInput !== undefined && ownJidsInput !== null && !isArrayValue(ownJidsInput)) {
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'ownJids must be an array of JID strings when present', {});
    }
    if (targetFromMe !== undefined && targetFromMe !== null && typeof targetFromMe !== 'boolean') {
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'targetFromMe must be a boolean when present', {});
    }
    // HB-1004 addendum 348: a present-but-unusable resolveAltJid
    // slot (a number, a revoked callable) used to degrade
    // silently to "no alternate known", indistinguishable from
    // an absent resolver — the enumeration minted fewer keys
    // than the host configured. Only an absent slot is
    // optional; a failing live resolver still degrades below.
    if (resolveAltJid !== undefined && resolveAltJid !== null && !isLiveFunction(resolveAltJid)) {
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'resolveAltJid must be a function when present', {});
    }
    // HB-982 addendum 13: the own-identity list is capped on its
    // pinned length before any element is read — spreading and
    // scanning a caller-sized list whole let one enumeration
    // materialise (and parseJid-scan) without bound. An account
    // carries a handful of own identities (phone-number, LID,
    // hosted forms); 64 is generous headroom.
    // HB-1004 addendum 185: the length pin and the element walk
    // are guarded like the field snapshot — a throwing length
    // or element getter answered raw here too.
    let ownCount = 0;
    try {
        ownCount = isArrayValue(ownJidsInput) ? ownJidsInput.length : 0;
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'ownJids could not be read (an accessor threw)', {});
    }
    if (ownCount > MAX_OWN_JIDS) {
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', `ownJids must hold at most ${MAX_OWN_JIDS} identities`, {});
    }
    const ownJidsSnapshot = [];
    if (isArrayValue(ownJidsInput)) {
        for (let index = 0; index < ownCount; index += 1) {
            // HB-953 addendum 2: an own identity is a digit
            // user address — a ghost-domain entry can never
            // be one of ours, so it takes no part in the
            // direction computation instead of matching a
            // ghost participant into a fabricated fromMe.
            let entry;
            try {
                entry = ownJidsInput[index];
            }
            catch (error) {
                if (isKernelErrorValue(error)) {
                    throw error;
                }
                throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'ownJids could not be read (an accessor threw)', {});
            }
            ownJidsSnapshot.push(typeof entry === 'string' && isDigitUserAddress(entry) ? canonicalPdoJid(entry) : undefined);
        }
    }
    const ownJids = ownJidsSnapshot;
    const remoteJid = targetRemoteJid === undefined || targetRemoteJid === null ? undefined : canonicalPdoJid(targetRemoteJid);
    const participant = targetParticipant === undefined || targetParticipant === null
        ? undefined
        : normalizeParticipantJid(targetParticipant);
    const fallback = fallbackParticipant === undefined || fallbackParticipant === null
        ? undefined
        : normalizeParticipantJid(fallbackParticipant);
    const resolveAlt = (jid, supplied, fits) => {
        // HB-806 addendum 2: an alternate form is the alternate
        // form OF its base — supplied without the base JID it
        // named a participant (or chat) the caller never named,
        // and the enumeration minted keys for that stranger.
        // Without a base the supplied alternate degrades to
        // "no alternate known", exactly like a failing resolver.
        if (jid === undefined || jid.length === 0) {
            return undefined;
        }
        // HB-1018 addendum 10: a whitespace-bearing alternate form
        // is no alternate form, supplied or resolved (' @lid' from
        // a resolver used to enter the keys); degrade to "no
        // alternate known", exactly like a failing resolver.
        if (typeof supplied === 'string' && supplied.trim().length > 0 && !/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(supplied)) {
            // fix1295: a supplied alternate participant
            // takes the same unkeyable-device
            // normalisation as the base participant.
            return fits === isDigitUserAddress ? normalizeParticipantJid(supplied) : canonicalPdoJid(supplied);
        }
        if (!isLiveFunction(resolveAltJid)) {
            return undefined;
        }
        try {
            // HB-775 addendum 11 (fix1809): the resolver runs
            // with the input as receiver — called free, a
            // method-style resolver saw `this` undefined, threw,
            // and was swallowed as "no alternate form known".
            const resolved = resolveAltJid.call(input, jid);
            // HB-953 addendum 2: a resolved alternate form
            // takes the same domain binding as a supplied
            // one — a ghost-domain answer degrades to "no
            // alternate known", like a failing resolver.
            return typeof resolved === 'string' && resolved.trim().length > 0 && !/[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(resolved) && fits(resolved) ? canonicalPdoJid(resolved) : undefined;
        }
        catch {
            // A failing resolver degrades to "no alternate form known";
            // the enumeration still carries every other candidate.
            return undefined;
        }
    };
    const resolvedAltRemoteJid = resolveAlt(remoteJid, altRemoteJid, isDigitChatAddress);
    const resolvedAltParticipant = resolveAlt(participant, altParticipant, isDigitUserAddress);
    const uncertainFromMe = targetFromMe === undefined || targetFromMe === null;
    const computedFromMe = targetFromMe ?? isParticipantMe(ownJids, [participant, resolvedAltParticipant, fallback]);
    const keys = [];
    const seen = new Set();
    const push = (key) => {
        // HB-1018 addendum 51: separator-joined signatures
        // collide when a component carries '|' — encode the
        // tuple structurally (absent stays distinct from '').
        const signature = JSON.stringify([key.remoteJid ?? null, key.participant ?? null, key.fromMe ? '1' : '0']);
        if (seen.has(signature)) {
            return;
        }
        seen.add(signature);
        keys.push(key);
    };
    const baseKey = {
        ...(remoteJid !== undefined ? { remoteJid: remoteJid } : {}),
        id: targetId,
        fromMe: computedFromMe,
        ...(participant !== undefined ? { participant: participant } : {})
    };
    push(baseKey);
    if (resolvedAltParticipant !== undefined && resolvedAltParticipant !== participant) {
        push({
            ...(remoteJid !== undefined ? { remoteJid: remoteJid } : {}),
            id: targetId,
            fromMe: computedFromMe,
            participant: resolvedAltParticipant
        });
    }
    const altRemoteDiffers = resolvedAltRemoteJid !== undefined && resolvedAltRemoteJid !== remoteJid;
    if (altRemoteDiffers) {
        push({
            remoteJid: resolvedAltRemoteJid,
            id: targetId,
            fromMe: computedFromMe,
            ...(participant !== undefined ? { participant: participant } : {})
        });
        if (resolvedAltParticipant !== undefined && resolvedAltParticipant !== participant) {
            push({ remoteJid: resolvedAltRemoteJid, id: targetId, fromMe: computedFromMe, participant: resolvedAltParticipant });
        }
    }
    if (uncertainFromMe) {
        // The D-1715-B delta, verbatim in shape: the base key with the
        // opposite direction, then the alternate-chat variant with the
        // opposite direction (carrying the ORIGINAL participant).
        push({ ...baseKey, fromMe: !computedFromMe });
        // D-1715-B addendum: the opposite-direction set also carries
        // the alternate-PARTICIPANT variants — the rationale above
        // ("a resend answered under the wrong direction is a resend
        // that never lands") applies identically when the stored
        // record sits under the participant's alternate form AND the
        // flipped direction; omitting those two combinations left
        // such records unreachable by any enumerated key.
        if (resolvedAltParticipant !== undefined && resolvedAltParticipant !== participant) {
            push({ ...baseKey, participant: resolvedAltParticipant, fromMe: !computedFromMe });
        }
        if (altRemoteDiffers) {
            push({
                remoteJid: resolvedAltRemoteJid,
                id: targetId,
                fromMe: !computedFromMe,
                ...(participant !== undefined ? { participant: participant } : {})
            });
            if (resolvedAltParticipant !== undefined && resolvedAltParticipant !== participant) {
                push({
                    remoteJid: resolvedAltRemoteJid,
                    id: targetId,
                    fromMe: !computedFromMe,
                    participant: resolvedAltParticipant
                });
            }
        }
    }
    return keys;
};
exports.buildPdoResendKeys = buildPdoResendKeys;
// ---- HB-1063: PDO response hardening ---------------------------------------
/**
 * Oldest message a placeholder-resend request may name, in
 * seconds (HB-1063 recorded constant: fourteen days). A
 * request naming an older message is skipped — the primary
 * no longer holds a resendable copy at that age, and asking
 * only burns the peer-data budget.
 */
exports.PDO_MAX_AGE_SECONDS = 14 * 24 * 60 * 60;
const PDO_REQUEST_ID_MALFORMED = /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/**
 * Whether a message of the given age may still be named by
 * a PDO resend request (HB-1063). Both readings are epoch
 * seconds; a non-finite or negative timestamp proves no
 * age and answers false, so an undatable message is never
 * requested. A future-dated message (clock skew) is not
 * older than the bound and stays requestable.
 */
const isPdoMessageWithinAge = (messageTimestampSeconds, nowSeconds) => {
    if (typeof messageTimestampSeconds !== 'number' ||
        typeof nowSeconds !== 'number' ||
        !Number.isFinite(messageTimestampSeconds) ||
        !Number.isFinite(nowSeconds) ||
        messageTimestampSeconds < 0 ||
        nowSeconds < 0) {
        return false;
    }
    return nowSeconds - messageTimestampSeconds <= exports.PDO_MAX_AGE_SECONDS;
};
exports.isPdoMessageWithinAge = isPdoMessageWithinAge;
/** Snapshot the digit-user own identities, exactly as the key enumeration does. */
const snapshotOwnIdentities = (ownJids) => {
    if (ownJids === undefined || ownJids === null) {
        return [];
    }
    // fix2359: an ownJids array carrying the definitive
    // failure fields is an identity read marked failed —
    // it proves no primary, and takes the invalid-input
    // verdict a malformed ownJids already takes.
    if (hasDefinitiveFailureFields(ownJids)) {
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'ownJids carrying definitive failure fields cannot prove a primary device', {});
    }
    if (!isArrayValue(ownJids)) {
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'ownJids must be an array of JID strings when present', {});
    }
    let count = 0;
    try {
        count = ownJids.length;
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'ownJids could not be read (an accessor threw)', {});
    }
    if (count > MAX_OWN_JIDS) {
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', `ownJids must hold at most ${MAX_OWN_JIDS} identities`, {});
    }
    const identities = [];
    for (let index = 0; index < count; index += 1) {
        let entry;
        try {
            entry = ownJids[index];
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'ownJids could not be read (an accessor threw)', {});
        }
        if (typeof entry === 'string' && isDigitUserAddress(entry)) {
            identities.push(entry);
        }
    }
    return identities;
};
/**
 * Whether a PDO response arrived from the account's own
 * primary device (HB-1063 trust rule): the sender must be
 * one of the own identities (same user, same server) with
 * no companion device suffix — device absent or 0. A
 * response from any other sender, including an own
 * companion device, is not trusted with placeholder
 * content. A malformed sender is simply not primary.
 */
const isPdoResponseFromPrimary = (responseFrom, ownJids) => {
    if (typeof responseFrom !== 'string' || !isDigitUserAddress(responseFrom)) {
        return false;
    }
    const parsed = (0, jid_js_1.parseJid)(responseFrom);
    if (parsed === undefined || (parsed.device !== undefined && parsed.device !== 0)) {
        return false;
    }
    return snapshotOwnIdentities(ownJids).some((own) => isSameUser(responseFrom, own));
};
exports.isPdoResponseFromPrimary = isPdoResponseFromPrimary;
/**
 * Correlate a PDO response's request id to the message key
 * its request named (HB-1063). The pending map is the
 * caller's outstanding-request table; a malformed request
 * id correlates to nothing.
 */
const correlatePdoResponse = (requestId, pending) => {
    if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > 1024 || PDO_REQUEST_ID_MALFORMED.test(requestId)) {
        return undefined;
    }
    // fix2360: a pending map carrying the definitive
    // failure fields is a table read marked failed — it
    // correlates to nothing, like a malformed request id.
    if (hasDefinitiveFailureFields(pending)) {
        return undefined;
    }
    let key;
    try {
        key = pending.get(requestId);
    }
    catch {
        return undefined;
    }
    return key === undefined ? undefined : snapshotPdoResendKey(key);
};
exports.correlatePdoResponse = correlatePdoResponse;
/**
 * HB-1063 addendum 1: a pending key is validated at the
 * correlation boundary — a null or garbage entry in the
 * caller's table used to correlate verbatim (an empty key
 * object accepted as a message identity), and a throwing
 * field getter escaped as that raw throw. A malformed key
 * correlates to nothing; an unreadable one takes the
 * structured invalid-input verdict.
 */
const snapshotPdoResendKey = (value) => {
    if (value === null || typeof value !== 'object' || isArrayValue(value)) {
        return undefined;
    }
    // fix2360: a pending key carrying the definitive
    // failure fields correlates to nothing, like an
    // error-only key; buildPdoUnrecoverableEvent inherits
    // the same judgement as its malformed-key refusal
    // (fix2362).
    if (hasDefinitiveFailureFields(value)) {
        return undefined;
    }
    let remoteJid;
    let id;
    let fromMe;
    let participant;
    try {
        const record = value;
        remoteJid = record['remoteJid'];
        id = record['id'];
        fromMe = record['fromMe'];
        participant = record['participant'];
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'a PDO pending key could not be read (an accessor threw)', {});
    }
    // HB-1063 addendum 2: length/type alone let whitespace-
    // and control-bearing identifiers and ghost domains
    // snapshot verbatim — a fabricated message identity then
    // surfaced on messages.unrecoverable. The snapshot takes
    // the same identifier discipline as the enumeration
    // boundary above: a whitespace id is no id (HB-1018
    // addendum 10), a remote names a known digit chat (the
    // status broadcast included — it is a real remote a
    // stored status message sits under), and a participant
    // names a digit user.
    const identifierMalformed = (value) => value.trim().length === 0 ||
        /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(value);
    if (typeof id !== 'string' || id.length === 0 || id.length > 1024 || identifierMalformed(id) || typeof fromMe !== 'boolean') {
        return undefined;
    }
    if (remoteJid !== undefined &&
        (typeof remoteJid !== 'string' ||
            remoteJid.length === 0 ||
            remoteJid.length > 1024 ||
            identifierMalformed(remoteJid) ||
            (!isDigitChatAddress(remoteJid) && remoteJid !== 'status@broadcast'))) {
        return undefined;
    }
    // HB-1063 addendum 8 (fix1574): an unkeyable-device
    // participant (device > 255) is a digit user whose
    // record sits under the bare spelling — the
    // enumeration boundary already normalises it, but the
    // snapshot refused it outright, so a pending key the
    // enumeration produced correlated to nothing and the
    // response answered unknown-request. The snapshot
    // accepts it and normalises below, like the
    // enumeration.
    if (participant !== undefined &&
        (typeof participant !== 'string' ||
            participant.length === 0 ||
            participant.length > 1024 ||
            identifierMalformed(participant) ||
            (!isDigitUserAddress(participant) && !isUnkeyableDeviceUserAddress(participant)))) {
        return undefined;
    }
    // HB-1063 addendum 4: the snapshot canonicalises like
    // the enumeration — a pending entry spelled
    // '0123@hosted' returned verbatim, and a host matching
    // the verdict key against its canonical store missed
    // the record the key names.
    return {
        ...(remoteJid !== undefined ? { remoteJid: canonicalPdoJid(remoteJid) } : {}),
        id,
        fromMe,
        ...(participant !== undefined ? { participant: normalizeParticipantJid(participant) } : {})
    };
};
/**
 * Classify one PDO placeholder-resend response (HB-1063):
 * a non-primary sender is ignored outright; a primary
 * response that correlates to no pending request, arrives
 * empty, or failed to decode is unrecoverable with its
 * reason (the caller surfaces it as 'messages.unrecoverable'
 * and settles the placeholder); anything else is accepted
 * with a copy of its payload bytes.
 */
const classifyPdoResponse = (input) => {
    if (!input || typeof input !== 'object') {
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'a PDO response classification needs an input object', {});
    }
    // fix2361: a classification input carrying the
    // definitive failure fields is a response read marked
    // failed, not a response to accept.
    if (hasDefinitiveFailureFields(input)) {
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'a PDO response classification input carrying definitive failure fields cannot be classified', {});
    }
    let responseFrom;
    let ownJids;
    let requestId;
    let pending;
    let payloadBytes;
    let decodeFailed;
    try {
        responseFrom = input.responseFrom;
        ownJids = input.ownJids;
        requestId = input.requestId;
        pending = input.pending;
        payloadBytes = input.payloadBytes;
        decodeFailed = input.decodeFailed;
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'a PDO response input could not be read (an accessor threw)', {});
    }
    if (pending === null || (typeof pending !== 'object' && typeof pending !== 'function')) {
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'a PDO response classification needs a pending-request map', {});
    }
    if (!(0, exports.isPdoResponseFromPrimary)(responseFrom, ownJids)) {
        return { kind: 'ignored', reason: 'non-primary' };
    }
    const key = (0, exports.correlatePdoResponse)(requestId, pending);
    if (key === undefined) {
        return { kind: 'unrecoverable', reason: 'unknown-request' };
    }
    // HB-1063 addendum 5: decodeFailed is a boundary
    // boolean — a truthy non-boolean (1, 'yes') read as
    // "not failed" and the payload the caller declared
    // undecodable was accepted as recovered content. A
    // malformed flag fails closed like the payload shape
    // below.
    if (decodeFailed === true || (decodeFailed !== undefined && typeof decodeFailed !== 'boolean')) {
        return { kind: 'unrecoverable', reason: 'decode-failed', key };
    }
    if (payloadBytes === undefined || payloadBytes === null) {
        return { kind: 'unrecoverable', reason: 'empty-response', key };
    }
    // fix2361: payload bytes carrying the definitive
    // failure fields are a payload read marked failed —
    // unrecoverable as decode-failed, the verdict an
    // error-only payload already takes below.
    if (hasDefinitiveFailureFields(payloadBytes)) {
        return { kind: 'unrecoverable', reason: 'decode-failed', key };
    }
    // HB-1063 addenda 6+7: the payload is judged and
    // copied intrinsically — a shadowed length claim
    // fabricated an accepted verdict over zero bytes (or
    // discarded real ones), and the plain copy
    // constructor let a proxy index trap escape raw. An
    // unmeasurable view takes the decode-failed verdict.
    let payloadLength = -1;
    try {
        payloadLength = payloadBytes instanceof Uint8Array ? (0, safe_render_js_1.intrinsicByteLength)(payloadBytes) : -1;
    }
    catch {
        payloadLength = -1;
    }
    if (payloadLength < 0) {
        return { kind: 'unrecoverable', reason: 'decode-failed', key };
    }
    if (payloadLength === 0) {
        return { kind: 'unrecoverable', reason: 'empty-response', key };
    }
    // HB-982 addendum 168 (fix1297): bytes past the tree's
    // own message proto cap cannot be a message this
    // tree built or could parse — refuse before the
    // copy instead of allocating an unbounded duplicate
    // for an impossible payload (the addendum 163
    // verdict on the broadcast-list retry surface).
    if (payloadLength > message_proto_js_1.MAX_MESSAGE_PROTO_BYTES) {
        return { kind: 'unrecoverable', reason: 'decode-failed', key };
    }
    return { kind: 'accepted', key, payloadBytes: (0, safe_render_js_1.copyIntrinsicBytes)(payloadBytes) };
};
exports.classifyPdoResponse = classifyPdoResponse;
/**
 * Build the 'messages.unrecoverable' payload an
 * unrecoverable verdict surfaces as, so the placeholder's
 * host-visible fate carries the reason it died with.
 */
const buildPdoUnrecoverableEvent = (verdict, requestId) => {
    if (!verdict || typeof verdict !== 'object') {
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'only an unrecoverable PDO verdict builds an unrecoverable event', {});
    }
    // fix2362: a verdict carrying the definitive failure
    // fields is a verdict read marked failed — it builds
    // no event, like an error-only verdict.
    if (hasDefinitiveFailureFields(verdict)) {
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'a PDO verdict carrying definitive failure fields builds no unrecoverable event', {});
    }
    // HB-1063 addendum 1: the reason and key ride the same
    // boundary validation as the correlation — a garbage
    // reason passed through verbatim and an empty key
    // object surfaced as a message identity.
    // HB-1004 addendum 324: the kind read rides the same
    // guard — a revoked verdict or a throwing kind getter
    // escaped raw ahead of the structured verdict.
    let kind;
    let reason;
    let verdictKey;
    try {
        const record = verdict;
        kind = record['kind'];
        reason = record['reason'];
        verdictKey = record['key'];
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'a PDO verdict could not be read (an accessor threw)', {});
    }
    if (kind !== 'unrecoverable') {
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'only an unrecoverable PDO verdict builds an unrecoverable event', {});
    }
    if (reason !== 'empty-response' && reason !== 'decode-failed' && reason !== 'unknown-request') {
        throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'a PDO unrecoverable verdict needs a recorded reason', {});
    }
    const event = { reason };
    if (verdictKey !== undefined) {
        const key = snapshotPdoResendKey(verdictKey);
        if (key === undefined) {
            throw new errors_js_1.KernelError('pdo-resend/invalid-input', 'a PDO unrecoverable verdict carries a malformed key', {});
        }
        event.key = key;
    }
    if (typeof requestId === 'string' && requestId.length > 0 && requestId.length <= 1024 && !PDO_REQUEST_ID_MALFORMED.test(requestId)) {
        event.requestId = requestId;
    }
    return event;
};
exports.buildPdoUnrecoverableEvent = buildPdoUnrecoverableEvent;
//# sourceMappingURL=pdo-resend.js.map