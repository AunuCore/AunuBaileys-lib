"use strict";
// Group domain service.
//
// Wire facts (namespace, stanza shapes, response layout) follow the
// recorded protocol facts for the 'w:g2' namespace; the parsing and
// error policy are this layer's own: a response without the expected
// payload node is a structured error, and per-participant outcomes are
// read from the response stanza — a participant the server marks with
// an error attribute keeps that status, never a fabricated '200'.
Object.defineProperty(exports, "__esModule", { value: true });
exports.GroupsService = exports.parseGroupNode = exports.parseGroupNodeWithTruncation = exports.copyGroupMetadata = exports.parseApprovalRequestRecords = exports.fillMissingOutcomes = exports.parseParticipantOutcomes = exports.MAX_APPROVAL_REQUESTS = exports.participantOutcomeStatus = exports.GROUP_BOT_PRODUCTS = void 0;
const node_crypto_1 = require("node:crypto");
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const iq_js_1 = require("./iq.js");
/**
 * Bot-product values recorded for the participant `bot_product`
 * attribute (D-1722-A): the closed set the wire schema names. A
 * participant attribute outside this set is not a recorded value and
 * is not surfaced — the parser never fabricates a product identity.
 */
// HB-988 addendum 8: the exported table is frozen — a host
// mutating the export diverged from the load-time snapshot
// set the parser judges by, so the export promised products
// the parser would never surface.
exports.GROUP_BOT_PRODUCTS = Object.freeze([
    '1p_Caravan',
    '1p_CoExV2',
    '1p_GroupMuse',
    '1p_MAIBAHubChat',
    '1p_MetaAI',
    '1p_MetaAIThread',
    '1p_Muse',
    '1p_TEE',
    '1p_WAForWork',
    '1p_WAIAS',
    '3p_Agent'
]);
const GROUP_BOT_PRODUCT_SET = new Set(exports.GROUP_BOT_PRODUCTS);
// HB-1004 addendum 216: Array.isArray itself throws on a revoked
// proxy; the shape probes are guarded so a revoked host value
// takes the site's structured refusal instead of a raw TypeError.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
const isRecordValue = (value) => {
    try {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    catch {
        return false;
    }
};
/**
 * HB-1004 addendum 207: the catch-block KernelError
 * classification ran `instanceof` on the caught value
 * itself — a revoked-proxy error made the classification
 * throw raw inside the catch, discarding the structured
 * verdict (and, at the participantsUpdate site, the
 * HB-866 partial-outcomes wrapper). A value that cannot
 * answer its own prototype is not a KernelError; the
 * site's structured fallback speaks instead. The
 * liveness twin judges callable slots the same way: a
 * revoked callable answers typeof 'function' while its
 * bind throws raw.
 */
const isKernelError = (value) => {
    try {
        return value instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
const isLiveCallable = (value) => {
    try {
        Object.getPrototypeOf(value);
        return true;
    }
    catch {
        return false;
    }
};
// fix2147/fix2180/fix2183/fix2223/fix2224 (batch 3.1.5):
// a record, node or array carrying acknowledged:false or
// a non-empty error field beside otherwise lawful
// material is the sender's definitive refusal of that
// material (the batch 3.1.4 predicate) — the refusal
// judges the material it rides on, which must never read
// as a lawful answer. Only those definitive fields
// judge; an empty error (undefined/null/false/''/0/[])
// states nothing, and a throwing getter proves nothing.
// fix2277/fix2281/fix2283/fix2335 (batch 3.1.6) extend the
// same judgement to constructor material, copied metadata
// and outbound participant lists; a callable slot carrying
// the field is judged like any other material.
const hasDefinitiveFields = (value) => {
    try {
        if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
            return false;
        }
        const record = value;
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
// fix2180/fix2183: the content array a node carries can
// state the refusal the node itself does not — both
// levels judge before any material under them is read.
const nodeOrContentHasDefinitiveFields = (node) => {
    if (hasDefinitiveFields(node)) {
        return true;
    }
    try {
        return hasDefinitiveFields(node?.content);
    }
    catch {
        return false;
    }
};
/**
 * HB-974 addendum 17: the per-participant outcome status.
 * An ABSENT error attribute is the recorded success ('200');
 * a PRESENT one must be a short digit status. attrOf maps
 * '' to undefined, so an entry carrying error="" used to
 * read as absent and fabricate a '200' the server never
 * stated — applied, and emitted as a roster change. Any
 * other present value (' 403 ', 'bogus!', a 5000-char
 * string) rode into the outcome verbatim. A present but
 * malformed error earns no outcome at all (undefined),
 * like an entry naming no participant.
 */
const participantOutcomeStatus = (entry) => {
    let raw;
    try {
        raw = entry?.attrs?.['error'];
    }
    catch {
        return undefined;
    }
    if (raw === undefined) {
        return '200';
    }
    return typeof raw === 'string' && /^[0-9]{3}$/.test(raw) ? raw : undefined;
};
exports.participantOutcomeStatus = participantOutcomeStatus;
/**
 * HB-914 addendum 8: attrOf maps a present-but-empty
 * attribute to undefined, so sites where presence itself
 * carries meaning (a stated key_id, a stated group jid)
 * read the raw slot: absent stays absent, while a present
 * empty or non-string value — or an unreadable attrs map —
 * is present-but-malformed, never absent.
 */
const rawStringAttr = (node, name) => {
    let raw;
    try {
        raw = node?.attrs?.[name];
    }
    catch {
        return { present: true };
    }
    if (raw === undefined) {
        return { present: false };
    }
    return typeof raw === 'string' ? { present: true, value: raw } : { present: true };
};
/**
 * HB-914 addendum 2: roster identity fields are domain-bound,
 * like bot_product's closed set — a participant id, owner,
 * phone_number or lid outside its address domain (a newsletter
 * participant, a phone_number carrying a lid) is not surfaced,
 * and only the recorded participant admin values are.
 */
const RECORDED_PARTICIPANT_ADMIN = new Set(['admin', 'superadmin']);
// HB-849 addendum 6: a roster identity field carries a
// decimal userpart in canonical spelling, device-stripped —
// a leading-zero or device-suffixed spelling surfaced as a
// ghost member/owner no canonical lookup could match.
const canonicalUserAddressOf = (value, kinds) => {
    if (value === undefined || !kinds.includes((0, identity_js_1.classifyAddress)(value))) {
        return undefined;
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined || !/^(?:0|[1-9][0-9]{0,31})$/.test(parsed.user)) {
        return undefined;
    }
    return `${parsed.user}@${parsed.server}`;
};
const userAddressOf = (value) => canonicalUserAddressOf(value, ['user-pn', 'user-lid']);
const pnAddressOf = (value) => {
    const canonical = canonicalUserAddressOf(value, ['user-pn']);
    if (canonical !== undefined || value === undefined || value.includes('@')) {
        return canonical;
    }
    // A bare phone_number is the same identity source
    // participantIdOf accepts: canonical digits qualify as the
    // PN address, a leading-zero spelling does not.
    // HB-849 addendum 20: the bare form takes the shared
    // phone-format alphabet — letters mined digits into
    // a fabricated PN here while the field gate beside
    // it refused the spaced form the identity source
    // accepts, splitting one person into two slots.
    return (0, iq_js_1.barePhonePnAddressOf)(value);
};
const lidAddressOf = (value) => canonicalUserAddressOf(value, ['user-lid']);
/**
 * HB-1078: an attribution username form. A username
 * carrying an '@' must name a user domain in canonical
 * spelling; a bare username is not an address and keeps
 * its clean-identifier text (the notifications actor
 * judgement). Anything else names nobody and is omitted.
 */
const usernameFieldOf = (value) => {
    if (!(0, iq_js_1.isCleanIdentifier)(value)) {
        return undefined;
    }
    return value.includes('@') ? userAddressOf(value) : value;
};
/**
 * HB-1078: read one attribution triple (author, its PN
 * pairing form, its username form) off a wire node. A
 * PN form in the author's own domain naming a different
 * userpart names someone else and is omitted (the
 * HB-849 addendum 16 guard); a cross-domain PN form is
 * the legitimate LID pairing and stands.
 */
/**
 * HB-849 addendum 31: the pairing guard as one judgement —
 * a PN form in the author's own PN class naming a different
 * userpart names someone else and is omitted; a cross-class
 * PN form is the legitimate LID pairing and stands. The
 * parser, the notification actor and the cache merge all
 * judge through here so no producer stores a pairing the
 * parser would refuse.
 */
const pairedPnOf = (pnCandidate, author) => pnCandidate !== undefined && author !== undefined && (0, identity_js_1.classifyAddress)(author) === 'user-pn' && pnCandidate.split('@')[0] !== author.split('@')[0]
    ? undefined
    : pnCandidate;
const attributionOf = (node, authorAttr, pnAttr, usernameAttr) => {
    const author = userAddressOf((0, iq_js_1.attrOf)(node, authorAttr));
    const pnCandidate = pnAddressOf((0, iq_js_1.attrOf)(node, pnAttr));
    // HB-849 addendum 30: the author's class comes from
    // classifyAddress, not the '@lid' suffix — a hosted-LID
    // author read as PN lost its legitimate PN pairing.
    const authorPn = pairedPnOf(pnCandidate, author);
    const authorUsername = usernameFieldOf((0, iq_js_1.attrOf)(node, usernameAttr));
    return {
        ...(author !== undefined ? { author } : {}),
        ...(authorPn !== undefined ? { authorPn } : {}),
        ...(authorUsername !== undefined ? { authorUsername } : {})
    };
};
/**
 * HB-795 addendum 29: one participant identity, several spellings
 * (device suffix, leading zeros, bare vs qualified) — dedupe and
 * outcome matching keyed on the verbatim string let the same
 * participant depart twice and left a canonical answer unmatched.
 * The canonical spelling drops the device and the leading zeros.
 */
const canonicalParticipantSpelling = (value) => {
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        return /^\d+$/.test(value) ? value.replace(/^0+(?=\d)/, '') : value;
    }
    const user = /^\d+$/.test(parsed.user) ? parsed.user.replace(/^0+(?=\d)/, '') : parsed.user;
    return `${user}@${parsed.server}`;
};
/**
 * HB-1004 addendum 208 + HB-852 addenda 5/6: the identity
 * forms one outcome entry states. Each identity attribute is
 * read exactly once into a snapshot, and the participant
 * chain plus the raw-jid fallback both resolve from that
 * snapshot — the fallback used to re-read attrs.jid, so a
 * flipping getter retargeted the outcome at a participant
 * the first read never named. Every valid form the entry
 * states is a match candidate, mirroring the roster's
 * identities list: the chain identity (or the raw jid's
 * canonical spelling when the chain names nobody, so a
 * leading-zero answer still names its participant), plus
 * the cross-domain phone_number/lid pairing. A LID-era
 * answer naming the requested participant only through its
 * pairing field used to be dropped, and the fill reported
 * 'missing' for an explicit server verdict. A same-domain
 * pairing field naming a different userpart names someone
 * else and is omitted (HB-849 addendum 16, as in the
 * roster).
 */
const outcomeIdentitiesOf = (entry) => {
    const rawJid = (0, iq_js_1.attrOf)(entry, 'jid');
    const rawPhoneNumber = (0, iq_js_1.attrOf)(entry, 'phone_number');
    const rawLid = (0, iq_js_1.attrOf)(entry, 'lid');
    const snapshotAttrs = {};
    if (rawJid !== undefined) {
        snapshotAttrs['jid'] = rawJid;
    }
    if (rawPhoneNumber !== undefined) {
        snapshotAttrs['phone_number'] = rawPhoneNumber;
    }
    if (rawLid !== undefined) {
        snapshotAttrs['lid'] = rawLid;
    }
    const chainId = userAddressOf((0, iq_js_1.participantIdOf)({ tag: 'participant', attrs: snapshotAttrs }));
    const primary = chainId ?? (rawJid !== undefined ? canonicalParticipantSpelling(rawJid) : undefined);
    if (primary === undefined) {
        return [];
    }
    const primaryKind = (0, identity_js_1.classifyAddress)(primary);
    if (primaryKind !== 'user-pn' && primaryKind !== 'user-lid') {
        return [primary];
    }
    const primaryUser = primary.split('@')[0];
    const primaryIsLid = primaryKind === 'user-lid';
    // HB-849 addendum 27: the field gate takes the raw
    // attribute, like the roster (addendum 20) —
    // nonBlankId refused the spaced bare form the
    // identity source accepts, so a LID answer pairing
    // through '+62 811-111' lost its PN candidate and
    // the outcome read 'missing'. pnAddressOf binds
    // both forms itself.
    const phoneCandidate = pnAddressOf(rawPhoneNumber);
    const phoneNumber = phoneCandidate !== undefined && !primaryIsLid && phoneCandidate.split('@')[0] !== primaryUser ? undefined : phoneCandidate;
    const lidCandidate = lidAddressOf(nonBlankId(rawLid));
    const lid = lidCandidate !== undefined && primaryIsLid && lidCandidate.split('@')[0] !== primaryUser ? undefined : lidCandidate;
    const identities = [primary, phoneNumber, lid].filter((identity) => identity !== undefined);
    return [...new Set(identities)];
};
/**
 * HB-849 addendum 11: an outbound participant is a user
 * address — the spelling helper above only normalised, so a
 * newsletter, group or nonsense address departed as a
 * participant and its ghost outcome was emitted as applied.
 * The outbound slot binds like the single-user slots: a bare
 * digit string keys as its phone-number address, a device
 * suffix and leading zeros drop, and a non-user or
 * non-digit address names nobody in the slot.
 */
const canonicalOutboundParticipant = (value, what) => {
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        if (/^\d+$/.test(value)) {
            const user = value.replace(/^0+(?=\d)/, '');
            if (/^(?:0|[1-9][0-9]{0,31})$/.test(user)) {
                return `${user}@s.whatsapp.net`;
            }
        }
        throw new errors_js_1.KernelError('service/invalid-request', `${what} participants must be user jids`, {});
    }
    const kind = (0, identity_js_1.classifyAddress)(value);
    const user = /^\d+$/.test(parsed.user) ? parsed.user.replace(/^0+(?=\d)/, '') : parsed.user;
    if ((kind !== 'user-pn' && kind !== 'user-lid') || !/^(?:0|[1-9][0-9]{0,31})$/.test(user)) {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} participants must be user jids`, {});
    }
    return `${user}@${parsed.server}`;
};
const MAX_PARTICIPANTS = 1024;
/** HB-982 addendum 41: roster entries examined per group parse — the participant cap counts valid unique participants, so invalid/duplicate entries ahead of a valid one no longer spend it; this separate budget keeps the scan itself bounded. HB-982 addendum 108: the budget counts every child examined, whatever its tag, in the node parse and the outcome scans below. */
const MAX_PARTICIPANT_EXAMINE = 8192;
/** HB-897 addendum 16 (fix1558): children the field-only scan examines after the participant budget is spent, so stated fields behind a junk prefix still settle before the record is judged complete. */
const MAX_GROUP_FIELD_SCAN_EXAMINE = 65_536;
/** HB-982 addendum 98: children examined per group response scan (metadata, invite code, accept-invite candidates) — the candidate filters count usable answers, so this separate budget bounds the raw scan itself; every child examined spends it, whatever its tag. */
const MAX_RESPONSE_CHILD_EXAMINE = 8192;
/** Total participantsUpdate bound per call (HB-982 addendum 66): sixteen stanzas at most, so one call's wire work stays bounded however the per-stanza batching slices it. */
const MAX_PARTICIPANTS_UPDATE_TOTAL = MAX_PARTICIPANTS * 16;
/** HB-982 addendum 49: group entries examined per bulk participating pass — the group cap counts successfully parsed groups, so malformed entries ahead of a valid one no longer spend it. */
const MAX_PARTICIPATING_EXAMINE = 16_384;
/** HB-982 addendum 40: longest display text (subject/description) surfaced or sent — a 1.000.000-char subject was copied into cache, emit and return whole. */
const MAX_DISPLAY_TEXT_LENGTH = 4096;
/**
 * HB-1018 addendum 96: peer-controlled display text carried C0
 * controls and bidi overrides verbatim to the host, where a
 * U+202E in a subject spoofs the rendered name. Display text
 * refuses C0/DEL/C1 controls (tab/newline/carriage-return stay
 * legal description formatting) and the bidi embedding/override
 * and isolate controls; joining marks and direction marks that
 * legitimate RTL/emoji text needs stay legal.
 */
const DISPLAY_TEXT_FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
/** HB-982 addendum 40: largest group encryption-key byte string accepted — the recorded keys are tens of bytes; a megabyte of "key" bytes is not key material. */
const MAX_GROUP_ENCRYPTION_KEY_BYTES = 1024;
/**
 * HB-676 addendum 44: run one unsubscribe and settle whatever it
 * returns — an async unsubscribe's rejection (or a rejected
 * promise returned from its then()) must not escape dispose() as
 * an unhandled rejection.
 */
const settleUnsubscribe = (unsubscribe, onAsyncVerdict) => {
    // HB-899 addendum 4: a host bus may hand back a non-function
    // handle — calling it threw a raw TypeError out of dispose().
    // HB-899 addendum 13: a revoked callable answers typeof
    // 'function' while every call throws; a dead handle cannot
    // release anything, so it is not called — the subscription
    // generation guard keeps its orphaned handler inert.
    if (typeof unsubscribe !== 'function' || !isLiveCallable(unsubscribe)) {
        return 'released';
    }
    let returned;
    try {
        returned = unsubscribe();
    }
    catch {
        // Teardown never surfaces an unsubscribe failure, and a
        // throw keeps the legacy verdict here: the handle is
        // dropped and the generation guard silences whatever
        // registration it stranded.
        return 'released';
    }
    // HB-676 addenda 196/197 (fix1928/fix1929): a false/null
    // ack is the definitive "not released" verdict —
    // discarding it dropped the handle and a restart stacked
    // a second handler over the leaked one, one leaked
    // registration per dispose/start cycle. It is refused,
    // so the caller retains the handle for a retry; a void
    // ack stays lawful and an async ack is judged on
    // settlement through onAsyncVerdict.
    const verdict = (0, thenable_js_1.judgeAck)(returned, (asyncVerdict) => {
        onAsyncVerdict?.(asyncVerdict !== 'refused');
    });
    return verdict === 'refused' ? 'refused' : verdict === 'pending' ? 'pending' : 'released';
};
/**
 * HB-982 addendum 10: nested caps multiplied — 2048 groups x 1024
 * participants materialised over two million participant objects in
 * one bulk return (copied again into cache and emit). A bulk pass
 * shares one total participant budget across every group it parses.
 */
const MAX_TOTAL_PARTICIPANTS = 65_536;
/** Cap on groups taken from one participating-groups result (invariant A: every collection is bounded). */
const MAX_PARTICIPATING_GROUPS = 2048;
/** HB-795 add. 5: cap on write-sequence entries (cache keys plus invalidation/merge tombstones). */
const MAX_SEQ_TOMBSTONES = 4096;
/** Longest disappearing-message duration the server offers (90 days). */
const MAX_EPHEMERAL_DURATION_SECONDS = 7_776_000;
/**
 * HB-1081: the per-participant outcome and approval-request
 * parsers shared by the group and community surfaces — the
 * membership_requests_action / membership_approval_requests
 * wire is one shape for both, so one parser serves both
 * (moved here from the community service when the group
 * join-request surface was allocated).
 */
/**
 * HB-1004 addendum 322: the examined budget an exported
 * parser receives is caller input — its remaining field
 * was read and written unguarded, so a throwing getter,
 * a hostile valueOf, or a throwing setter escaped raw
 * without a code, and a NaN budget never exhausted.
 * The budget is snapshotted once under a guard and
 * sanitised to a finite count (NaN is the exhausted
 * budget, the participantBudget judgement); the parse
 * spends the snapshot, and each spend writes through
 * to the caller's object best-effort, so a shared
 * budget still accumulates across containers while a
 * hostile setter cannot replace the parse verdict.
 */
const bindExaminedBudget = (examinedBudget, errorCode) => {
    if (examinedBudget === undefined) {
        return undefined;
    }
    let raw;
    try {
        raw = examinedBudget.remaining;
    }
    catch {
        throw new errors_js_1.KernelError(errorCode, 'the examined budget could not be read', {});
    }
    if (typeof raw !== 'number') {
        throw new errors_js_1.KernelError(errorCode, 'the examined budget must be a number', {});
    }
    let remaining = Number.isFinite(raw) ? Math.trunc(raw) : raw === Number.POSITIVE_INFINITY ? MAX_PARTICIPANT_EXAMINE : 0;
    return {
        get remaining() {
            return remaining;
        },
        set remaining(value) {
            remaining = value;
            try {
                examinedBudget.remaining = value;
            }
            catch {
                // The budget is a bound, not data — a hostile
                // setter must not replace the parse verdict.
            }
        }
    };
};
/** Cap on membership-approval requests read from one response. */
exports.MAX_APPROVAL_REQUESTS = 1024;
/** HB-982 addendum 24: per-entry attribute budget on an approval request. */
const MAX_APPROVAL_ATTRS_PER_ENTRY = 64;
const MAX_APPROVAL_ATTR_VALUE_CHARS = 1024;
/** Read the per-participant outcomes under one named response node. */
const parseParticipantOutcomes = (node, operation, participantList, errorCode = 'groups/invalid-response', 
// HB-982 addendum 111: the caller hands one examined
// budget across every action container in the
// response — the budget used to restart per call.
examinedBudget) => {
    if (!node) {
        throw new errors_js_1.KernelError(errorCode, `${operation} response carried no outcome node`, {});
    }
    // fix2223 (HB-982 addendum 259): a container, its
    // content array or the requested list carrying a
    // definitive refusal beside lawful entries still
    // minted a '200' outcome — success stated by a
    // reading its sender declared failed. The refusal
    // takes this parser's invalid-response verdict.
    if (nodeOrContentHasDefinitiveFields(node) || hasDefinitiveFields(participantList)) {
        throw new errors_js_1.KernelError(errorCode, `${operation} response carried a definitive refusal beside its outcomes`, {});
    }
    // HB-1004 addendum 313: the requested list is host
    // input to an exported parser — a non-array list or a
    // non-string entry threw raw out of the includes()
    // probe below instead of this site's verdict. Snapshot
    // the entries once under a guard.
    if (!isArrayValue(participantList)) {
        throw new errors_js_1.KernelError(errorCode, `${operation} participant list must be an array of participant ids`, {});
    }
    // HB-982 addendum 189 (fix1552): the snapshot read
    // the whole list unbounded — 50,000 entries were
    // read for one outcome, and the requestedByClass
    // loop below grew with it. The snapshot examines
    // at most MAX_PARTICIPANTS_UPDATE_TOTAL entries
    // (the sibling snapshot bound in this file) and
    // refuses past it, so the examined work stays
    // bounded however long the host list runs.
    const requestedList = [];
    try {
        const list = participantList;
        const length = list.length;
        if (!Number.isSafeInteger(length) || length < 0 || length > MAX_PARTICIPANTS_UPDATE_TOTAL) {
            throw new errors_js_1.KernelError(errorCode, `${operation} participant list exceeds the examined bound`, { limit: MAX_PARTICIPANTS_UPDATE_TOTAL });
        }
        for (let index = 0; index < length; index += 1) {
            const entry = list[index];
            if (typeof entry !== 'string') {
                throw new errors_js_1.KernelError(errorCode, `${operation} participant list entries must be participant id strings`, {});
            }
            requestedList.push(entry);
        }
        // HB-982 addendum 200 (fix1669): the walk above trusts
        // the one-read length claim, so a list under-claiming
        // its length silently dropped the participants past
        // the claim — they earned no outcome even when the
        // server stated one. An entry readable at the claimed
        // end proves the claim false; the list is inconsistent
        // and refuses instead of answering for a prefix.
        if (list[length] !== undefined) {
            throw new errors_js_1.KernelError(errorCode, `${operation} participant list understates its length`, {});
        }
    }
    catch (error) {
        if (isKernelError(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError(errorCode, `${operation} participant list could not be read`, {});
    }
    // An entry without an id names no participant, so it earns no
    // outcome at all — reporting it with the default '200' would
    // fabricate a success the server never stated.
    const outcomes = [];
    // HB-1007 add. 1: an outcome naming a jid this call never
    // requested was accepted and, at status '200', emitted as
    // applied (mirrors the HB-1007 group filter). Only requested
    // jids earn outcomes; a bare requested id matches its
    // full-jid answer form.
    const requested = new Set(requestedList);
    const requestedBare = new Set(requestedList.filter((entry) => !entry.includes('@')));
    // HB-795 addendum 56: a hosted-form answer for a
    // plain-form request of the same class and userpart read
    // as 'missing' — matching compares userpart + address
    // class, and the outcome still names the form the host
    // requested. The first requested form of a
    // class+userpart keys the cross-form slot; an exact
    // spelling match always wins first (mirrors groups).
    const requestedByClass = new Map();
    for (const entry of requestedList) {
        const kind = (0, identity_js_1.classifyAddress)(entry);
        if (kind === 'user-pn' || kind === 'user-lid') {
            const key = `${kind}:${entry.split('@')[0]}`;
            if (!requestedByClass.has(key)) {
                requestedByClass.set(key, entry);
            }
        }
    }
    // HB-982: cap the response like every sibling parser — an
    // anomalous response must not grow the outcomes without bound.
    // HB-1007 addendum 2: bare answers count only on participant
    // domains (a '@newsletter' answer was accepted as applied),
    // and the first outcome per jid wins over conflicting
    // duplicates (mirrors the group filter).
    const seenOutcomeJids = new Set();
    examinedBudget = bindExaminedBudget(examinedBudget, errorCode);
    // HB-982 addendum 68: the cap counts outcomes that pass
    // the requested/dedupe filter — capping the raw child
    // scan first let 1024 unrequested entries shadow the
    // one valid outcome behind them. A separate examined
    // budget bounds the scan (mirrors the groups parser).
    let outcomesExamined = 0;
    for (const { tag: entryTag, node: entry } of (0, iq_js_1.iterateChildren)(node)) {
        // HB-982 addendum 108: junk-tag children spend the
        // budget too — counting only participant entries
        // let an unbounded junk prefix walk whole.
        outcomesExamined++;
        if (outcomesExamined > MAX_PARTICIPANT_EXAMINE || outcomes.length >= MAX_PARTICIPANTS) {
            break;
        }
        if (examinedBudget !== undefined) {
            examinedBudget.remaining -= 1;
            if (examinedBudget.remaining < 0) {
                break;
            }
        }
        if (entryTag !== 'participant') {
            continue;
        }
        // fix2223: an entry node (or its content array)
        // carrying a definitive refusal earns no outcome
        // at all — the entry's attrs error status is a
        // different, recorded field and still judges
        // through participantOutcomeStatus below.
        if (nodeOrContentHasDefinitiveFields(entry)) {
            throw new errors_js_1.KernelError(errorCode, `${operation} response carried a definitive refusal beside a participant outcome`, {});
        }
        // HB-852 addenda 5/6 + HB-1004 addendum 208
        // (mirrors groups): identity resolves through the
        // roster chain with the raw jid as fallback, from
        // one snapshot read, and every valid identity form
        // the entry states is matched — a leading-zero or
        // cross-form (PN<->LID) answer used to earn no
        // outcome here and read as 'missing'.
        const identities = outcomeIdentitiesOf(entry);
        if (identities.length === 0) {
            continue;
        }
        // HB-795 addendum 29: matching keys on the canonical
        // spelling — a device-suffixed or leading-zero answer
        // names the requested participant, and two spellings
        // of one answer earn one outcome (mirrors groups).
        // HB-852 addendum 6: the outcome names the requested
        // form that matched, so the fill and the emit credit
        // the participant the host asked about, in the form
        // it asked.
        let matchedRequested;
        for (const identity of identities) {
            if (requested.has(identity)) {
                matchedRequested = identity;
                break;
            }
        }
        if (matchedRequested === undefined) {
            for (const identity of identities) {
                const kind = (0, identity_js_1.classifyAddress)(identity);
                if (kind !== 'user-pn' && kind !== 'user-lid') {
                    continue;
                }
                const crossForm = requestedByClass.get(`${kind}:${identity.split('@')[0]}`);
                if (crossForm !== undefined) {
                    matchedRequested = crossForm;
                    break;
                }
                const bareUser = identity.split('@')[0];
                if (requestedBare.has(bareUser)) {
                    matchedRequested = bareUser;
                    break;
                }
            }
        }
        if (matchedRequested === undefined) {
            continue;
        }
        // HB-795 add. 26: one bare requested id answered in
        // both address forms (PN and LID) earned two
        // outcomes for one participant (mirrors groups).
        // The dedupe key is the matched requested identity.
        const outcomeKey = `req:${matchedRequested}`;
        if (seenOutcomeJids.has(outcomeKey)) {
            continue;
        }
        // HB-974 addendum 17: a present-but-malformed error
        // earns no outcome — never a fabricated '200'
        // (mirrors groups).
        const status = (0, exports.participantOutcomeStatus)(entry);
        if (status === undefined) {
            continue;
        }
        seenOutcomeJids.add(outcomeKey);
        outcomes.push({ jid: matchedRequested, status });
    }
    return outcomes;
};
exports.parseParticipantOutcomes = parseParticipantOutcomes;
/**
 * HB-852 addendum 3: a requested participant the response never
 * named — or named only with a malformed status, which earns no
 * outcome in the parser above — used to vanish from the result
 * while the call resolved as a partial success (mirrors groups).
 * Every requested participant earns an explicit outcome; an
 * unanswered one is 'missing', never a fabricated '200'. The fill
 * runs after candidate selection, so an empty first container
 * still yields to a fuller one behind it.
 */
const fillMissingOutcomes = (outcomes, participantList) => {
    // HB-1004 addendum 313: both lists are host input to an
    // exported helper — unreadable shapes threw raw out of
    // the map/iteration instead of this site's verdict.
    if (!isArrayValue(outcomes) || !isArrayValue(participantList)) {
        throw new errors_js_1.KernelError('groups/invalid-response', 'fillMissingOutcomes requires outcome and participant arrays', {});
    }
    // fix2223 (HB-982 addendum 259): either list carrying
    // a definitive refusal beside lawful entries still
    // filled 'missing' outcomes from a failed reading.
    if (hasDefinitiveFields(outcomes) || hasDefinitiveFields(participantList)) {
        throw new errors_js_1.KernelError('groups/invalid-response', 'fillMissingOutcomes inputs carried a definitive refusal beside their entries', {});
    }
    // HB-982 addendum 190 (fix1553): both lists were
    // walked unbounded and the fill pushed without a
    // cap — 200,000 participants grew the caller's
    // outcomes array to 200,000 entries. Both lists
    // snapshot under the sibling examined bound
    // (MAX_PARTICIPANTS_UPDATE_TOTAL), the needed
    // fills are counted before any push lands (a
    // refusal leaves the caller's array untouched),
    // and the filled total caps at MAX_PARTICIPANTS,
    // the outcome cap parseParticipantOutcomes
    // already enforces.
    const answeredJids = new Set();
    try {
        const snapshotList = (list, label) => {
            const length = list.length;
            if (!Number.isSafeInteger(length) || length < 0 || length > MAX_PARTICIPANTS_UPDATE_TOTAL) {
                throw new errors_js_1.KernelError('groups/invalid-response', `fillMissingOutcomes ${label} exceeds the examined bound`, { limit: MAX_PARTICIPANTS_UPDATE_TOTAL });
            }
            const snapshot = [];
            for (let index = 0; index < length; index += 1) {
                snapshot.push(list[index]);
            }
            // HB-982 addendum 200 (fix1669): the snapshot walk
            // trusts the one-read length claim — a list
            // under-claiming its length hid the entries past
            // the claim, so participants beyond it were never
            // filled as missing. An entry readable at the
            // claimed end proves the claim false and refuses.
            if (list[length] !== undefined) {
                throw new errors_js_1.KernelError('groups/invalid-response', `fillMissingOutcomes ${label} understates its length`, {});
            }
            return snapshot;
        };
        const outcomesSnapshot = snapshotList(outcomes, 'outcomes');
        for (const entry of outcomesSnapshot) {
            if (!isRecordValue(entry) || typeof entry['jid'] !== 'string') {
                throw new errors_js_1.KernelError('groups/invalid-response', 'fillMissingOutcomes outcomes must carry string jids', {});
            }
            // fix2223: an outcome record carrying a
            // definitive refusal beside its status is not
            // an answered participant.
            if (hasDefinitiveFields(entry)) {
                throw new errors_js_1.KernelError('groups/invalid-response', 'fillMissingOutcomes outcome carried a definitive refusal beside its status', {});
            }
            answeredJids.add(entry['jid']);
        }
        const missing = [];
        for (const participant of snapshotList(participantList, 'participants')) {
            if (typeof participant !== 'string') {
                throw new errors_js_1.KernelError('groups/invalid-response', 'fillMissingOutcomes participant entries must be participant id strings', {});
            }
            // fix2078 (HB-849 addendum 40): a filled outcome
            // names a participant the server could have
            // answered for — the entry takes the clean-
            // identifier + canonical user-domain binding
            // every other participant surface in this file
            // enforces (canonicalOutboundParticipant's
            // domain, account spelling). A foreign-domain,
            // newsletter or group spelling, or a
            // megabyte-long jid, used to be fabricated into
            // a 'missing' outcome verbatim.
            const participantKind = (0, identity_js_1.classifyAddress)(participant);
            const parsedParticipant = (0, jid_js_1.parseJid)(participant);
            if (!(0, iq_js_1.isCleanIdentifier)(participant) ||
                (participantKind !== 'user-pn' && participantKind !== 'user-lid') ||
                parsedParticipant === undefined ||
                !/^(?:0|[1-9][0-9]{0,31})$/.test(parsedParticipant.user) ||
                participant !== `${parsedParticipant.user}@${parsedParticipant.server}`) {
                throw new errors_js_1.KernelError('groups/invalid-response', 'fillMissingOutcomes participant entries must be canonical user jids', {});
            }
            if (!answeredJids.has(participant)) {
                answeredJids.add(participant);
                missing.push(participant);
            }
        }
        // HB-982 addendum 200 (fix1669): the cap counts the
        // snapshotted outcomes, not a fresh length read — a
        // second read could understate the list the fill is
        // about to grow past the cap.
        if (outcomesSnapshot.length + missing.length > MAX_PARTICIPANTS) {
            throw new errors_js_1.KernelError('groups/invalid-response', 'fillMissingOutcomes filled outcomes exceed the participant cap', { limit: MAX_PARTICIPANTS });
        }
        for (const participant of missing) {
            outcomes.push({ jid: participant, status: 'missing' });
        }
    }
    catch (error) {
        if (isKernelError(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('groups/invalid-response', 'fillMissingOutcomes inputs could not be read', {});
    }
    return outcomes;
};
exports.fillMissingOutcomes = fillMissingOutcomes;
/**
 * Read the approval-request records under one named
 * response node. The request entries are plain attribute
 * records on the wire; copy only string attributes into a
 * fresh record so the caller never receives the response
 * node's own map.
 */
const parseApprovalRequestRecords = (node, examinedBudget, errorCode = 'groups/invalid-response') => {
    // fix2224 (HB-795 addendum 151): a container (or its
    // content array) carrying a definitive refusal beside
    // lawful entries still surfaced requesters a host
    // could approve. The container takes this parser's
    // invalid-response verdict, so a lawful container
    // behind it still wins at the candidate merge.
    if (nodeOrContentHasDefinitiveFields(node)) {
        throw new errors_js_1.KernelError(errorCode, 'approval requests response carried a definitive refusal beside its records', {});
    }
    // HB-982 addendum 68: the cap counts records that state
    // at least one copied attribute, deduplicated — capping
    // the raw child scan first let 1024 empty or duplicate
    // entries shadow the distinct tail behind them. A
    // separate examined budget bounds the scan.
    const records = [];
    // HB-795 add. 26: the same approval request listed
    // twice surfaced twice. Requests dedupe by their
    // jid when stated, else by the whole copied record;
    // first copy wins.
    // HB-795 addendum 68: "wins" is per attribute — a
    // sparse first record ({jid} alone) used to shadow
    // the rich copy's request_method/t behind it. A
    // duplicate completes only the attributes the first
    // copy left unstated.
    const seenRequests = new Map();
    examinedBudget = bindExaminedBudget(examinedBudget, errorCode);
    let examinedRequests = 0;
    for (const { tag: requestTag, node: entry } of (0, iq_js_1.iterateChildren)(node)) {
        // HB-982 addendum 108: junk-tag children spend the
        // budget too, like the outcome scan above.
        examinedRequests++;
        if (examinedRequests > exports.MAX_APPROVAL_REQUESTS * 8) {
            break;
        }
        // HB-982 addendum 111: the caller's budget spans
        // every approval container in the response.
        if (examinedBudget !== undefined) {
            examinedBudget.remaining -= 1;
            if (examinedBudget.remaining < 0) {
                break;
            }
        }
        if (requestTag !== 'membership_approval_request') {
            continue;
        }
        // fix2224: an entry node (or its content array)
        // carrying a definitive refusal states no
        // requester; the lawful entries beside it stand.
        if (nodeOrContentHasDefinitiveFields(entry)) {
            continue;
        }
        const record = (() => {
            const record = {};
            // HB-982 addendum 24: the entry count was capped
            // but each entry's attribute map was copied whole
            // — one entry carrying 100_000 attrs cost a full
            // copy. Copy at most the per-entry budget and
            // skip oversize values.
            // HB-982 addendum 108: Object.entries
            // materialised the whole map (every value read)
            // before the copy budget could break. The
            // enumeration now walks keys lazily under its
            // own examined budget, reading a value only
            // when its key is examined.
            let copied = 0;
            let attrsExamined = 0;
            // HB-1004 addendum 143: a throwing attrs getter
            // is a malformed response entry, refused
            // structurally instead of escaping raw.
            let attrsRecord;
            try {
                const rawAttrs = entry.attrs;
                attrsRecord = rawAttrs !== null && typeof rawAttrs === 'object' ? rawAttrs : {};
            }
            catch {
                throw new errors_js_1.KernelError(errorCode, 'approval request entry attributes could not be read', {});
            }
            // fix2224: the attribute map itself carrying a
            // definitive refusal (acknowledged:false, a
            // non-empty error) states no requester — the
            // empty record is skipped below like a
            // jid-less one.
            if (hasDefinitiveFields(attrsRecord)) {
                return record;
            }
            // HB-982 addendum 204 (fix1760): the jid is the
            // record's identity, not an optional attribute —
            // read it directly, ahead of the budgeted
            // enumeration, under the same value judgement, so
            // attribute order (64 valid attrs, or 512 blank
            // ones, ahead of the jid) cannot drop the
            // requester the server stated. The caps below
            // then bound only the optional attributes; the
            // enumeration skips the jid it already copied.
            try {
                const jidValue = attrsRecord['jid'];
                if (typeof jidValue === 'string' &&
                    jidValue.length <= MAX_APPROVAL_ATTR_VALUE_CHARS &&
                    !(0, safe_render_js_1.hasLoneSurrogate)(jidValue) &&
                    !DISPLAY_TEXT_FORBIDDEN.test(jidValue) &&
                    jidValue.trim().length > 0) {
                    record['jid'] = jidValue;
                }
                for (const name in attrsRecord) {
                    attrsExamined += 1;
                    if (attrsExamined > MAX_APPROVAL_ATTRS_PER_ENTRY * 8 || copied >= MAX_APPROVAL_ATTRS_PER_ENTRY) {
                        break;
                    }
                    if (!Object.prototype.hasOwnProperty.call(attrsRecord, name)) {
                        continue;
                    }
                    // HB-982 addendum 196 (fix1642): a
                    // `__proto__` key assigned to the plain
                    // record is a prototype-setter no-op —
                    // no own property landed, yet `copied`
                    // rose, so the ghost copy spent the
                    // budget ahead of the requester jid and
                    // the request vanished silently. The
                    // key never lands, so it is skipped
                    // before the copy.
                    if (name === '__proto__' || name === 'jid') {
                        continue;
                    }
                    const value = attrsRecord[name];
                    // HB-1018 addendum 79: a lone-surrogate
                    // value was copied verbatim into the
                    // host record — it states nothing
                    // well-formed, so it is omitted like a
                    // blank one.
                    // HB-1018 addendum 92: a blank value
                    // states nothing either — a record
                    // {jid: ''} passed the stated-attribute
                    // check below, surfaced as a requester,
                    // and its '' dedupe key swallowed every
                    // later blank-jid request. Blank values
                    // are not copied; a record left with no
                    // copied attribute is skipped below, and
                    // a blank-jid record dedupes by its whole
                    // remaining record.
                    // HB-982 addendum 122: the attribute
                    // NAME was copied uncapped — a
                    // 100.000-char name landed whole as a
                    // host record key. The name takes the
                    // shared clean-identifier judgement
                    // (length cap, no whitespace/control/
                    // bidi/surrogate bytes).
                    // HB-1018 addendum 103: the VALUE was
                    // copied verbatim under length +
                    // surrogate + trim checks alone — a
                    // U+202E/BEL-bearing name rode into
                    // the host record. A value carrying
                    // the forbidden display alphabet is
                    // omitted like a blank one.
                    if ((0, iq_js_1.isCleanIdentifier)(name) &&
                        typeof value === 'string' &&
                        value.length <= MAX_APPROVAL_ATTR_VALUE_CHARS &&
                        !(0, safe_render_js_1.hasLoneSurrogate)(value) &&
                        !DISPLAY_TEXT_FORBIDDEN.test(value) &&
                        value.trim().length > 0) {
                        record[name] = value;
                        copied += 1;
                    }
                }
            }
            catch {
                throw new errors_js_1.KernelError(errorCode, 'approval request entry attributes could not be read', {});
            }
            return record;
        })();
        if (Object.keys(record).length === 0) {
            continue;
        }
        // HB-795 addendum 29: the same requester in a
        // device-suffixed spelling is the same request —
        // dedupe keys on the canonical spelling, and the
        // record carries it too.
        // HB-849 addendum 19: the spelling helper only
        // normalised — a newsletter, group or non-digit
        // jid surfaced verbatim as a requester fact and
        // dedupe key. The record's jid binds to the
        // canonical capped user address like every other
        // surfaced identity in this file; a present jid
        // naming no user omits the record.
        // HB-849 addendum 36: an approval record's identity
        // IS its jid — a record without one surfaced as a
        // requester no approve/reject call could act on,
        // inflating the requester count. The emptier shape
        // stated the stronger fact; a jid-less record is
        // omitted like a garbage-jid one.
        if (record['jid'] === undefined) {
            continue;
        }
        const boundJid = userAddressOf(canonicalParticipantSpelling(record['jid']));
        if (boundJid === undefined) {
            continue;
        }
        record['jid'] = boundJid;
        // HB-795 addendum 79: the dedupe key folds the
        // hosted class — the same requester stated plain
        // and hosted is one request, and the first stated
        // jid form stays the record's jid.
        const requestKey = (0, identity_js_1.userIdentityKeyOf)(record['jid']);
        const existingRequest = seenRequests.get(requestKey);
        if (existingRequest !== undefined) {
            for (const [name, value] of Object.entries(record)) {
                if (existingRequest[name] === undefined) {
                    existingRequest[name] = value;
                }
            }
            continue;
        }
        // HB-795 addendum 135 (fix1858): the cap stops only
        // new requesters — a duplicate behind a full listing
        // still completes the sparse first copy above, under
        // the examined budget. Breaking here used to lose
        // the rich copy's request_method/t.
        if (records.length >= exports.MAX_APPROVAL_REQUESTS) {
            continue;
        }
        seenRequests.set(requestKey, record);
        records.push(record);
    }
    return records;
};
exports.parseApprovalRequestRecords = parseApprovalRequestRecords;
const newKey = () => (0, node_crypto_1.randomBytes)(10).toString('hex');
/**
 * One normalization for group ids: a bare id keys as the full @g.us
 * jid everywhere (HB-793). HB-804: a non-string id used to throw a
 * raw TypeError from `.includes` here — for leaveGroup only after
 * its query had already departed — so refuse it at this choke
 * point with a structured error instead.
 */
const normalizeGroupId = (id, errorCode = 'service/invalid-request') => {
    if (typeof id !== 'string') {
        throw new errors_js_1.KernelError(errorCode, 'a group id must be a string', {});
    }
    // HB-849 add. 3: an empty or whitespace-only id used to
    // normalize to the group server address itself ('@g.us') or a
    // whitespace userpart (' @g.us'), so the query departed to the
    // server address and resolved as a success. An id with no
    // userpart, no domain, or any whitespace names no group.
    // HB-1018 addendum 24 / HB-982 addendum 17: control bytes and
    // overlong ids name no group either — the shared predicate caps
    // length before the split below and refuses both alphabets.
    if (!(0, iq_js_1.isCleanIdentifier)(id) || id.startsWith('@') || id.endsWith('@')) {
        throw new errors_js_1.KernelError(errorCode, 'a group id must carry a non-empty userpart', {});
    }
    // HB-849 addendum 5: an id carrying '@' used to pass verbatim
    // whatever its domain — '123@newsletter' departed as a group
    // query, '123@g.us@evil.example' as a multi-@ address, and the
    // cache keyed an id no legitimate metadata could ever match.
    // A qualified group id is exactly one '@' on the g.us domain;
    // a bare id still keys as the full @g.us jid.
    let userPart = id;
    if (id.includes('@')) {
        const parts = id.split('@');
        if (parts.length !== 2 || parts[1] !== 'g.us') {
            throw new errors_js_1.KernelError(errorCode, 'a group id must be a bare id or a @g.us jid', {});
        }
        userPart = parts[0];
    }
    // HB-849 addendum 6: the userpart's own shape was never
    // checked — a leading-zero spelling ('00123@g.us') keyed a
    // ghost cache entry the canonical id could never hit, a
    // device suffix ('123:5@g.us') named no group, and a
    // non-digit userpart departed verbatim. A group userpart is
    // one or two hyphen-joined decimal segments (the legacy
    // creator-timestamp form), each in canonical spelling.
    // HB-849 addendum 10: each segment also caps at 32 digits
    // (the user-address bound) — only the total identifier
    // length capped it before, so a 200-digit segment departed
    // as a group query and keyed the cache.
    // HB-849 addendum 34: a segment of exactly "0" is
    // canonical spelling but names no group — the group
    // segment "0" is a ghost group and a creator segment
    // "0" is the dead PSA user — yet it parsed, departed
    // as a query target, and keyed the cache. Each segment
    // must carry a non-zero leading digit.
    if (!/^[1-9][0-9]{0,31}(?:-[1-9][0-9]{0,31})?$/.test(userPart)) {
        throw new errors_js_1.KernelError(errorCode, 'a group id must carry a canonical decimal userpart', {});
    }
    return id.includes('@') ? id : `${id}@g.us`;
};
/**
 * HB-794: callers never receive the cached object itself — a host that
 * mutates a returned metadata would otherwise poison the cache for
 * every later fetch. GroupMetadata is a flat record plus a flat
 * participant list, so a two-level copy is a complete copy.
 */
/**
 * Complete a bulk record from a duplicate copy (HB-795
 * addendum 68): the first copy of an id wins every field
 * it stated, and fields it left unstated are completed
 * from the later copy — a sparse first copy ({id} alone:
 * blank subject, no creator, empty roster) used to shadow
 * the rich copy behind it, so facts the server stated
 * never reached return, cache or emit. A boolean true is
 * a stated child presence and a false is its absence
 * (HB-795 addendum 140, fix1864), so a true completes a
 * sparse false; a stated false never erases a true.
 * Returns the participants
 * the completion added, so the caller spends the shared
 * budget only on roster actually completed.
 */
// HB-897 addendum 20 (fix1736): the roster completion
// knows both copies' truncation verdicts. A truncated
// target completed from a whole source roster (union by
// participant id) is whole again — the partial first copy
// used to shadow the whole duplicate forever, because
// completion only filled an EMPTY roster and the combined
// verdict never recovered.
const completeGroupMetadataFrom = (target, source, roster) => {
    const fill = (field) => {
        if (target[field] === undefined && source[field] !== undefined) {
            target[field] = source[field];
        }
    };
    if (target.subject === '' && source.subject !== '') {
        target.subject = source.subject;
    }
    // HB-795 addendum 140 (fix1864): true is presence the
    // parser stated from a child tag, false is absence —
    // the rich copy's stated settings complete the sparse
    // copy instead of staying first-stated defaults.
    target.announce ||= source.announce;
    target.restrict ||= source.restrict;
    target.joinApprovalMode ||= source.joinApprovalMode;
    target.isCommunity ||= source.isCommunity;
    // fix1306: paired fields complete only as the unit the
    // parser and the merge keep paired — a description body
    // pairs only with its own id and attribution, subject
    // attribution describes only the subject it accompanied,
    // and a PN pairing stands only against the author it
    // was stated for. Per-field completion fabricated
    // pairings no copy ever stated.
    if (source.subject === target.subject) {
        fill('subjectAuthor');
        fill('subjectSetAt');
        if (target.subjectAuthorPn === undefined) {
            const paired = pairedPnOf(source.subjectAuthorPn, target.subjectAuthor);
            if (paired !== undefined) {
                target.subjectAuthorPn = paired;
            }
        }
        if (source.subjectAuthor !== undefined && source.subjectAuthor === target.subjectAuthor) {
            fill('subjectAuthorUsername');
        }
    }
    fill('owner');
    if (target.ownerPn === undefined) {
        const paired = pairedPnOf(source.ownerPn, target.owner);
        if (paired !== undefined) {
            target.ownerPn = paired;
        }
    }
    if (source.owner !== undefined && source.owner === target.owner) {
        fill('ownerUsername');
    }
    fill('creation');
    fill('size');
    fill('ephemeralDuration');
    fill('description');
    const descriptionPaired = source.description !== undefined && source.description === target.description;
    if (target.descriptionId === undefined && source.descriptionId !== undefined && (target.description === undefined || descriptionPaired)) {
        target.descriptionId = source.descriptionId;
    }
    if (descriptionPaired) {
        fill('descriptionAuthor');
        fill('descriptionSetAt');
        if (target.descriptionAuthorPn === undefined) {
            const paired = pairedPnOf(source.descriptionAuthorPn, target.descriptionAuthor);
            if (paired !== undefined) {
                target.descriptionAuthorPn = paired;
            }
        }
        if (source.descriptionAuthor !== undefined && source.descriptionAuthor === target.descriptionAuthor) {
            fill('descriptionAuthorUsername');
        }
    }
    fill('memberAddMode');
    fill('linkedParent');
    if (target.encryptionKeys === undefined && source.encryptionKeys !== undefined) {
        const copiedKeys = (0, exports.copyGroupMetadata)(source).encryptionKeys;
        if (copiedKeys !== undefined) {
            target.encryptionKeys = copiedKeys;
        }
    }
    if (target.participants.length === 0 && source.participants.length > 0) {
        target.participants = source.participants.map((participant) => ({ ...participant }));
        // HB-795 addendum 84: the completed roster raises
        // the size floor with it — the sparse copy's size
        // (the parser always states one, so the fill above
        // never fires) stayed below the roster it now
        // carries, publishing the impossible
        // size < participants.length the parser's own
        // floor forbids. The completed size is the
        // largest of the two stated sizes and the roster.
        target.size = Math.max(target.size ?? 0, source.size ?? 0, target.participants.length);
        return { addedParticipants: target.participants.length, rosterWhole: !roster.sourceTruncated };
    }
    // HB-897 addendum 20 (fix1736): a truncated target
    // roster is a partial parse, not a stated roster — a
    // whole duplicate in the same response supersedes it.
    // Union by participant id (the target's parsed entries
    // are genuine; the whole source is the complete list),
    // and the combined record is whole again.
    if (roster.targetTruncated && !roster.sourceTruncated && source.participants.length > 0) {
        const known = new Set(target.participants.map((participant) => participant.id));
        let addedParticipants = 0;
        for (const participant of source.participants) {
            if (!known.has(participant.id)) {
                known.add(participant.id);
                target.participants.push({ ...participant });
                addedParticipants += 1;
            }
        }
        target.size = Math.max(target.size ?? 0, source.size ?? 0, target.participants.length);
        return { addedParticipants, rosterWhole: true };
    }
    return { addedParticipants: 0, rosterWhole: false };
};
const copyGroupMetadata = (metadata) => {
    // HB-1004 addenda 136/143: a throwing field/participants/key
    // getter on the record being copied is a malformed metadata
    // record, refused structurally — never the raw host throw.
    // fix2118 (HB-982 addendum 249): the copy itself is capped
    // before anything is copied — the parser bounds a roster
    // at MAX_PARTICIPANTS and a key at
    // MAX_GROUP_ENCRYPTION_KEY_BYTES, but this exported copy
    // (cache/emit paths) materialised a hostile record's
    // roster and key bytes whole, without either cap.
    try {
        // fix2281 (HB-795 addendum 155): metadata carrying a
        // definitive refusal field — on the record, its
        // roster, a participant, the encryption-keys
        // container, a key record or the key bytes — states
        // its sender's verdict that the material was not
        // issued, so no level of it copies as a lawful
        // record.
        if (hasDefinitiveFields(metadata)) {
            throw new errors_js_1.KernelError('groups/invalid-response', 'group metadata carried a definitive refusal field', {});
        }
        const participants = metadata.participants;
        if (hasDefinitiveFields(participants)) {
            throw new errors_js_1.KernelError('groups/invalid-response', 'group metadata participants carried a definitive refusal field', {});
        }
        if (participants.length > MAX_PARTICIPANTS) {
            throw new errors_js_1.KernelError('groups/invalid-response', `group metadata participants exceed the ${MAX_PARTICIPANTS}-participant copy cap`, {
                cap: MAX_PARTICIPANTS,
                count: participants.length
            });
        }
        const encryptionKeys = metadata.encryptionKeys;
        const assertKeyWithinCap = (key) => {
            const byteLength = key instanceof Uint8Array ? (0, safe_render_js_1.intrinsicByteLength)(key) : key.length;
            if (typeof byteLength === 'number' && byteLength > MAX_GROUP_ENCRYPTION_KEY_BYTES) {
                throw new errors_js_1.KernelError('groups/invalid-response', `group metadata encryption key exceeds the ${MAX_GROUP_ENCRYPTION_KEY_BYTES}-byte copy cap`, {
                    cap: MAX_GROUP_ENCRYPTION_KEY_BYTES,
                    byteLength
                });
            }
        };
        if (encryptionKeys !== undefined) {
            // fix2281: the keys container, each key record
            // and the key bytes themselves are judged before
            // any key material is copied.
            if (hasDefinitiveFields(encryptionKeys) ||
                hasDefinitiveFields(encryptionKeys.groupEncryptionKey) ||
                hasDefinitiveFields(encryptionKeys.groupEncryptionKey.key) ||
                (encryptionKeys.membershipFormKey !== undefined &&
                    (hasDefinitiveFields(encryptionKeys.membershipFormKey) || hasDefinitiveFields(encryptionKeys.membershipFormKey.key)))) {
                throw new errors_js_1.KernelError('groups/invalid-response', 'group metadata encryption keys carried a definitive refusal field', {});
            }
            assertKeyWithinCap(encryptionKeys.groupEncryptionKey.key);
            if (encryptionKeys.membershipFormKey !== undefined) {
                assertKeyWithinCap(encryptionKeys.membershipFormKey.key);
            }
        }
        // The walk itself is bounded too: a length that lied
        // to the cap check above cannot copy past the cap.
        const copiedParticipants = [];
        for (const participant of participants) {
            if (copiedParticipants.length >= MAX_PARTICIPANTS) {
                throw new errors_js_1.KernelError('groups/invalid-response', `group metadata participants exceed the ${MAX_PARTICIPANTS}-participant copy cap`, {
                    cap: MAX_PARTICIPANTS
                });
            }
            // fix2281: a participant entry carrying the
            // refusal beside its identity is not a roster
            // entry the copy may carry.
            if (hasDefinitiveFields(participant)) {
                throw new errors_js_1.KernelError('groups/invalid-response', 'group metadata participant carried a definitive refusal field', {});
            }
            copiedParticipants.push({ ...participant });
        }
        return {
            ...metadata,
            participants: copiedParticipants,
            ...(encryptionKeys !== undefined
                ? {
                    encryptionKeys: {
                        groupEncryptionKey: {
                            ...encryptionKeys.groupEncryptionKey,
                            key: new Uint8Array(encryptionKeys.groupEncryptionKey.key)
                        },
                        ...(encryptionKeys.membershipFormKey !== undefined
                            ? {
                                membershipFormKey: {
                                    ...encryptionKeys.membershipFormKey,
                                    key: new Uint8Array(encryptionKeys.membershipFormKey.key)
                                }
                            }
                            : {})
                    }
                }
                : {})
        };
    }
    catch (error) {
        if (isKernelError(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('groups/invalid-response', 'group metadata could not be read (an accessor threw)', {});
    }
};
exports.copyGroupMetadata = copyGroupMetadata;
/**
 * Strict non-negative integer parse for server-supplied values
 * that are surfaced to the host as facts (HB-897, mirroring the
 * HB-888 helper in newsletter.ts and the HB-856/HB-859 helper in
 * notifications.ts): unlike sanitizeInt, which collapses garbage
 * to its fallback, a value that is not a finite non-negative number
 * (or a non-empty string that parses to one) is rejected as
 * undefined, so the caller can omit the field instead of surfacing
 * a fabricated 0 the server never sent.
 */
const strictNonNegativeInt = (value) => {
    // Only a plain decimal integer states a count or a stamp:
    // Number() alone would also accept hex ('0x10'), fractions
    // ('1.5'), exponents ('1e400' -> Infinity), whitespace (' '
    // -> 0) and unsafe integers (rounded), and clamping or
    // truncating those would fabricate a value the server never
    // sent.
    if (typeof value === 'number') {
        return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
    }
    if (typeof value !== 'string' || !/^\d+$/.test(value)) {
        return undefined;
    }
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
};
/**
 * HB-897 addendum 5: a strict integer is still not a stated
 * fact when it sits outside the range the value can
 * represent — a creation stamp of 9007199254740991 surfaced
 * verbatim and turned into an Invalid Date downstream, and
 * a group size of the same magnitude stated a membership
 * no group can hold. Epoch-second fields share the one
 * ceiling the rest of the tree uses (the creds/status
 * 2100-01-01 bound); a size above the membership ceiling
 * reads as unstated, like a size that never parsed.
 */
const MAX_EPOCH_SECONDS = 4_102_444_800;
const MAX_GROUP_SIZE = 1_000_000;
const strictEpochSeconds = (value) => {
    const parsed = strictNonNegativeInt(value);
    return parsed !== undefined && parsed <= MAX_EPOCH_SECONDS ? parsed : undefined;
};
const strictGroupSize = (value) => {
    const parsed = strictNonNegativeInt(value);
    return parsed !== undefined && parsed <= MAX_GROUP_SIZE ? parsed : undefined;
};
/**
 * HB-1018 add. 14: a blank identifier from the wire names nobody,
 * yet the truthy guards below stored/emitted ' ' as a fact (and a
 * blank linkedParent even became a query target that killed a
 * legitimate call). A blank inbound field counts as absent:
 * identifiers refuse whitespace anywhere, display text refuses a
 * trim-empty value (the notifications add. 13 shape).
 */
const nonBlankId = (value) => (0, iq_js_1.isCleanIdentifier)(value) ? value : undefined;
const nonBlankText = (value) => 
// HB-982 addendum 40: overlong display text counts as absent,
// like a blank one — it was copied whole into the cache, the
// emit and the return value.
// HB-1018 addendum 61: a lone-surrogate display text is not
// a stated subject/description either — inbound, it counts
// as absent like a blank one.
// HB-1018 addendum 96: control/bidi-bearing display text
// counts as absent the same way (see DISPLAY_TEXT_FORBIDDEN).
value !== undefined && value.length <= MAX_DISPLAY_TEXT_LENGTH && value.trim().length > 0 && !(0, safe_render_js_1.hasLoneSurrogate)(value) && !DISPLAY_TEXT_FORBIDDEN.test(value) ? value : undefined;
/**
 * Parse one recorded encryption-key child (D-1722-A): `key_id` /
 * `key_update_time` numeric attributes plus raw key bytes as the node
 * content. A child without byte content is not a key — it yields
 * undefined instead of a fabricated empty key.
 */
const parseGroupEncryptionKey = (node) => {
    // HB-982 addendum 40: snapshot the content once and cap the
    // key bytes — any byte string at all used to be copied whole
    // as key material (a 1.000.000-byte "key" included). The cap
    // is checked on the copy, whose length is the true length.
    let content;
    try {
        content = node?.content;
    }
    catch {
        return undefined;
    }
    // HB-1004 addendum 105: judge the intrinsic length — a
    // shadowed claim let an empty content through as an empty
    // key, and the stored bytes must be the validated bytes.
    // HB-1004 addendum 204: the instanceof read itself was
    // unguarded — a proxy/revoked view threw raw out of a
    // parser whose contract is "not a key -> undefined".
    let isBytes = false;
    try {
        isBytes = content instanceof Uint8Array;
    }
    catch {
        return undefined;
    }
    if (!isBytes) {
        return undefined;
    }
    const bytes = content;
    const byteLength = (0, safe_render_js_1.intrinsicByteLength)(bytes);
    if (byteLength <= 0 || byteLength > MAX_GROUP_ENCRYPTION_KEY_BYTES) {
        return undefined;
    }
    // HB-1004 addendum 204: the copy rode a shadowable
    // subarray — a throwing shadow produced a 0-byte key
    // that surfaced as key material, and a shadow
    // returning another view stored bytes that were never
    // validated. The copy is built from the view's
    // intrinsic bytes and must measure exactly the
    // validated length.
    let keyBytes;
    try {
        keyBytes = new Uint8Array(bytes);
    }
    catch {
        return undefined;
    }
    if (keyBytes.length !== byteLength) {
        return undefined;
    }
    // HB-897: sanitizeInt collapsed a present-but-garbage key_id /
    // key_update_time ("abc") to its 0 fallback, fabricating a key
    // identity the server never issued. A key child whose numeric
    // attributes do not parse is not a usable key — it yields
    // undefined, like a child without byte content. An absent
    // attribute keeps the previous 0 default (not part of the
    // filing); only present garbage is refused.
    // HB-914 addendum 8: attrOf mapped a present key_id=""
    // to absent, so it took the 0 default and surfaced as
    // keyId 0 — present-but-empty is garbage, like "abc".
    // The raw presence read keeps the two apart.
    const keyIdAttr = node ? rawStringAttr(node, 'key_id') : { present: false };
    const keyUpdateTimeAttr = node ? rawStringAttr(node, 'key_update_time') : { present: false };
    const keyId = !keyIdAttr.present ? 0 : strictNonNegativeInt(keyIdAttr.value);
    // HB-897 addendum 5: key_update_time is an epoch stamp —
    // one beyond the shared ceiling is not a stated update
    // time, so the key child is unusable like a garbage one.
    const keyUpdateTime = !keyUpdateTimeAttr.present ? 0 : strictEpochSeconds(keyUpdateTimeAttr.value);
    if (keyId === undefined || keyUpdateTime === undefined) {
        return undefined;
    }
    return {
        keyId,
        keyUpdateTime,
        // HB-1004 add. 49: copy the wire bytes — the parsed key used
        // to alias the response node's own buffer, so mutating the
        // metadata key rewrote the node (and every re-parse of it).
        key: keyBytes
    };
};
const firstUsableFieldChild = (node, tag, budget, judge) => {
    for (const entry of (0, iq_js_1.iterateChildren)(node)) {
        budget.remaining -= 1;
        if (budget.remaining < 0) {
            break;
        }
        // fix2458 (HB-795 addendum 163): an inner candidate
        // (description body, encryption key child, or the
        // bytes it carries) with a definitive refusal
        // beside its lawful material states nothing — it
        // skips like an unrecorded candidate, so a lawful
        // candidate behind it can still win.
        if (entry.tag === tag && !hasDefinitiveFields(entry.node)) {
            // HB-1004 addendum 105: pin the content once — the
            // definitive judgement and the judge must read the
            // same bytes, never two getter answers.
            let content;
            try {
                content = entry.node?.content;
            }
            catch {
                content = undefined;
            }
            if (!hasDefinitiveFields(content)) {
                const usable = judge({ ...entry.node, content });
                if (usable !== undefined) {
                    return usable;
                }
            }
        }
    }
    return undefined;
};
/** The first usable (non-blank) body text a description candidate states, if any. */
const usableDescriptionBodyOf = (descNode, budget) => firstUsableFieldChild(descNode, 'body', budget, (body) => nonBlankText((0, iq_js_1.textOf)(body)));
/** The key material an encryption_keys candidate states: the first usable group key, plus the first usable membership form key beside it. */
const usableEncryptionKeysOf = (node, budget) => {
    const groupEncryptionKey = firstUsableFieldChild(node, 'group_encryption_key', budget, parseGroupEncryptionKey);
    if (groupEncryptionKey === undefined) {
        return undefined;
    }
    const membershipFormKey = firstUsableFieldChild(node, 'membership_form_key', budget, parseGroupEncryptionKey);
    return {
        groupEncryptionKey,
        ...(membershipFormKey !== undefined ? { membershipFormKey } : {})
    };
};
/**
 * Parse one <group> node into metadata; throws a structured
 * error when malformed. HB-897 addendum 8: the parse also
 * reports whether the roster it read is truncated — the
 * examined budget ran out mid-walk, or unique participants
 * were seen past the storage cap — so a cache writer never
 * stores a partial roster as a complete one.
 */
const parseGroupNodeWithTruncation = (group, participantBudget = MAX_PARTICIPANTS, pinnedId, 
// HB-982 addendum 111: a caller scanning several
// containers hands one examined budget through —
// each container used to restart its own, so junk
// multiplied across containers without bound.
examinedBudget) => {
    if (!group) {
        throw new errors_js_1.KernelError('groups/invalid-response', 'group response carried no group node', {});
    }
    // fix2183 (HB-795 addendum 149): a group node (or its
    // content array) carrying a definitive refusal beside
    // lawful metadata still minted authoritative subject
    // and roster from a reading its sender declared
    // failed. The candidate falls with this parser's
    // invalid-response verdict.
    if (nodeOrContentHasDefinitiveFields(group)) {
        throw new errors_js_1.KernelError('groups/invalid-response', 'group node carried a definitive refusal beside its metadata', {});
    }
    // HB-1004 addendum 105: a caller that already pinned the
    // id (the bulk dedup pre-check) hands it in — re-reading
    // attrs.id here let a flipping getter answer one id to
    // the pre-check and another to the parse, so the record
    // keyed under the flipped id and shadowed its twin.
    const rawId = pinnedId ?? (0, iq_js_1.attrOf)(group, 'id');
    if (!rawId) {
        throw new errors_js_1.KernelError('groups/invalid-response', 'group node carried no id', {});
    }
    const id = normalizeGroupId(rawId, 'groups/invalid-response');
    // HB-982 addendum 8: one pass over the children collects the
    // bounded participant list and every field node the fields
    // below need. The old shape rescanned the whole content
    // per childOf (~9 scans) plus a full filter before the
    // participant slice, so a huge roster cost ~20x its size in tag
    // reads. The walk stops early once the participant cap is full
    // and every field is settled.
    // HB-982 addendum 10: participantBudget is the caller's share of
    // a bulk total; a single-group parse keeps the per-group cap.
    // HB-609 addendum 63: the first node of a tag used to win
    // unconditionally — a blank description, a garbage
    // expiration, an unrecorded mode text, a wrong-domain
    // linked parent or an empty encryption_keys node shadowed
    // the valid candidate behind it, and the metadata silently
    // lost the field (or paired a body with the wrong id).
    // Each value field now keeps the first candidate that
    // passes its own validation (the addendum 58 shape, one
    // level down); presence tags keep their presence reading.
    // A description candidate that states no usable body
    // still names the current description version through
    // its id, exactly as a lone blank description always
    // did — but a winning body pairs only with its own id.
    // HB-1004 addendum 313: Math.trunc ran the budget's
    // valueOf unguarded — a hostile budget object threw raw
    // out of the exported parser. Only a number budget is
    // judged; NaN keeps its historical empty cap.
    if (typeof participantBudget !== 'number') {
        throw new errors_js_1.KernelError('groups/invalid-response', 'group participant budget must be a number', {});
    }
    const participantCap = Math.max(0, Math.min(MAX_PARTICIPANTS, Math.trunc(participantBudget) || 0));
    const seenTags = new Set();
    let descriptionWinner;
    let descriptionIdFallback;
    let memberAddWinner;
    let memberAddSeen = false;
    // HB-914 addendum 15: joinApprovalMode was presence-only —
    // a stated group_join state="off" (and any unrecorded
    // state) read as ON. A recorded state decides; bare
    // presence without a state keeps the presence reading; a
    // present-but-unrecorded state fabricates no ON.
    let joinApprovalWinner;
    let joinApprovalStateSeen = false;
    let joinApprovalExamined = 0;
    let ephemeralWinner;
    let linkedParentWinner;
    let encryptionWinner;
    const fieldsSettled = () => seenTags.has('announcement') &&
        seenTags.has('locked') &&
        seenTags.has('membership_approval_mode') &&
        seenTags.has('parent') &&
        descriptionWinner !== undefined &&
        memberAddWinner !== undefined &&
        ephemeralWinner !== undefined &&
        linkedParentWinner !== undefined &&
        encryptionWinner !== undefined;
    const participants = [];
    // HB-982 addendum 41: the cap counts valid UNIQUE participants.
    // Counting raw entries before validation let 1024 invalid (or
    // duplicate) entries spend the whole roster budget and drop a
    // valid participant behind them; duplicates were also kept
    // verbatim. A separate examined budget bounds the scan.
    // HB-795 addendum 44: uniqueness is cross-form — one person
    // listed as {jid PN, lid} and again as {jid LID,
    // phone_number PN} is one participant, so every identity
    // form an entry carries keys the same roster slot and a
    // later form merges its fields into the first entry.
    // HB-897 addendum 6: unique participants seen past the
    // storage cap still count — the size fallback below
    // states the seen roster, not the truncated one, so the
    // identity map keeps a slot (undefined: counted, not
    // stored) for every unique participant under the
    // examined budget.
    // HB-795 addendum 77: both maps key on the folded
    // class+userpart identity key, never the verbatim
    // stated spelling (see the match below).
    const seenIdentities = new Map();
    // HB-795 addendum 71: the PN/LID claims each roster slot
    // stands on, keyed by every identity the slot is known
    // under (counted-not-stored slots included). A later
    // entry whose same-class claim contradicts the slot's
    // is a cross-entry pairing conflict, not the same
    // person — see the match below.
    const slotClaims = new Map();
    let seenParticipantCount = 0;
    // HB-982 addendum 108: the examined budget counted only
    // participant children, so junk-tag children never spent
    // it — a node whose fields never settle (no parent, no
    // encryption_keys) walked its whole content, however
    // long. Every child examined spends the budget now, and
    // spending it ends the walk whether or not the fields
    // settled.
    // HB-982 addendum 149: one inner-scan budget for every
    // field candidate in this parse (see fieldChildrenNamed).
    examinedBudget = bindExaminedBudget(examinedBudget, 'groups/invalid-response');
    const fieldBudget = examinedBudget ?? { remaining: MAX_PARTICIPANT_EXAMINE };
    let childrenExamined = 0;
    // HB-897 addendum 8: a walk stopped by either examined
    // budget never saw the children behind the stop point —
    // the roster it read is partial, however clean the size
    // arithmetic looks (junk ahead of the participants
    // spends the budget with seen=0, so no size trace of
    // the truncation survives).
    // HB-897 addendum 14: junk BEHIND a provably complete
    // roster is the mirror case — the unique participants
    // seen already equal the stated size and every one is
    // stored, so the budget stop behind them truncates
    // nothing the roster still owes; marking it truncated
    // made the record uncacheable and every read repeated
    // the query. The stated size is pinned once here and
    // reused by the size floor below, so the completeness
    // proof and the published size judge one read.
    const statedSize = strictGroupSize((0, iq_js_1.attrOf)(group, 'size'));
    const rosterProvablyComplete = () => statedSize !== undefined && seenParticipantCount === statedSize && participants.length === seenParticipantCount;
    let rosterTruncated = false;
    // HB-897 addendum 16 (fix1558): the budget stop
    // judged only the roster — fields stated behind
    // the stop point (announcement, member_add_mode)
    // were never read, yet a provably complete roster
    // in front of the junk marked the record complete
    // and the defaults (announce=false,
    // memberAddMode=admin) were published AND cached
    // as the group's stated settings. fieldsSettled
    // above was defined for exactly this and never
    // wired. A budget stop now continues as a bounded
    // field-only scan (participants no longer spend
    // work): fields behind the stop point settle, and
    // only when the field scan itself runs out of
    // budget with fields still unsettled does the stop
    // truncate on field grounds. A field scan that
    // reaches the end of the children proves the
    // unstated fields absent, so the addendum 14
    // tail-junk case (no fields anywhere) stays
    // complete and cacheable.
    let budgetSpent = false;
    let fieldScanExamined = 0;
    for (const { tag, node: entry } of (0, iq_js_1.iterateChildren)(group)) {
        // fix2183: a participant child carrying a
        // definitive refusal beside its identity is not
        // a roster member the sender stated (the
        // community parser's fix2230 judgement, mirrored).
        if (tag === 'participant' && nodeOrContentHasDefinitiveFields(entry)) {
            throw new errors_js_1.KernelError('groups/invalid-response', 'group participant carried a definitive refusal beside its identity', {});
        }
        childrenExamined += 1;
        if (!budgetSpent && childrenExamined > MAX_PARTICIPANT_EXAMINE) {
            budgetSpent = true;
        }
        if (!budgetSpent && examinedBudget !== undefined) {
            examinedBudget.remaining -= 1;
            if (examinedBudget.remaining < 0) {
                budgetSpent = true;
            }
        }
        if (budgetSpent) {
            fieldScanExamined += 1;
            if (fieldScanExamined > MAX_GROUP_FIELD_SCAN_EXAMINE) {
                rosterTruncated = !(rosterProvablyComplete() && fieldsSettled());
                break;
            }
            if (tag === 'participant') {
                continue;
            }
        }
        if (tag !== 'participant') {
            // fix2458 (HB-795 addendum 163): a field child
            // (description, member_add_mode,
            // membership_approval_mode, ephemeral,
            // linked_parent, encryption_keys, a presence
            // tag) carrying a definitive refusal beside
            // its lawful setting states nothing — it skips
            // like an unrecorded child, so it neither
            // settles the field nor shadows a lawful
            // candidate behind it.
            if (nodeOrContentHasDefinitiveFields(entry)) {
                continue;
            }
            seenTags.add(tag);
            if (tag === 'description') {
                const candidateId = nonBlankId((0, iq_js_1.attrOf)(entry, 'id'));
                if (descriptionIdFallback === undefined && candidateId !== undefined) {
                    descriptionIdFallback = candidateId;
                }
                if (descriptionWinner === undefined) {
                    const body = usableDescriptionBodyOf(entry, fieldBudget);
                    if (body !== undefined) {
                        // HB-1078: the winning candidate's
                        // attribution rides with its body —
                        // a later candidate's author must
                        // never pair with this body.
                        const setAt = strictEpochSeconds((0, iq_js_1.attrOf)(entry, 't'));
                        descriptionWinner = {
                            description: body,
                            attribution: attributionOf(entry, 'participant', 'participant_pn', 'participant_username'),
                            ...(candidateId !== undefined ? { descriptionId: candidateId } : {}),
                            ...(setAt !== undefined ? { setAt } : {})
                        };
                    }
                }
            }
            else if (tag === 'member_add_mode') {
                memberAddSeen = true;
                if (memberAddWinner === undefined) {
                    const text = (0, iq_js_1.textOf)(entry);
                    if (text === 'admin_add') {
                        memberAddWinner = 'admin';
                    }
                    else if (text === 'all_member_add') {
                        memberAddWinner = 'all_member';
                    }
                }
            }
            else if (tag === 'membership_approval_mode') {
                // HB-914 addendum 15: the first recorded
                // group_join state decides (the notification
                // path's addendum 63 shape); an unrecorded
                // state marks the statement present-but-
                // unrecorded without shadowing a recorded
                // state behind it. The inner scan spends its
                // own examined budget.
                if (joinApprovalWinner === undefined) {
                    for (const { tag: joinTag, node: joinNode } of (0, iq_js_1.iterateChildren)(entry)) {
                        joinApprovalExamined += 1;
                        if (joinApprovalExamined > MAX_PARTICIPANT_EXAMINE) {
                            break;
                        }
                        if (joinTag !== 'group_join') {
                            continue;
                        }
                        // fix2458: a group_join carrying a
                        // definitive refusal beside its state
                        // states no state — it skips like an
                        // unrecorded inner node, leaving the
                        // outer child's presence reading and
                        // any lawful state behind it.
                        if (nodeOrContentHasDefinitiveFields(joinNode)) {
                            continue;
                        }
                        const stateAttr = rawStringAttr(joinNode, 'state');
                        if (!stateAttr.present) {
                            continue;
                        }
                        joinApprovalStateSeen = true;
                        if (stateAttr.value === 'on' || stateAttr.value === 'off') {
                            joinApprovalWinner = stateAttr.value === 'on';
                            break;
                        }
                    }
                }
            }
            else if (tag === 'ephemeral') {
                if (ephemeralWinner === undefined) {
                    // HB-897: a garbage expiration used to
                    // surface as a fabricated "ephemeral
                    // off" (0); HB-912 add. 3: a duration
                    // above the 90-day server maximum is
                    // not a stated setting either. Only a
                    // strict in-range expiration wins.
                    const parsed = strictNonNegativeInt((0, iq_js_1.attrOf)(entry, 'expiration'));
                    if (parsed !== undefined && parsed <= MAX_EPHEMERAL_DURATION_SECONDS) {
                        ephemeralWinner = parsed;
                    }
                }
            }
            else if (tag === 'not_ephemeral') {
                // HB-897 addendum 12: the metadata parser
                // ignored the recorded off form — the same
                // server fact read as unstated here and as
                // 0 from <ephemeral expiration="0"/> and
                // from the notification path, so a fresh
                // fetch erased the merged 0. not_ephemeral
                // states duration 0 and settles the field,
                // first stated setting wins.
                if (ephemeralWinner === undefined) {
                    ephemeralWinner = 0;
                }
            }
            else if (tag === 'linked_parent') {
                if (linkedParentWinner === undefined) {
                    // HB-914 addendum 2: a linked parent is
                    // a community (group-domain) address —
                    // a user jid or bare name there is not
                    // surfaced as one.
                    // HB-865 addendum 9: a group naming
                    // ITSELF as its parent community states
                    // a relation that cannot exist — the
                    // self candidate used to win and settle
                    // the field, hiding the real parent
                    // behind it. A self candidate states
                    // nothing; a later one may.
                    const raw = nonBlankId((0, iq_js_1.attrOf)(entry, 'jid'));
                    if (raw !== undefined) {
                        try {
                            const candidate = normalizeGroupId(raw, 'groups/invalid-response');
                            if (candidate !== id) {
                                linkedParentWinner = candidate;
                            }
                        }
                        catch {
                            // An unusable candidate; a later one may state the parent.
                        }
                    }
                }
            }
            else if (tag === 'encryption_keys') {
                // D-1722-A: the recorded `<encryption_keys>`
                // child replaces the removed `light_e2ee`
                // node. The group encryption key is the
                // required child — a candidate without a
                // usable one carries no recorded key
                // material and states nothing.
                if (encryptionWinner === undefined) {
                    encryptionWinner = usableEncryptionKeysOf(entry, fieldBudget);
                }
            }
        }
        else {
            const participantId = userAddressOf((0, iq_js_1.participantIdOf)(entry));
            if (participantId) {
                const idUser = participantId.split('@')[0];
                // HB-849 addendum 30: the id's class comes from
                // classifyAddress, not the '@lid' suffix — a
                // hosted-LID primary read as PN dropped its
                // legitimate PN pairing and accepted a foreign
                // LID pairing as its own.
                const idIsLid = (0, identity_js_1.classifyAddress)(participantId) === 'user-lid';
                // HB-849 addendum 16: an identity field in the
                // id's own domain naming a different userpart
                // names someone else — it is omitted (the
                // field only), so a host identity mapper
                // never locks onto the ghost pairing. A
                // cross-domain field is the legitimate
                // PN<->LID pairing and stands.
                // HB-849 addendum 20: the field gate takes
                // the raw attribute — nonBlankId refused
                // the spaced bare form the identity source
                // accepts, so the pairing field vanished
                // and the person rostered twice. pnAddressOf
                // binds both forms itself.
                const phoneCandidate = pnAddressOf((0, iq_js_1.attrOf)(entry, 'phone_number'));
                let phoneNumber = phoneCandidate !== undefined && !idIsLid && phoneCandidate.split('@')[0] !== idUser ? undefined : phoneCandidate;
                const lidCandidate = lidAddressOf(nonBlankId((0, iq_js_1.attrOf)(entry, 'lid')));
                let lid = lidCandidate !== undefined && idIsLid && lidCandidate.split('@')[0] !== idUser ? undefined : lidCandidate;
                const adminCandidate = nonBlankId((0, iq_js_1.attrOf)(entry, 'type'));
                const admin = adminCandidate !== undefined && RECORDED_PARTICIPANT_ADMIN.has(adminCandidate) ? adminCandidate : undefined;
                const botCandidate = (0, iq_js_1.attrOf)(entry, 'bot_product');
                const botProduct = botCandidate !== undefined && GROUP_BOT_PRODUCT_SET.has(botCandidate) ? botCandidate : undefined;
                const identities = [participantId, phoneNumber, lid].filter((identity) => identity !== undefined);
                // HB-795 addendum 71: this entry's pairing
                // claims, one per identity class. PN<->LID
                // pairing is bijective per account, so a
                // same-class claim differing from the matched
                // slot's claim is a contradiction between
                // entries — not evidence of one person.
                const entryPn = idIsLid ? phoneNumber?.split('@')[0] : idUser;
                const entryLid = idIsLid ? idUser : lid?.split('@')[0];
                // HB-795 addendum 77: the dedupe keys fold
                // the hosted class (class+userpart) — the
                // verbatim server keyed one person stated
                // plain and hosted as two roster slots, the
                // hosted copy's admin flag stranded in the
                // second. The first stated form stays the
                // slot's id; only the key folds, so a
                // hosted copy still reads as a cross-form
                // match and completes the first copy.
                let matched = false;
                let matchedKey;
                let existing;
                for (const identity of identities) {
                    const identityKey = (0, identity_js_1.userIdentityKeyOf)(identity);
                    if (seenIdentities.has(identityKey)) {
                        matched = true;
                        matchedKey = identityKey;
                        existing = seenIdentities.get(identityKey);
                        break;
                    }
                }
                let standAlone = false;
                if (matched) {
                    const claims = slotClaims.get(matchedKey);
                    const pnConflict = claims?.pn !== undefined && entryPn !== undefined && claims.pn !== entryPn;
                    const lidConflict = claims?.lid !== undefined && entryLid !== undefined && claims.lid !== entryLid;
                    if (pnConflict || lidConflict) {
                        if (matchedKey === (0, identity_js_1.userIdentityKeyOf)(participantId)) {
                            // The entry's primary identity is
                            // already the slot's: same person,
                            // contradictory pairing field. Omit
                            // the field of the conflicting
                            // class (the addendum 16
                            // discipline) and merge the rest.
                            if (pnConflict) {
                                phoneNumber = undefined;
                            }
                            if (lidConflict) {
                                lid = undefined;
                            }
                        }
                        else {
                            // The entry matched only through
                            // its pairing field while its
                            // primary identity names a
                            // different person claiming the
                            // slot's pairing identity. The
                            // entry stands alone; the
                            // contradictory pairing field is
                            // omitted and the matched slot is
                            // left untouched.
                            standAlone = true;
                            if (lid !== undefined && matchedKey === (0, identity_js_1.userIdentityKeyOf)(lid)) {
                                lid = undefined;
                            }
                            if (phoneNumber !== undefined && matchedKey === (0, identity_js_1.userIdentityKeyOf)(phoneNumber)) {
                                phoneNumber = undefined;
                            }
                        }
                    }
                }
                if (matched && !standAlone) {
                    // HB-795 addendum 44: the first form wins
                    // the id; fields the first entry lacks
                    // merge in from the later form. An exact
                    // same-id duplicate keeps the first
                    // copy's admin/bot verdict whole
                    // (addendum 9) — only a cross-form match
                    // completes those fields.
                    if (existing !== undefined) {
                        const crossForm = existing.id !== participantId;
                        if (crossForm && existing.admin === undefined && admin !== undefined) {
                            existing.admin = admin;
                        }
                        if (existing.phoneNumber === undefined && phoneNumber !== undefined) {
                            existing.phoneNumber = phoneNumber;
                        }
                        if (existing.lid === undefined && lid !== undefined) {
                            existing.lid = lid;
                        }
                        if (crossForm && existing.botProduct === undefined && botProduct !== undefined) {
                            existing.botProduct = botProduct;
                        }
                    }
                    const keptIdentities = [participantId, phoneNumber, lid].filter((identity) => identity !== undefined);
                    const claims = slotClaims.get(matchedKey) ?? {};
                    if (claims.pn === undefined && phoneNumber !== undefined) {
                        claims.pn = phoneNumber.split('@')[0];
                    }
                    if (claims.lid === undefined && lid !== undefined) {
                        claims.lid = lid.split('@')[0];
                    }
                    if (claims.pn === undefined && !idIsLid) {
                        claims.pn = idUser;
                    }
                    if (claims.lid === undefined && idIsLid) {
                        claims.lid = idUser;
                    }
                    for (const identity of keptIdentities) {
                        const identityKey = (0, identity_js_1.userIdentityKeyOf)(identity);
                        seenIdentities.set(identityKey, existing);
                        slotClaims.set(identityKey, claims);
                    }
                }
                else {
                    seenParticipantCount += 1;
                    let stored;
                    if (participants.length < participantCap) {
                        stored = { id: participantId };
                        if (admin !== undefined) {
                            stored.admin = admin;
                        }
                        if (phoneNumber !== undefined) {
                            stored.phoneNumber = phoneNumber;
                        }
                        if (lid !== undefined) {
                            stored.lid = lid;
                        }
                        if (botProduct !== undefined) {
                            stored.botProduct = botProduct;
                        }
                        participants.push(stored);
                    }
                    const keptIdentities = [participantId, phoneNumber, lid].filter((identity) => identity !== undefined);
                    const claims = {
                        ...(!idIsLid ? { pn: idUser } : phoneNumber !== undefined ? { pn: phoneNumber.split('@')[0] } : {}),
                        ...(idIsLid ? { lid: idUser } : lid !== undefined ? { lid: lid.split('@')[0] } : {})
                    };
                    for (const identity of keptIdentities) {
                        const identityKey = (0, identity_js_1.userIdentityKeyOf)(identity);
                        seenIdentities.set(identityKey, stored);
                        slotClaims.set(identityKey, claims);
                    }
                }
            }
        }
        // HB-897 addendum 6: the walk no longer stops at the
        // storage cap — unique participants past it still
        // feed the size fallback, so the scan runs until the
        // examined budget is spent (the budget break at the
        // head of the loop, HB-982 addendum 108).
    }
    // HB-897 addendum 16 (fix1558): a field scan that
    // reached the end of the children read every field
    // the node states — truncation then judges the
    // roster alone, exactly the addendum 14 proof.
    if (budgetSpent && fieldScanExamined <= MAX_GROUP_FIELD_SCAN_EXAMINE) {
        rosterTruncated = !rosterProvablyComplete();
    }
    // HB-897 add. 1: sanitizeInt CLAMPS a finite-but-invalid size
    // ("-5" -> 0, a huge value -> MAX_SAFE_INTEGER) instead of
    // falling back, fabricating a group size the server never
    // stated while participants are present. Parse strictly — a
    // non-negative safe integer is the server's size; anything
    // else (and absence) falls back to the participant count,
    // the same fallback the garbage-string case always had.
    // HB-897 add. 3: the Number() parse above still accepted
    // non-decimal-integer forms (' ' -> 0, '0x10' -> 16, '1.5'
    // -> 1 by truncation); the strict helper rejects those, so
    // they fall back to the participant count like any other
    // unstated size.
    // HB-897 addendum 4: the roster is a subset of the
    // membership, so a stated size below the listed roster
    // states an impossible fact — the size floors at the
    // roster count. Addendum 6: the floor (and the fallback)
    // count unique participants SEEN under the examined
    // budget, not the cap-truncated stored roster.
    // Addendum 5: a size beyond the membership ceiling is
    // unstated, like a garbage one.
    const size = Math.max(statedSize ?? 0, seenParticipantCount);
    // HB-1078 addendum 1: the stated subject is pinned
    // once — the attribution below pairs with it, so a
    // blank/bidi/absent subject must not publish its
    // author or stamp as a ghost attribution.
    const statedSubject = nonBlankText((0, iq_js_1.attrOf)(group, 'subject'));
    const metadata = {
        id,
        subject: statedSubject ?? '',
        size,
        participants,
        announce: seenTags.has('announcement'),
        restrict: seenTags.has('locked'),
        // HB-914 addendum 15: a recorded group_join state
        // decides; bare presence without a state keeps the
        // presence reading; a present-but-unrecorded state
        // fabricates no ON.
        joinApprovalMode: joinApprovalWinner ?? (seenTags.has('membership_approval_mode') && !joinApprovalStateSeen),
        // HB-914 addendum 16: one isCommunity semantics in
        // both parsers — a <parent> or <default_sub_community>
        // child marks the community node itself; a
        // <linked_parent> child marks a sub-group pointing at
        // its parent and never makes this node a community.
        isCommunity: seenTags.has('parent') || seenTags.has('default_sub_community')
    };
    // HB-914: the same binary coercion as the notification path —
    // any text other than 'all_member_add' used to parse as
    // 'admin', fabricating the setting. Only the two recorded
    // texts state a mode; an absent child keeps the restrictive
    // 'admin' default, and a present-but-unrecorded text leaves
    // the field unstated instead of inventing one.
    if (memberAddWinner !== undefined) {
        metadata.memberAddMode = memberAddWinner;
    }
    else if (!memberAddSeen) {
        metadata.memberAddMode = 'admin';
    }
    const owner = userAddressOf(nonBlankId((0, iq_js_1.attrOf)(group, 'creator')));
    if (owner !== undefined) {
        metadata.owner = owner;
    }
    const creation = (0, iq_js_1.attrOf)(group, 'creation');
    if (creation !== undefined) {
        // HB-897: a garbage creation stamp used to collapse to the
        // fabricated epoch 0; omit the field instead, like absence.
        // HB-897 addendum 5: a stamp beyond the shared epoch
        // ceiling is omitted the same way.
        const parsed = strictEpochSeconds(creation);
        if (parsed !== undefined) {
            metadata.creation = parsed;
        }
    }
    if (ephemeralWinner !== undefined) {
        metadata.ephemeralDuration = ephemeralWinner;
    }
    if (descriptionWinner !== undefined) {
        metadata.description = descriptionWinner.description;
        if (descriptionWinner.descriptionId !== undefined) {
            metadata.descriptionId = descriptionWinner.descriptionId;
        }
        // HB-1078: the description attribution pairs with
        // the winning body, like its id.
        if (descriptionWinner.attribution.author !== undefined) {
            metadata.descriptionAuthor = descriptionWinner.attribution.author;
        }
        if (descriptionWinner.attribution.authorPn !== undefined) {
            metadata.descriptionAuthorPn = descriptionWinner.attribution.authorPn;
        }
        if (descriptionWinner.attribution.authorUsername !== undefined) {
            metadata.descriptionAuthorUsername = descriptionWinner.attribution.authorUsername;
        }
        if (descriptionWinner.setAt !== undefined) {
            metadata.descriptionSetAt = descriptionWinner.setAt;
        }
    }
    else if (descriptionIdFallback !== undefined) {
        metadata.descriptionId = descriptionIdFallback;
    }
    // HB-1078: subject attribution (`s_o` family + `s_t`)
    // and the owner's alternate forms (`creator_pn` /
    // `creator_username`) ride the group node itself. A
    // PN form naming a different PN owner than `creator`
    // names someone else and is omitted (the attributionOf
    // guard, applied to the owner pair).
    // HB-1078 addendum 1: the subject attribution pairs
    // with a stated subject — an unstated subject (blank,
    // bidi-only, absent) publishes no author and no stamp.
    if (statedSubject !== undefined) {
        const subjectAttribution = attributionOf(group, 's_o', 's_o_pn', 's_o_username');
        if (subjectAttribution.author !== undefined) {
            metadata.subjectAuthor = subjectAttribution.author;
        }
        if (subjectAttribution.authorPn !== undefined) {
            metadata.subjectAuthorPn = subjectAttribution.authorPn;
        }
        if (subjectAttribution.authorUsername !== undefined) {
            metadata.subjectAuthorUsername = subjectAttribution.authorUsername;
        }
        const subjectSetAt = strictEpochSeconds((0, iq_js_1.attrOf)(group, 's_t'));
        if (subjectSetAt !== undefined) {
            metadata.subjectSetAt = subjectSetAt;
        }
    }
    const ownerPnCandidate = pnAddressOf((0, iq_js_1.attrOf)(group, 'creator_pn'));
    if (ownerPnCandidate !== undefined &&
        // HB-849 addendum 30: the owner's class comes from
        // classifyAddress — a hosted-LID owner read as PN
        // lost its legitimate PN pairing here.
        !(owner !== undefined && (0, identity_js_1.classifyAddress)(owner) === 'user-pn' && ownerPnCandidate.split('@')[0] !== owner.split('@')[0])) {
        metadata.ownerPn = ownerPnCandidate;
    }
    const ownerUsername = usernameFieldOf((0, iq_js_1.attrOf)(group, 'creator_username'));
    if (ownerUsername !== undefined) {
        metadata.ownerUsername = ownerUsername;
    }
    if (linkedParentWinner !== undefined) {
        metadata.linkedParent = linkedParentWinner;
    }
    if (encryptionWinner !== undefined) {
        metadata.encryptionKeys = encryptionWinner;
    }
    // HB-897 addendum 8: unique participants seen past the
    // storage cap truncate the stored roster the same way
    // an exhausted examined budget does (the addendum 6
    // cap case, stated directly instead of inferred from
    // the size arithmetic).
    if (seenParticipantCount > participants.length) {
        rosterTruncated = true;
    }
    // fix1754: surface the truncation on the record itself
    // (only when truncated), so every return path — single
    // read, bulk, emit — carries the partial-roster signal
    // the cache withholding already acted on.
    if (rosterTruncated) {
        metadata.rosterTruncated = true;
    }
    return { metadata, rosterTruncated };
};
exports.parseGroupNodeWithTruncation = parseGroupNodeWithTruncation;
/** Parse one <group> node into metadata; throws a structured error when malformed. */
const parseGroupNode = (group, participantBudget = MAX_PARTICIPANTS, pinnedId, examinedBudget) => (0, exports.parseGroupNodeWithTruncation)(group, participantBudget, pinnedId, examinedBudget).metadata;
exports.parseGroupNode = parseGroupNode;
/**
 * HB-609 addendum 58: the first <group> child used to
 * decide the verdict — a broken or foreign first child
 * shadowed the valid group behind it, and the HB-1007
 * binding then refused an answer that was present. The
 * first child that parses (and, when a request names one,
 * names the requested group) wins; a parseable answer
 * naming another group keeps the binding refusal.
 */
const parseMetadataResponseWithTruncation = (result, requested) => {
    // fix2183 (HB-795 addendum 149): the result node (or
    // its content array) carrying a definitive refusal
    // beside a lawful group child judged nothing — the
    // child minted metadata the sender had refused.
    if (nodeOrContentHasDefinitiveFields(result)) {
        throw new errors_js_1.KernelError('groups/invalid-response', 'group metadata response carried a definitive refusal beside its group node', {});
    }
    let firstParsed;
    let firstTruncated = false;
    let firstError;
    // HB-982 addendum 98: the scan counts every child examined —
    // junk children ahead of the group answer used to be walked
    // (and each group candidate fully parsed) without bound.
    let childrenExamined = 0;
    // HB-982 addendum 111: one examined budget spans the
    // scan and every candidate parse — junk inside a
    // foreign candidate used to be free for the next.
    const examinedBudget = { remaining: MAX_PARTICIPANT_EXAMINE };
    for (const { tag, node } of (0, iq_js_1.iterateChildren)(result)) {
        childrenExamined += 1;
        if (childrenExamined > MAX_RESPONSE_CHILD_EXAMINE) {
            break;
        }
        examinedBudget.remaining -= 1;
        if (examinedBudget.remaining < 0) {
            break;
        }
        if (tag !== 'group') {
            continue;
        }
        let metadata;
        let rosterTruncated;
        try {
            const parsed = (0, exports.parseGroupNodeWithTruncation)(node, MAX_PARTICIPANTS, undefined, examinedBudget);
            metadata = parsed.metadata;
            rosterTruncated = parsed.rosterTruncated;
        }
        catch (error) {
            firstError ??= error;
            continue;
        }
        if (firstParsed === undefined) {
            firstParsed = metadata;
            firstTruncated = rosterTruncated;
        }
        if (requested === undefined || metadata.id === requested) {
            return { metadata, rosterTruncated };
        }
    }
    if (firstParsed !== undefined && requested !== undefined) {
        throw new errors_js_1.KernelError('groups/invalid-response', 'group metadata response named a different group than requested', {
            requested,
            received: firstParsed.id
        });
    }
    if (firstError !== undefined) {
        throw firstError;
    }
    return (0, exports.parseGroupNodeWithTruncation)(undefined);
};
const parseMetadataResponse = (result, requested) => parseMetadataResponseWithTruncation(result, requested).metadata;
/**
 * HB-609 addendum 58: the first <invite> child without a
 * code used to refuse the call while a coded invite sat
 * behind it. The first invite carrying a code wins.
 */
/** HB-939 addendum 1: the recorded invite-code charset — a code carrying '/', '?', '#' or '%' is not a code, and returning it verbatim let a host compose a path-injected invite URL from it. */
const INVITE_CODE_PATTERN = /^[A-Za-z0-9_-]+$/;
/** HB-1081: the recorded invite-message key sets acceptInviteV4 accepts (the community shape). */
const GROUP_INVITE_KEY_KEYS = new Set(['chat', 'id', 'fromMe', 'participant']);
const GROUP_INVITE_MESSAGE_KEYS = new Set(['groupJid', 'inviteCode', 'inviteExpiration']);
const inviteCodeOf = (result) => {
    // HB-982 addendum 98: same examined budget as the metadata
    // scan — every child examined spends it.
    let childrenExamined = 0;
    for (const { tag, node } of (0, iq_js_1.iterateChildren)(result)) {
        childrenExamined += 1;
        if (childrenExamined > MAX_RESPONSE_CHILD_EXAMINE) {
            break;
        }
        if (tag !== 'invite') {
            continue;
        }
        // fix2393 (HB-939 addendum 2): an invite child
        // carrying a definitive refusal field stated its
        // code was never issued — it is skipped like an
        // unrecorded child, and a lawful coded invite
        // behind it may still answer.
        if (hasDefinitiveFields(node)) {
            continue;
        }
        const code = nonBlankId((0, iq_js_1.attrOf)(node, 'code'));
        // HB-939 addendum 1: a present code outside the
        // recorded charset states no usable code — the
        // scan continues to a coded invite behind it, and
        // a response carrying only malformed codes takes
        // the caller's invalid-response refusal.
        if (code !== undefined && INVITE_CODE_PATTERN.test(code)) {
            return code;
        }
    }
    return undefined;
};
/**
 * HB-729 addendum 21: an unrecognised option key (a
 * typo'd 'metadataCacheSise' / 'fres') was dropped while
 * the recognised keys applied and the call resolved as a
 * full success — the host believed the typo'd option had
 * taken effect. Refuse keys outside the recorded set up
 * front (the settingUpdate addendum 12 judgement).
 */
const rejectUnknownOptionKeys = (record, known, what) => {
    let keys;
    try {
        keys = Object.keys(record);
    }
    catch {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} could not be read`, {});
    }
    for (const key of keys) {
        if (!known.has(key)) {
            throw new errors_js_1.KernelError('service/invalid-request', `${what} received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`, { key: (0, safe_render_js_1.sliceWellFormed)(key, 512) });
        }
    }
};
const GROUPS_SERVICE_OPTION_KEYS = new Set(['metadataCacheSize', 'metadataCacheBytes']);
const GET_GROUP_METADATA_OPTION_KEYS = new Set(['fresh']);
const DEFAULT_METADATA_CACHE_SIZE = 256;
/** HB-975 addendum 19: ceiling for a host-configured metadata cache — past it the cache is a memory sink, not a bound. */
const MAX_METADATA_CACHE_SIZE = 100_000;
/** HB-795 addendum 83: default aggregate byte budget of the metadata cache; the ceiling mirrors the send queue's retained-byte bound class. */
const DEFAULT_METADATA_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_METADATA_CACHE_BYTES = 256 * 1024 * 1024;
// HB-795 addendum 59: distinct ids with a metadata fetch
// in flight were unbounded — the cache cap bounds stored
// entries, never the fetches running at once. This written
// cap bounds the distinct in-flight ids; same-id calls
// still coalesce and a fresh fetch replacing its own id's
// flight stays admitted.
const MAX_METADATA_IN_FLIGHT = 64;
/**
 * HB-795 addendum 83: retained-byte estimate of one cached
 * metadata record — strings charge their length, byte
 * fields their true length, every other node a fixed
 * overhead (the send queue's charging, fix1298). Cached
 * records are parser-built plain data, so the walk
 * terminates; shared references charge once.
 */
const metadataBytesOf = (metadata) => {
    let total = 0;
    const seen = new Set();
    const walk = (value) => {
        if (typeof value === 'string') {
            total += value.length + 16;
            return;
        }
        if (value === null || typeof value !== 'object') {
            total += 16;
            return;
        }
        if (seen.has(value)) {
            return;
        }
        seen.add(value);
        total += 16;
        let isBytes = false;
        try {
            isBytes = value instanceof Uint8Array;
        }
        catch {
            isBytes = false;
        }
        if (isBytes) {
            total += (0, safe_render_js_1.intrinsicByteLength)(value);
            return;
        }
        try {
            if (Array.isArray(value)) {
                for (const entry of value) {
                    walk(entry);
                }
            }
            else {
                for (const entry of Object.values(value)) {
                    walk(entry);
                }
            }
        }
        catch {
            // A record that cannot be walked charges what was measured before the throw.
        }
    };
    walk(metadata);
    return total;
};
class GroupsService {
    port;
    bus;
    name = 'groups';
    iq;
    metadataCache = new Map();
    /** HB-795 addendum 83: per-entry retained-byte charge and the running aggregate the byte budget judges. */
    metadataEntryBytes = new Map();
    metadataCacheBytesTotal = 0;
    metadataCacheBytes;
    metadataInFlight = new Map();
    // HB-795 addendum 128 (fix1787): flights actually
    // running, not distinct ids in the map — repeated
    // fresh fetches for one id each departed as a new
    // query while the map stayed size 1, bypassing the
    // in-flight cap entirely.
    metadataFlightsRunning = 0;
    /** HB-795: identity of the newest fetch per key; only that fetch may write the cache. */
    metadataFetchTicket = new Map();
    /**
     * HB-795 add. 2 / HB-912: per-key write sequence of the metadata
     * cache. Every cache write, merge, or invalidation moves the
     * sequence for its key, so a bulk result sent before the newer
     * write can tell it is stale and must not overwrite the fresher
     * entry (see fetchAllParticipating). The map is bounded by the
     * cache itself — evicting an entry drops its sequence too.
     * HB-795 addendum 45: sequence values come from one global
     * counter, never a per-key +1 — a per-key sequence reset to 1
     * after eviction and aliased a bulk snapshot taken at 1, so
     * the guard waved a pre-fetch record over the refetched
     * entry. Pruning returns a key to "no sequence", which
     * would alias a snapshot that also read none, so the bulk
     * guard compares epoch + sequence + the per-key prune
     * marks (addendum 47).
     */
    metadataCacheSeq = new Map();
    metadataSeqCounter = 0;
    metadataCacheEpoch = 0;
    /**
     * HB-795 addendum 47: per-key prune marks. Eviction
     * used to delete the evicted key's sequence, so the
     * bulk guard read "sequence gone" as "a newer write
     * landed" and dropped a fresh bulk record whose only
     * sin was being evicted by a sibling record in the
     * same pass; and a tombstone prune moved the global
     * epoch, staling every uncached record in flight.
     * Eviction now keeps the sequence as a tombstone
     * (bounded by the same prune budget), and a prune
     * records its key here instead of moving the epoch —
     * the guard stales only the pruned key. The epoch
     * remains the dispose/overflow fallback.
     */
    metadataPrunedSeq = new Map();
    metadataPruneCounter = 0;
    /** HB-631 add. 1: set by dispose(), cleared by start() — cache writes are refused while disposed, so an in-flight create resolving after dispose() cannot resurrect a cache entry the dispose cleared. */
    disposedFlag = false;
    /** HB-912: unsubscribe handle for the groups.update merge listener. */
    unsubscribeGroupsUpdate;
    /** HB-912 add. 1: unsubscribe handle for the group-participants.update invalidation listener. */
    unsubscribeGroupParticipantsUpdate;
    /**
     * HB-899 addenda 13/15: the cache-listener generation. A bus
     * whose on() registered the handler and then answered a
     * dead handle (revoked callable, non-function) leaves the
     * registration behind with no working release path; the
     * generation moves on rollback/dispose so the orphaned
     * handler stays inert instead of merging updates for a
     * service that never started (or already stopped).
     */
    cacheSubscriptionGeneration = 0;
    groupsUpdateHandler;
    groupParticipantsHandler;
    /** HB-1035 addendum 35: unsubscribe handle for the core participating-sync subscription. */
    unsubscribeParticipatingSync;
    /** HB-1035 addendum 35: generation of the participating-sync subscription — a handler stranded by a dead unsubscribe handle stays inert past it. */
    participatingSyncGeneration = 0;
    /** Cache handlers / participating handle whose async release ack has not settled yet (fix1928/fix1929). */
    pendingCacheReleases = new Set();
    pendingParticipatingRelease;
    /**
     * HB-631 addendum 4: the disposed latch reaches the method
     * surface — dispose() used to set the flag that only the
     * cache writer read, so every query and emit of a disposed
     * service still departed. A disposed service refuses with
     * the structured disposed verdict the app-state patcher
     * already speaks; start() clears the latch.
     */
    assertLive() {
        if (this.disposedFlag) {
            throw new errors_js_1.KernelError('service/disposed', 'the groups service was disposed', {});
        }
    }
    /**
     * HB-631 addendum 9: a mutator pins the cache epoch at
     * its head; its post-await emit and invalidation land
     * only while that epoch still stands. dispose() moves
     * the epoch, so a mutator whose query was in flight
     * across a dispose -> start cycle keeps its result for
     * its caller but publishes nothing into the new
     * lifecycle and drops no fresh entry there (the
     * cache-write pin of addendum 4, extended to the emit
     * and invalidation side).
     */
    epochCurrent(epochAtSend) {
        return this.metadataCacheEpoch === epochAtSend;
    }
    metadataCacheSize;
    /**
     * HB-1004 addendum 204: the bus emit slot, snapshotted
     * and bound at construction. Every emit site read
     * `this.bus?.emit` live, so an emit getter turning
     * hostile after construction threw raw AFTER the write
     * had landed — a created group was already cached when
     * its upsert emit threw, inviting a retry that creates
     * a second group.
     */
    busEmit;
    constructor(port, bus, options) {
        this.port = port;
        this.bus = bus;
        // HB-776: a null port used to be stored verbatim and surface
        // as a raw TypeError on the first method call; refuse it at
        // construction with a structured error instead.
        // HB-975 addendum 25: an array is not a port, a bus, or an
        // options record — property-carrying arrays used to pass
        // every typeof guard and construct a service whose first
        // emit died raw after the write had landed.
        // HB-1004 addendum 216: the record probe is guarded — a
        // revoked proxy takes this same refusal.
        if (!isRecordValue(port)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService requires a session port', {});
        }
        // HB-975 addendum 54: the required port slot was
        // never checked — a port {} constructed cleanly
        // and the first query died raw. HB-1004 addendum
        // 158: the slot reads are pinned under a guard,
        // so a throwing getter takes the same refusal.
        let querySlot;
        try {
            querySlot = port.query;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService port.query could not be read', {});
        }
        if (typeof querySlot !== 'function') {
            throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService port.query must be a function', {});
        }
        // fix2277 (HB-975 addendum 98): a port or query slot
        // carrying a definitive refusal field beside its
        // lawful material was never issued — it takes the
        // same refusal as an error-only port, before any
        // binding or subscription.
        if (hasDefinitiveFields(port) || hasDefinitiveFields(querySlot)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService port carried a definitive refusal field', {});
        }
        if (bus !== undefined) {
            if (!isRecordValue(bus)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService bus must be an event bus with on() and emit() methods', {});
            }
            let onSlot;
            let emitSlot;
            try {
                onSlot = bus.on;
                emitSlot = bus.emit;
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService bus slots could not be read', {});
            }
            // HB-1004 addendum 207: typeof answers
            // 'function' for a revoked callable, whose
            // bind then threw a raw TypeError out of the
            // constructor. The slot verdict probes
            // liveness, and the bind itself is guarded
            // into the same structured refusal.
            if (typeof onSlot !== 'function' || !isLiveCallable(onSlot) || typeof emitSlot !== 'function' || !isLiveCallable(emitSlot)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService bus must be an event bus with on() and emit() methods', {});
            }
            // fix2277: the bus and its on/emit slots take the
            // same definitive judgement as the port above,
            // before the emit slot is bound.
            if (hasDefinitiveFields(bus) || hasDefinitiveFields(onSlot) || hasDefinitiveFields(emitSlot)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService bus carried a definitive refusal field', {});
            }
            try {
                this.busEmit = emitSlot.bind(bus);
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService bus.emit could not be bound', {});
            }
        }
        // The record verdict spelled out (not isRecordValue):
        // the Record guard widened the metadataCacheSize read
        // below to unknown. A revoked options proxy passes
        // this probe and takes the guarded read's refusal.
        if (options !== undefined && (typeof options !== 'object' || options === null || isArrayValue(options))) {
            throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService options must be an object when supplied', {});
        }
        if (options !== undefined) {
            rejectUnknownOptionKeys(options, GROUPS_SERVICE_OPTION_KEYS, 'GroupsService options');
        }
        // HB-1004 addendum 123: a throwing options getter is the
        // structured invalid-request verdict, never a raw escape.
        let size;
        let byteBudget;
        try {
            size = options?.metadataCacheSize;
            byteBudget = options?.metadataCacheBytes;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService options could not be read', {});
        }
        // HB-975 addendum 19: a present-but-invalid cache size
        // silently became the default (and a huge one had no
        // ceiling at all). Only an absent size defaults.
        if (size !== undefined && (!Number.isSafeInteger(size) || size < 0 || size > MAX_METADATA_CACHE_SIZE)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService metadataCacheSize must be a safe integer within the cache cap', {
                // HB-1004 addendum 203: String(size) threw
                // raw for a null-prototype or hostile-toString
                // size, replacing this structured refusal.
                // Render through the safe stringifier.
                metadataCacheSize: (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(size), 512)
            });
        }
        // HB-795 addendum 83: the byte budget takes the size
        // discipline — only an absent budget defaults, and a
        // present one must sit inside the written ceiling.
        if (byteBudget !== undefined && (!Number.isSafeInteger(byteBudget) || byteBudget < 0 || byteBudget > MAX_METADATA_CACHE_BYTES)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService metadataCacheBytes must be a safe integer within the byte-budget cap', {
                metadataCacheBytes: (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(byteBudget), 512)
            });
        }
        this.metadataCacheSize = size === undefined ? DEFAULT_METADATA_CACHE_SIZE : size;
        this.metadataCacheBytes = byteBudget === undefined ? DEFAULT_METADATA_CACHE_BYTES : byteBudget;
        this.iq = new iq_js_1.IqClient(port);
        this.subscribeCacheListeners();
        // HB-899 addendum 20: the participating-sync
        // subscribe ran after the cache listeners landed —
        // its refusal failed construction but left the
        // cache handlers live on a service nobody owns
        // (the disposed latch starts clear, so the orphans
        // kept reading bus payloads). Roll the pair back
        // before the refusal propagates.
        try {
            this.subscribeParticipatingSync();
        }
        catch (error) {
            this.cacheSubscriptionGeneration += 1;
            const groupsUpdateHandler = this.groupsUpdateHandler;
            this.releaseCachePair('groups.update', groupsUpdateHandler, this.unsubscribeGroupsUpdate, () => {
                if (this.groupsUpdateHandler === groupsUpdateHandler) {
                    this.groupsUpdateHandler = undefined;
                    this.unsubscribeGroupsUpdate = undefined;
                }
            });
            const groupParticipantsHandler = this.groupParticipantsHandler;
            this.releaseCachePair('group-participants.update', groupParticipantsHandler, this.unsubscribeGroupParticipantsUpdate, () => {
                if (this.groupParticipantsHandler === groupParticipantsHandler) {
                    this.groupParticipantsHandler = undefined;
                    this.unsubscribeGroupParticipantsUpdate = undefined;
                }
            });
            throw error;
        }
    }
    /**
     * HB-1035 addendum 35: ingest participating results
     * the core fetched while answering dirty marks, so
     * the groups clean vouches for a sync this cache
     * actually received (cache write + absent eviction +
     * groups.update, the fetchAllParticipating tail).
     * Installed by this idempotent helper from the
     * constructor AND start(), released by dispose() —
     * the HB-918 cache-listener discipline. A port
     * without the optional subscription simply never
     * delivers a core result, as before.
     */
    /** Release the participating handle, clearing it only on a released verdict (fix1928). */
    releaseParticipatingSync() {
        const unsubscribe = this.unsubscribeParticipatingSync;
        if (unsubscribe === undefined) {
            return true;
        }
        if (this.pendingParticipatingRelease === unsubscribe) {
            return false;
        }
        const verdict = settleUnsubscribe(unsubscribe, (released) => {
            if (this.pendingParticipatingRelease === unsubscribe) {
                this.pendingParticipatingRelease = undefined;
            }
            if (released && this.unsubscribeParticipatingSync === unsubscribe) {
                this.unsubscribeParticipatingSync = undefined;
            }
        });
        if (verdict === 'pending') {
            this.pendingParticipatingRelease = unsubscribe;
            return false;
        }
        if (verdict === 'released' && this.unsubscribeParticipatingSync === unsubscribe) {
            this.unsubscribeParticipatingSync = undefined;
        }
        return verdict === 'released';
    }
    subscribeParticipatingSync() {
        if (this.unsubscribeParticipatingSync !== undefined) {
            if (!this.disposedFlag) {
                return;
            }
            // fix1928: a handle retained by a refused dispose
            // ack is released before subscribing fresh; a
            // still-refused (or unsettled) ack refuses the
            // start rather than stacking a second handler.
            this.participatingSyncGeneration += 1;
            if (!this.releaseParticipatingSync()) {
                throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService previous participating subscription could not be released', {});
            }
        }
        let slot;
        try {
            slot = this.port.onParticipatingSync;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService port.onParticipatingSync could not be read', {});
        }
        if (slot === undefined) {
            return;
        }
        if (typeof slot !== 'function' || !isLiveCallable(slot)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService port.onParticipatingSync must be a function when supplied', {});
        }
        const generation = this.participatingSyncGeneration + 1;
        this.participatingSyncGeneration = generation;
        const handler = (sync) => {
            if (generation !== this.participatingSyncGeneration || this.disposedFlag) {
                return;
            }
            try {
                if (!sync || typeof sync !== 'object' || sync.kind !== 'groups' || !sync.result || typeof sync.result !== 'object') {
                    return;
                }
                // fix2147 (HB-520 addendum 4): an error
                // stanza (or a sync/result record carrying
                // a definitive refusal) beside an empty
                // container read as a complete empty
                // participating answer — the whole cache
                // evicted and a remove emitted per cached
                // group. The fetch path's judgement
                // (requireIqResult) now gates ingest too;
                // a refused result ingests nothing.
                (0, iq_js_1.requireIqResult)(sync.result, 'w:g2:participating-sync');
                if (hasDefinitiveFields(sync) || nodeOrContentHasDefinitiveFields(sync.result)) {
                    return;
                }
                this.applyParticipatingResult(sync.result, {
                    ticketsAtSend: new Map(this.metadataFetchTicket),
                    seqAtSend: new Map(this.metadataCacheSeq),
                    prunedAtSend: new Map(this.metadataPrunedSeq),
                    epochAtSend: this.metadataCacheEpoch
                });
            }
            catch {
                // A malformed core result ingests nothing;
                // the core's clean already vouched for the
                // fetch, and the next mark refetches.
            }
        };
        let unsubscribe;
        try {
            unsubscribe = slot.call(this.port, handler);
        }
        catch (error) {
            this.participatingSyncGeneration += 1;
            if (isKernelError(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService port.onParticipatingSync threw when subscribing', {});
        }
        if (typeof unsubscribe !== 'function' || !isLiveCallable(unsubscribe)) {
            this.participatingSyncGeneration += 1;
            throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService port.onParticipatingSync must return an unsubscribe function', {});
        }
        this.unsubscribeParticipatingSync = unsubscribe;
    }
    /**
     * HB-1004 addendum 204: forward one event through the
     * bound snapshot, isolated — a host emit that throws
     * synchronously (or returns a rejecting thenable)
     * loses this event only; it must never fail a call
     * whose write already landed, nor replace the
     * original error on a failure path (the settingUpdate
     * finally emit included).
     */
    emitEvent(event, payload) {
        // HB-631 addendum 4: a call still in flight when
        // dispose() lands must not publish from the disposed
        // service — the latch silences the emit side too.
        if (this.disposedFlag || this.busEmit === undefined) {
            return;
        }
        try {
            (0, thenable_js_1.settleThenable)(this.busEmit(event, payload));
        }
        catch {
            // A throwing host bus loses this event only.
        }
    }
    /**
     * HB-912 / HB-912 add. 1: the cache-coherence subscriptions —
     * inbound group notifications change the group's state on the
     * server while the cached metadata keeps serving the
     * pre-notification values, so groups.update payloads merge into
     * the cached entry (see mergeGroupUpdate) and a
     * group-participants.update drops the entry (the roster is only
     * ever read from a full fetch; a partial participant list must
     * never overwrite the full roster).
     *
     * HB-918: the subscriptions are installed by this idempotent
     * helper, called from the constructor AND from start(). They
     * used to live only in the constructor while dispose() removed
     * them and start() was a no-op, so one disposeAll -> startAll
     * cycle killed the HB-912 coherence permanently and silently.
     * Now dispose() clears the handles and the next start()
     * re-installs them; a start() on a live service is a no-op.
     */
    /**
     * HB-1004 addendum 158: subscribe through a pinned,
     * guarded read of the bus slot — a throwing on getter
     * or on() call used to escape construction/start raw.
     */
    subscribeBus(event, handler) {
        const bus = this.bus;
        let onSlot;
        try {
            onSlot = bus.on;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService bus.on could not be read', {});
        }
        if (typeof onSlot !== 'function') {
            throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService bus must be an event bus with on() and emit() methods', {});
        }
        try {
            return onSlot.call(bus, event, handler);
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService bus on() threw when subscribing', {});
        }
    }
    /**
     * HB-899 addenda 13/15: release one cache subscription by
     * every path the bus offers — the unsubscribe handle when
     * it is live, and the bus's own off() for the registration
     * a dead handle stranded. A bus without off() leaves the
     * registration to the generation guard, which keeps the
     * orphaned handler inert.
     */
    releaseCacheSubscription(event, handler, unsubscribe, onAsyncReleased) {
        // fix1929: both release paths are judged — the pair is
        // released only when neither the unsubscribe handle
        // nor bus.off() answers false/null. A refusal (or an
        // ack still in flight) answers false so the caller
        // retains the pair instead of stacking a fresh one
        // over the leaked handlers at restart.
        const pendingKey = (handler ?? unsubscribe);
        if (pendingKey !== undefined && this.pendingCacheReleases.has(pendingKey)) {
            return false;
        }
        let pending = 0;
        let refused = false;
        const settleOne = (released) => {
            pending -= 1;
            if (!released) {
                refused = true;
            }
            if (pending === 0) {
                if (pendingKey !== undefined) {
                    this.pendingCacheReleases.delete(pendingKey);
                }
                if (!refused) {
                    onAsyncReleased?.();
                }
            }
        };
        const judge = (verdict) => {
            if (verdict === 'pending') {
                pending += 1;
            }
            else if (verdict === 'refused') {
                refused = true;
            }
        };
        judge(settleUnsubscribe(unsubscribe, settleOne));
        if (handler !== undefined && this.bus !== undefined) {
            let offSlot;
            try {
                offSlot = this.bus.off;
            }
            catch {
                offSlot = undefined;
            }
            if (typeof offSlot === 'function' && isLiveCallable(offSlot)) {
                let returned;
                let threw = false;
                try {
                    returned = offSlot.call(this.bus, event, handler);
                }
                catch {
                    // The generation guard still silences the
                    // handler; a throw keeps the legacy verdict.
                    threw = true;
                }
                if (!threw) {
                    const verdict = (0, thenable_js_1.judgeAck)(returned, (asyncVerdict) => {
                        settleOne(asyncVerdict !== 'refused');
                    });
                    judge(verdict === 'pending' ? 'pending' : verdict === 'refused' ? 'refused' : 'released');
                }
            }
        }
        if (pending > 0 && pendingKey !== undefined) {
            this.pendingCacheReleases.add(pendingKey);
        }
        return !refused && pending === 0;
    }
    /** Release one cache pair, clearing its fields only on a released verdict (fix1929). */
    releaseCachePair(event, handler, unsubscribe, clear) {
        const released = this.releaseCacheSubscription(event, handler, unsubscribe, clear);
        if (released) {
            clear();
        }
        return released;
    }
    subscribeCacheListeners() {
        if (this.bus === undefined) {
            return;
        }
        // HB-918: a start() on a live service is a no-op. The
        // generation claim below used to run even when both
        // subscriptions were already installed, so a second
        // start() moved the generation past the live handlers'
        // captured one and silently inerted both listeners —
        // the dispose -> start -> start cycle the HB-918 test
        // drives lost cache coherence with no error anywhere.
        // A half-installed pair (one handle live, one missing)
        // releases its live half first, so the pair always
        // re-subscribes together under the fresh generation
        // instead of the bump inerting the surviving handler.
        if (!this.disposedFlag &&
            this.unsubscribeGroupsUpdate !== undefined &&
            this.unsubscribeGroupParticipantsUpdate !== undefined) {
            return;
        }
        // fix1929: a pair retained by a refused dispose ack
        // (or a half-installed pair) is released before any
        // fresh subscription; a release that still refuses —
        // or whose ack has not settled — refuses the start
        // rather than stacking a second pair over the leaked
        // handlers. A later dispose() retries the release.
        if (this.unsubscribeGroupsUpdate !== undefined || this.groupsUpdateHandler !== undefined) {
            const handler = this.groupsUpdateHandler;
            const released = this.releaseCacheSubscription('groups.update', handler, this.unsubscribeGroupsUpdate, () => {
                if (this.groupsUpdateHandler === handler) {
                    this.groupsUpdateHandler = undefined;
                    this.unsubscribeGroupsUpdate = undefined;
                }
            });
            if (!released) {
                throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService previous cache subscription could not be released', {});
            }
            this.unsubscribeGroupsUpdate = undefined;
            this.groupsUpdateHandler = undefined;
        }
        if (this.unsubscribeGroupParticipantsUpdate !== undefined || this.groupParticipantsHandler !== undefined) {
            const handler = this.groupParticipantsHandler;
            const released = this.releaseCacheSubscription('group-participants.update', handler, this.unsubscribeGroupParticipantsUpdate, () => {
                if (this.groupParticipantsHandler === handler) {
                    this.groupParticipantsHandler = undefined;
                    this.unsubscribeGroupParticipantsUpdate = undefined;
                }
            });
            if (!released) {
                throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService previous cache subscription could not be released', {});
            }
            this.unsubscribeGroupParticipantsUpdate = undefined;
            this.groupParticipantsHandler = undefined;
        }
        // HB-899 addendum 10: remember whether THIS call
        // installed the first subscription — a throwing
        // second subscribe must roll back exactly what this
        // call added, never a handle an earlier call owns.
        // HB-899 addenda 13/15: this call claims a fresh
        // generation first, so a handler stranded by an
        // earlier dead handle is inert from here on.
        const generation = this.cacheSubscriptionGeneration + 1;
        this.cacheSubscriptionGeneration = generation;
        let firstSubscribedNow = false;
        if (this.unsubscribeGroupsUpdate === undefined) {
            const handler = (payload) => {
                if (generation !== this.cacheSubscriptionGeneration || this.disposedFlag) {
                    return;
                }
                // fix2462 (HB-795 addendum 165): a payload
                // carrying a definitive refusal beside its
                // lawful updates stated its change did not
                // land — it merges nothing, like an
                // unreadable payload.
                if (hasDefinitiveFields(payload)) {
                    return;
                }
                // HB-1004 addendum 143: one update whose getters
                // throw must not abort the merge of the updates
                // behind it (or throw back into the emitter).
                let groups;
                try {
                    groups = payload.groups;
                }
                catch {
                    return;
                }
                // HB-1004 addendum 207: the array probe sat
                // outside the guarded read above — a
                // revoked groups proxy threw raw out of
                // the listener instead of merging nothing.
                if (!isArrayValue(groups)) {
                    return;
                }
                // fix2462: the groups array itself can carry
                // the refusal the payload record does not —
                // both levels judge before any entry merges.
                if (hasDefinitiveFields(groups)) {
                    return;
                }
                // HB-1004 addendum 204: the for-of walked
                // outside the per-update guard — a throwing
                // iterator or element getter escaped the
                // listener raw and aborted every update
                // behind it. Each element is snapshotted
                // under its own guard, under an examined
                // cap, so one hostile element merges
                // nothing and the rest still apply.
                let updateCount;
                try {
                    updateCount = groups.length;
                }
                catch {
                    return;
                }
                if (!Number.isSafeInteger(updateCount) || updateCount < 0) {
                    return;
                }
                const examinedCap = Math.min(updateCount, MAX_PARTICIPATING_EXAMINE);
                for (let index = 0; index < examinedCap; index += 1) {
                    let update;
                    try {
                        update = groups[index];
                    }
                    catch {
                        continue;
                    }
                    try {
                        this.mergeGroupUpdate(update);
                    }
                    catch {
                        // A malformed update merges nothing; the
                        // remaining updates still apply.
                    }
                }
            };
            this.groupsUpdateHandler = handler;
            let unsubscribe;
            try {
                unsubscribe = this.subscribeBus('groups.update', handler);
            }
            catch (error) {
                this.cacheSubscriptionGeneration += 1;
                this.releaseCachePair('groups.update', handler, undefined, () => {
                    if (this.groupsUpdateHandler === handler) {
                        this.groupsUpdateHandler = undefined;
                    }
                });
                throw error;
            }
            // HB-899 addendum 8: a non-function handle stored
            // verbatim left dispose() unable to release the
            // listener, so the next start() stacked a second
            // one. Refuse it before the handle is committed.
            // HB-899 addenda 13/15: a revoked callable (or a
            // thenable where a handle belongs) takes the same
            // refusal, and the registration on() already made
            // is rolled back through off() + the generation
            // move instead of leaking for the process life.
            if (typeof unsubscribe !== 'function' || !isLiveCallable(unsubscribe)) {
                this.cacheSubscriptionGeneration += 1;
                this.releaseCachePair('groups.update', handler, undefined, () => {
                    if (this.groupsUpdateHandler === handler) {
                        this.groupsUpdateHandler = undefined;
                    }
                });
                throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService bus on must return an unsubscribe function', {});
            }
            this.unsubscribeGroupsUpdate = unsubscribe;
            firstSubscribedNow = true;
        }
        if (this.unsubscribeGroupParticipantsUpdate === undefined) {
            // HB-899 addendum 10: a second subscribe that
            // THROWS (the bus on() itself, not just a
            // non-function handle) leaked the first
            // subscription — the rollback below only ran
            // on the handle-shape path. Roll the pair
            // back on the throw path too, then rethrow.
            const handler = (payload) => {
                if (generation !== this.cacheSubscriptionGeneration || this.disposedFlag) {
                    return;
                }
                // fix2463 (HB-795 addendum 166): a payload
                // carrying a definitive refusal beside its
                // lawful group id stated its roster change
                // did not land — it evicts nothing, like an
                // unreadable payload.
                if (hasDefinitiveFields(payload)) {
                    return;
                }
                // HB-1004 add. 44: snapshot the id once — a getter that
                // flips between the type check and the invalidation
                // used to invalidate a different group than the one
                // the event named.
                // HB-1004 addendum 204: the id read itself sat
                // outside any guard — a throwing id getter
                // escaped the listener raw into the emitter.
                let payloadId;
                try {
                    payloadId = payload.id;
                }
                catch {
                    return;
                }
                if (typeof payloadId === 'string') {
                    try {
                        this.invalidateGroupMetadata(payloadId);
                    }
                    catch {
                        // A malformed id names no cached group; a bus
                        // listener must not throw back into the emitter.
                    }
                }
            };
            this.groupParticipantsHandler = handler;
            let unsubscribe;
            try {
                unsubscribe = this.subscribeBus('group-participants.update', handler);
            }
            catch (error) {
                this.cacheSubscriptionGeneration += 1;
                this.releaseCachePair('group-participants.update', handler, undefined, () => {
                    if (this.groupParticipantsHandler === handler) {
                        this.groupParticipantsHandler = undefined;
                    }
                });
                if (firstSubscribedNow) {
                    const firstHandler = this.groupsUpdateHandler;
                    this.releaseCachePair('groups.update', firstHandler, this.unsubscribeGroupsUpdate, () => {
                        if (this.groupsUpdateHandler === firstHandler) {
                            this.groupsUpdateHandler = undefined;
                            this.unsubscribeGroupsUpdate = undefined;
                        }
                    });
                }
                throw error;
            }
            // HB-899 addendum 8: same refusal as the
            // groups.update handle above; roll the first
            // subscription back so the pair stays atomic.
            // HB-899 addenda 13/15: the liveness half and the
            // off()/generation rollback mirror the first
            // subscription — a revoked first handle no longer
            // leaks its registration on this path either.
            if (typeof unsubscribe !== 'function' || !isLiveCallable(unsubscribe)) {
                this.cacheSubscriptionGeneration += 1;
                this.releaseCachePair('group-participants.update', handler, undefined, () => {
                    if (this.groupParticipantsHandler === handler) {
                        this.groupParticipantsHandler = undefined;
                    }
                });
                if (firstSubscribedNow) {
                    const firstHandler = this.groupsUpdateHandler;
                    this.releaseCachePair('groups.update', firstHandler, this.unsubscribeGroupsUpdate, () => {
                        if (this.groupsUpdateHandler === firstHandler) {
                            this.groupsUpdateHandler = undefined;
                            this.unsubscribeGroupsUpdate = undefined;
                        }
                    });
                }
                throw new errors_js_1.KernelError('service/invalid-request', 'GroupsService bus on must return an unsubscribe function', {});
            }
            this.unsubscribeGroupParticipantsUpdate = unsubscribe;
        }
    }
    start() {
        // HB-899 addendum 10: the disposed latch clears
        // only after the subscriptions land — clearing it
        // first left a half-subscribed service reporting
        // itself live when the second subscribe threw.
        this.subscribeCacheListeners();
        this.subscribeParticipatingSync();
        this.disposedFlag = false;
    }
    dispose() {
        this.disposedFlag = true;
        // HB-1035 addendum 35: the participating-sync
        // generation moves before its handle runs, so a
        // handler a dead handle strands is inert from
        // here on (the HB-899 discipline).
        this.participatingSyncGeneration += 1;
        // fix1928: a false/null ack retains the handle for a
        // retry (dispose again, or start's release attempt)
        // instead of dropping it and stacking a second
        // participating handler at restart.
        this.releaseParticipatingSync();
        // HB-899 addenda 13/15: the generation moves before any
        // handle runs, so a handler whose release fails (dead
        // handle, bus without off()) is inert from here on and
        // a later start() cannot revive it.
        this.cacheSubscriptionGeneration += 1;
        // fix1929: each pair's fields clear only on a released
        // verdict — a refused ack retains the pair so restart
        // cannot stack over the leaked handlers.
        const groupsUpdateHandler = this.groupsUpdateHandler;
        this.releaseCachePair('groups.update', groupsUpdateHandler, this.unsubscribeGroupsUpdate, () => {
            if (this.groupsUpdateHandler === groupsUpdateHandler) {
                this.groupsUpdateHandler = undefined;
                this.unsubscribeGroupsUpdate = undefined;
            }
        });
        const groupParticipantsHandler = this.groupParticipantsHandler;
        this.releaseCachePair('group-participants.update', groupParticipantsHandler, this.unsubscribeGroupParticipantsUpdate, () => {
            if (this.groupParticipantsHandler === groupParticipantsHandler) {
                this.groupParticipantsHandler = undefined;
                this.unsubscribeGroupParticipantsUpdate = undefined;
            }
        });
        this.clearMetadataCache();
        this.metadataInFlight.clear();
        this.metadataFetchTicket.clear();
        this.metadataCacheSeq.clear();
        this.metadataPrunedSeq.clear();
        // HB-795 addendum 45: clearing every sequence returns
        // keys to "no sequence" — the epoch move keeps a bulk
        // snapshot from before the dispose from aliasing it.
        this.metadataCacheEpoch += 1;
    }
    /**
     * HB-795 add. 5: move a key's write sequence WITHOUT writing
     * the cache, leaving a generation trace even for a key that
     * was never cached. Deleting the sequence left no trace for
     * such a key (a Map.delete of an absent key is a no-op), so
     * the bulk guard in fetchAllParticipating compared undefined
     * against undefined and let a stale bulk record land after a
     * newer invalidation or merge. Tombstone entries for
     * never-cached keys are bounded: once the sequence map grows
     * past the tombstone cap, the oldest entries for keys the
     * cache does not hold are pruned (invariant A).
     */
    bumpCacheSeq(key) {
        this.metadataSeqCounter += 1;
        this.metadataCacheSeq.set(key, this.metadataSeqCounter);
        this.pruneSeqTombstones();
    }
    /**
     * HB-795 addendum 47: bound the tombstones (sequences
     * of keys the cache does not hold) at the tombstone
     * budget, oldest first. A pruned key records its
     * prune mark so a bulk snapshot spanning the prune
     * stales that key alone; only a prune-mark overflow
     * (the marks themselves outnumbering the budget)
     * falls back to moving the epoch.
     */
    pruneSeqTombstones() {
        let tombstones = this.metadataCacheSeq.size - this.metadataCache.size;
        if (tombstones <= MAX_SEQ_TOMBSTONES) {
            return;
        }
        for (const candidate of this.metadataCacheSeq.keys()) {
            if (tombstones <= MAX_SEQ_TOMBSTONES) {
                break;
            }
            if (this.metadataCache.has(candidate)) {
                continue;
            }
            this.metadataCacheSeq.delete(candidate);
            this.metadataPruneCounter += 1;
            this.metadataPrunedSeq.set(candidate, this.metadataPruneCounter);
            tombstones -= 1;
        }
        while (this.metadataPrunedSeq.size > MAX_SEQ_TOMBSTONES) {
            const oldest = this.metadataPrunedSeq.keys().next().value;
            this.metadataPrunedSeq.delete(oldest);
            this.metadataCacheEpoch += 1;
        }
    }
    /** D-1703-C: drop one cached metadata entry, or the whole cache when no jid is given. */
    invalidateGroupMetadata(jid) {
        if (jid === undefined) {
            // HB-795 add. 5: every key the service knows about keeps
            // a moved sequence, so a bulk result snapshotted before
            // the total invalidation cannot repopulate any of them.
            // HB-795 addendum 98: a key whose sequence was pruned
            // is known only through its prune mark — the total
            // bump skipped it, so a bulk sent before the
            // invalidation read the same absent sequence and
            // the same mark on both sides and refilled the
            // cache the invalidation had just emptied. The
            // mark-only keys ride the bump set too; the bump
            // re-creates their sequence (or re-prunes it under
            // a moved mark), and either trace stales the bulk.
            for (const key of new Set([
                ...this.metadataCache.keys(),
                ...this.metadataCacheSeq.keys(),
                ...this.metadataPrunedSeq.keys(),
                ...this.metadataFetchTicket.keys(),
                ...this.metadataInFlight.keys()
            ])) {
                this.bumpCacheSeq(key);
            }
            this.clearMetadataCache();
            // HB-795 add. 3: retiring the tickets is what stops a
            // fetch that was already in flight from writing its
            // stale snapshot back over the invalidation when it
            // resolves — the fetch keeps its own result for its
            // caller, it only loses the right to write the cache.
            // A later fetch mints a fresh ticket and writes as
            // usual, so the retirement is not permanent.
            this.metadataFetchTicket.clear();
            // HB-795 add. 4 (B1): the in-flight entry goes too — a
            // caller arriving AFTER the invalidation used to attach
            // to the pre-invalidation fetch and receive its stale
            // snapshot with no fresh query. The detached fetch
            // keeps its own result for its original caller.
            this.metadataInFlight.clear();
            return;
        }
        const key = normalizeGroupId(jid);
        this.dropMetadataEntry(key);
        // HB-795 add. 2 + add. 5: moving (not dropping) the sequence
        // marks the key changed — a bulk result snapshotted before
        // this invalidation sees a different sequence and must not
        // repopulate the entry, including for a key that was never
        // cached, where the old delete left no trace at all.
        this.bumpCacheSeq(key);
        // HB-795 add. 3: same generation move for the single-fetch
        // write path, which consults only the ticket (see
        // getGroupMetadata) — without it the in-flight fetch
        // resurrects the dropped entry when it resolves.
        this.metadataFetchTicket.delete(key);
        // HB-795 add. 4 (B1): detach the in-flight fetch so a later
        // caller starts a fresh query instead of attaching to the
        // pre-invalidation snapshot.
        this.metadataInFlight.delete(key);
    }
    /** HB-795 addendum 83: drop one cached entry and release its byte charge. */
    dropMetadataEntry(key) {
        if (this.metadataCache.delete(key)) {
            this.metadataCacheBytesTotal -= this.metadataEntryBytes.get(key) ?? 0;
            this.metadataEntryBytes.delete(key);
        }
    }
    /** HB-795 addendum 83: empty the cache and its byte accounting together. */
    clearMetadataCache() {
        this.metadataCache.clear();
        this.metadataEntryBytes.clear();
        this.metadataCacheBytesTotal = 0;
    }
    /**
     * HB-795 addendum 83: evict oldest entries until both the
     * count cap and the byte budget hold. The newest entry is
     * always retained — one entry past the budget still serves
     * its next read, and the per-field caps bound it.
     */
    evictMetadataOverflow() {
        while (this.metadataCache.size > this.metadataCacheSize ||
            (this.metadataCacheBytesTotal > this.metadataCacheBytes && this.metadataCache.size > 1)) {
            const oldest = this.metadataCache.keys().next().value;
            this.dropMetadataEntry(oldest);
            // HB-795 addendum 47: the evicted key's
            // sequence stays as a tombstone — deleting
            // it made the bulk guard read the eviction
            // as a newer write and drop the evicted
            // key's fresh bulk record from the return.
            // The tombstone budget bounds the residue.
        }
    }
    cacheMetadata(metadata, expectedEpoch) {
        // HB-631 add. 1: a write landing after dispose() (an
        // in-flight createGroup resolving late) resurrects the
        // entry dispose() cleared — and with the update listeners
        // gone, nothing would ever invalidate it again. The
        // single-fetch path is already ticket-guarded against
        // this (HB-795 add. 3); the cache writer itself is the
        // choke point every path shares.
        // Batch 3.0.24 item 55 (HB-631 addendum 4): the disposed
        // flag alone is not a generation — a dispose -> start
        // cycle clears it, so a pre-dispose create resolving
        // after the restart wrote its stale entry into the new
        // lifecycle's cache. A caller that awaited across the
        // boundary pins the epoch it sent under; dispose()
        // moves the epoch, so the late write is refused even
        // though the service is live again.
        if (this.disposedFlag || (expectedEpoch !== undefined && expectedEpoch !== this.metadataCacheEpoch)) {
            return;
        }
        // HB-795 add. 2: record the write in the per-key sequence.
        // HB-795 addendum 45: the value is globally unique, so an
        // evicted-then-refetched key never re-enters at a value a
        // bulk snapshot already holds.
        // HB-795 addendum 99: the sequence moves even at
        // cache size 0 — the early return used to skip the
        // bump, so on the lawful cache-off configuration no
        // write left the freshness trace the bulk guard
        // consults, and an older bulk landing after a newer
        // write won the return and the emit. The freshness
        // mark is separate from storage: the bump (and its
        // tombstone pruning) runs, only the store is skipped.
        this.metadataSeqCounter += 1;
        this.metadataCacheSeq.set(metadata.id, this.metadataSeqCounter);
        if (this.metadataCacheSize === 0 || this.metadataCacheBytes === 0) {
            this.pruneSeqTombstones();
            return;
        }
        this.dropMetadataEntry(metadata.id);
        this.metadataCache.set(metadata.id, metadata);
        const charge = metadataBytesOf(metadata);
        this.metadataEntryBytes.set(metadata.id, charge);
        this.metadataCacheBytesTotal += charge;
        this.evictMetadataOverflow();
        this.pruneSeqTombstones();
    }
    /**
     * HB-912: merge one partial groups.update into the cached entry.
     * Only scalar fields the notifications and the service's own
     * mutators actually change are merged, and only into an entry
     * that is already cached — an uncached group refetches fresh on
     * its next read. A full record (fetchAllParticipating) carries a
     * participants array; it is owned by the cache-write path and its
     * HB-795 add. 2 write sequence, so it never merges here — merging
     * one would re-introduce the stale-bulk overwrite. Fields that
     * are not part of GroupMetadata (pictureId, inviteCode) are
     * ignored. The merge moves the key's write sequence whether or
     * not a value visibly changed: the notification is a post-send
     * server event, so any bulk result sent before it is older than
     * the merged state.
     */
    mergeGroupUpdate(update) {
        // HB-1004 addendum 207: the record probe itself
        // threw raw on a revoked update proxy, escaping
        // the bus listener; an unreadable update merges
        // nothing.
        if (!isRecordValue(update)) {
            return;
        }
        // fix2462 (HB-795 addendum 165): an update entry
        // carrying a definitive refusal beside its lawful
        // fields stated its change did not land — it
        // merges nothing and leaves the cache generation
        // untouched, like an unreadable update.
        if (hasDefinitiveFields(update)) {
            return;
        }
        const record = update;
        // HB-1004 add. 44: snapshot every field exactly once. Each
        // field used to be read twice (type check, then assignment),
        // so a getter flipping between the reads wrote wrong-typed
        // values (subject 42, announce "false") into the cache, and
        // a flipping id retargeted the merge to another group.
        // HB-1004 addendum 143: a throwing field getter makes
        // this update unmergeable; it merges nothing instead of
        // throwing out of the bus listener.
        let participants;
        let id;
        let subject;
        let description;
        let descriptionId;
        let announce;
        let restrict;
        let joinApprovalMode;
        let ephemeralDuration;
        let memberAddMode;
        let subjectAuthor;
        let subjectAuthorPn;
        let subjectAuthorUsername;
        let subjectSetAt;
        let descriptionAuthor;
        let descriptionAuthorPn;
        let descriptionAuthorUsername;
        let descriptionSetAt;
        let ownerPn;
        let ownerUsername;
        let author;
        let authorPn;
        let authorUsername;
        try {
            participants = record.participants;
            id = record.id;
            subject = record.subject;
            description = record.description;
            descriptionId = record.descriptionId;
            announce = record.announce;
            restrict = record.restrict;
            joinApprovalMode = record.joinApprovalMode;
            ephemeralDuration = record.ephemeralDuration;
            memberAddMode = record.memberAddMode;
            subjectAuthor = record.subjectAuthor;
            subjectAuthorPn = record.subjectAuthorPn;
            subjectAuthorUsername = record.subjectAuthorUsername;
            subjectSetAt = record.subjectSetAt;
            descriptionAuthor = record.descriptionAuthor;
            descriptionAuthorPn = record.descriptionAuthorPn;
            descriptionAuthorUsername = record.descriptionAuthorUsername;
            descriptionSetAt = record.descriptionSetAt;
            ownerPn = record.ownerPn;
            ownerUsername = record.ownerUsername;
            author = record.author;
            authorPn = record.authorPn;
            authorUsername = record.authorUsername;
        }
        catch {
            return;
        }
        if (isArrayValue(participants)) {
            return;
        }
        if (typeof id !== 'string') {
            return;
        }
        // HB-912 add. 2: ephemeralDuration was merged on a bare
        // typeof check, so NaN / negative / fractional / huge
        // values landed in the cache and were served as fact. Only
        // the range toggleEphemeral itself accepts may merge.
        const ephemeralValid = typeof ephemeralDuration === 'number' &&
            Number.isSafeInteger(ephemeralDuration) &&
            ephemeralDuration >= 0 &&
            ephemeralDuration <= MAX_EPHEMERAL_DURATION_SECONDS;
        // HB-912 addendum 4: a blank subject/descriptionId is
        // not a stated value — a whitespace-only subject used
        // to overwrite the cached name, and a blank
        // descriptionId replaced the prev-token the next
        // description edit chains from. The parse side already
        // counts blank as absent (nonBlankText/nonBlankId);
        // the merge takes the same judgement, so a blank-only
        // update merges nothing and leaves the generation
        // untouched.
        const subjectMerge = typeof subject === 'string' ? nonBlankText(subject) : undefined;
        const descriptionMerge = typeof description === 'string' ? nonBlankText(description) : undefined;
        const descriptionIdMerge = typeof descriptionId === 'string' ? nonBlankId(descriptionId) : undefined;
        // HB-1078: attribution scalars merge under the same
        // domain bindings the parser applies — a ghost
        // author or a garbage stamp merges nothing. The
        // notification path states its actor as
        // author/authorPn/authorUsername beside the field
        // it changed, so a stated subject/description
        // without explicit attribution fields takes the
        // actor triple as its attribution.
        const actorAuthor = typeof author === 'string' ? userAddressOf(author) : undefined;
        // HB-849 addendum 31: the merge judged PN forms by
        // domain alone — a PN-form naming a different
        // userpart than its PN author stored a ghost
        // pairing the parser omits. Every PN merge takes
        // the pairedPnOf guard against its effective
        // author; a Pn-only update is judged against the
        // cached author below, once the entry is known.
        const actorAuthorPn = pairedPnOf(typeof authorPn === 'string' ? pnAddressOf(authorPn) : undefined, actorAuthor);
        const actorAuthorUsername = typeof authorUsername === 'string' ? usernameFieldOf(authorUsername) : undefined;
        const subjectAuthorMerge = (typeof subjectAuthor === 'string' ? userAddressOf(subjectAuthor) : undefined) ??
            (subjectMerge !== undefined ? actorAuthor : undefined);
        let subjectAuthorPnMerge = pairedPnOf((typeof subjectAuthorPn === 'string' ? pnAddressOf(subjectAuthorPn) : undefined) ??
            (subjectMerge !== undefined ? actorAuthorPn : undefined), subjectAuthorMerge);
        const subjectAuthorUsernameMerge = (typeof subjectAuthorUsername === 'string' ? usernameFieldOf(subjectAuthorUsername) : undefined) ??
            (subjectMerge !== undefined ? actorAuthorUsername : undefined);
        const subjectSetAtMerge = strictEpochSeconds(subjectSetAt);
        const descriptionAuthorMerge = (typeof descriptionAuthor === 'string' ? userAddressOf(descriptionAuthor) : undefined) ??
            (descriptionMerge !== undefined ? actorAuthor : undefined);
        let descriptionAuthorPnMerge = pairedPnOf((typeof descriptionAuthorPn === 'string' ? pnAddressOf(descriptionAuthorPn) : undefined) ??
            (descriptionMerge !== undefined ? actorAuthorPn : undefined), descriptionAuthorMerge);
        const descriptionAuthorUsernameMerge = (typeof descriptionAuthorUsername === 'string' ? usernameFieldOf(descriptionAuthorUsername) : undefined) ??
            (descriptionMerge !== undefined ? actorAuthorUsername : undefined);
        const descriptionSetAtMerge = strictEpochSeconds(descriptionSetAt);
        let ownerPnMerge = typeof ownerPn === 'string' ? pnAddressOf(ownerPn) : undefined;
        const ownerUsernameMerge = typeof ownerUsername === 'string' ? usernameFieldOf(ownerUsername) : undefined;
        const hasAttributionMerge = subjectAuthorMerge !== undefined ||
            subjectAuthorPnMerge !== undefined ||
            subjectAuthorUsernameMerge !== undefined ||
            subjectSetAtMerge !== undefined ||
            descriptionAuthorMerge !== undefined ||
            descriptionAuthorPnMerge !== undefined ||
            descriptionAuthorUsernameMerge !== undefined ||
            descriptionSetAtMerge !== undefined ||
            ownerPnMerge !== undefined ||
            ownerUsernameMerge !== undefined;
        // HB-912 addendum 9: description: null is the explicit
        // delete statement — a delete used to ride as an id
        // alone, so the merge overwrote the id and kept the
        // deleted body paired with its deletion id forever.
        const descriptionDelete = description === null;
        const hasMergeableField = subjectMerge !== undefined ||
            descriptionMerge !== undefined ||
            descriptionDelete ||
            descriptionIdMerge !== undefined ||
            hasAttributionMerge ||
            typeof announce === 'boolean' ||
            typeof restrict === 'boolean' ||
            typeof joinApprovalMode === 'boolean' ||
            ephemeralValid ||
            memberAddMode === 'admin' ||
            memberAddMode === 'all_member';
        // HB-672 add. 5: an update carrying no mergeable field (the
        // picture-delete { id } shape) merged nothing yet still
        // bumped the write sequence and retired an in-flight
        // fetch's ticket. A merge that changes no metadata field
        // must leave the cache generation untouched.
        if (!hasMergeableField) {
            return;
        }
        let key;
        try {
            key = normalizeGroupId(id);
        }
        catch {
            return;
        }
        // HB-795 add. 3 + add. 4 (B2) + add. 5: the merge is a
        // post-send server event, so it is newer than any in-flight
        // fetch's snapshot — retire the fetch's ticket and move the
        // key's write sequence BEFORE the cached check, so the
        // generation move lands even when nothing is cached yet:
        // a merge on an empty cache used to return here without
        // leaving any trace, and the in-flight fetch (or a stale
        // bulk result) then wrote its pre-merge snapshot over a
        // change it never saw.
        this.metadataFetchTicket.delete(key);
        this.bumpCacheSeq(key);
        const cached = this.metadataCache.get(key);
        if (cached === undefined) {
            return;
        }
        // HB-849 addendum 31: a Pn-only update states no
        // author of its own, so its PN form pairs with the
        // cached author it would attach to; the owner PN
        // pairs with the cached owner the same way.
        if (subjectAuthorMerge === undefined) {
            subjectAuthorPnMerge = pairedPnOf(subjectAuthorPnMerge, cached.subjectAuthor);
        }
        if (descriptionAuthorMerge === undefined) {
            descriptionAuthorPnMerge = pairedPnOf(descriptionAuthorPnMerge, cached.descriptionAuthor);
        }
        ownerPnMerge = pairedPnOf(ownerPnMerge, cached.owner);
        let mergedChanged = false;
        if (subjectMerge !== undefined) {
            mergedChanged = mergedChanged || cached.subject !== subjectMerge;
            cached.subject = subjectMerge;
            // HB-1078: a newly stated subject pairs only
            // with the attribution stated beside it — the
            // superseded subject's author must not pair
            // with the new subject (the descriptionId
            // addendum 10 judgement).
            mergedChanged = mergedChanged || cached.subjectAuthor !== subjectAuthorMerge;
            if (subjectAuthorMerge !== undefined) {
                cached.subjectAuthor = subjectAuthorMerge;
            }
            else {
                delete cached.subjectAuthor;
            }
            mergedChanged = mergedChanged || cached.subjectAuthorPn !== subjectAuthorPnMerge;
            if (subjectAuthorPnMerge !== undefined) {
                cached.subjectAuthorPn = subjectAuthorPnMerge;
            }
            else {
                delete cached.subjectAuthorPn;
            }
            mergedChanged = mergedChanged || cached.subjectAuthorUsername !== subjectAuthorUsernameMerge;
            if (subjectAuthorUsernameMerge !== undefined) {
                cached.subjectAuthorUsername = subjectAuthorUsernameMerge;
            }
            else {
                delete cached.subjectAuthorUsername;
            }
            mergedChanged = mergedChanged || cached.subjectSetAt !== subjectSetAtMerge;
            if (subjectSetAtMerge !== undefined) {
                cached.subjectSetAt = subjectSetAtMerge;
            }
            else {
                delete cached.subjectSetAt;
            }
        }
        else if (cached.subject !== '') {
            // An attribution-only statement (no subject
            // beside it) merges the fields it states.
            // HB-1078 addendum 2: only onto a stated
            // subject — attribution merged onto the
            // unstated ('') subject published an author
            // for a subject the parser never stated.
            if (subjectAuthorMerge !== undefined) {
                mergedChanged = mergedChanged || cached.subjectAuthor !== subjectAuthorMerge;
                cached.subjectAuthor = subjectAuthorMerge;
            }
            if (subjectAuthorPnMerge !== undefined) {
                mergedChanged = mergedChanged || cached.subjectAuthorPn !== subjectAuthorPnMerge;
                cached.subjectAuthorPn = subjectAuthorPnMerge;
            }
            if (subjectAuthorUsernameMerge !== undefined) {
                mergedChanged = mergedChanged || cached.subjectAuthorUsername !== subjectAuthorUsernameMerge;
                cached.subjectAuthorUsername = subjectAuthorUsernameMerge;
            }
            if (subjectSetAtMerge !== undefined) {
                mergedChanged = mergedChanged || cached.subjectSetAt !== subjectSetAtMerge;
                cached.subjectSetAt = subjectSetAtMerge;
            }
        }
        if (descriptionDelete) {
            // HB-912 addendum 9: the delete clears the body;
            // the deletion id (when stated) pairs with no
            // body, and an id-less delete clears the id too —
            // the standing version is unknown, never the
            // superseded one.
            mergedChanged = mergedChanged || cached.description !== undefined || cached.descriptionId !== descriptionIdMerge;
            delete cached.description;
            // HB-1078: the deleted body's attribution goes
            // with it — it described a description that no
            // longer stands.
            mergedChanged =
                mergedChanged ||
                    cached.descriptionAuthor !== undefined ||
                    cached.descriptionAuthorPn !== undefined ||
                    cached.descriptionAuthorUsername !== undefined ||
                    cached.descriptionSetAt !== undefined;
            delete cached.descriptionAuthor;
            delete cached.descriptionAuthorPn;
            delete cached.descriptionAuthorUsername;
            delete cached.descriptionSetAt;
            if (descriptionIdMerge !== undefined) {
                cached.descriptionId = descriptionIdMerge;
            }
            else {
                delete cached.descriptionId;
            }
        }
        else if (descriptionMerge !== undefined) {
            mergedChanged = mergedChanged || cached.description !== descriptionMerge;
            cached.description = descriptionMerge;
            // HB-1078: the new body pairs only with the
            // attribution stated beside it (the
            // descriptionId addendum 10 judgement).
            mergedChanged = mergedChanged || cached.descriptionAuthor !== descriptionAuthorMerge;
            if (descriptionAuthorMerge !== undefined) {
                cached.descriptionAuthor = descriptionAuthorMerge;
            }
            else {
                delete cached.descriptionAuthor;
            }
            mergedChanged = mergedChanged || cached.descriptionAuthorPn !== descriptionAuthorPnMerge;
            if (descriptionAuthorPnMerge !== undefined) {
                cached.descriptionAuthorPn = descriptionAuthorPnMerge;
            }
            else {
                delete cached.descriptionAuthorPn;
            }
            mergedChanged = mergedChanged || cached.descriptionAuthorUsername !== descriptionAuthorUsernameMerge;
            if (descriptionAuthorUsernameMerge !== undefined) {
                cached.descriptionAuthorUsername = descriptionAuthorUsernameMerge;
            }
            else {
                delete cached.descriptionAuthorUsername;
            }
            mergedChanged = mergedChanged || cached.descriptionSetAt !== descriptionSetAtMerge;
            if (descriptionSetAtMerge !== undefined) {
                cached.descriptionSetAt = descriptionSetAtMerge;
            }
            else {
                delete cached.descriptionSetAt;
            }
            // HB-912 addendum 10: a body stated without its id
            // (absent, blank or malformed — all read absent
            // above) must not pair with the cached id: the
            // next own edit chained its prev from that stale
            // token. The pair is unknown, so the id clears.
            if (descriptionIdMerge !== undefined) {
                mergedChanged = mergedChanged || cached.descriptionId !== descriptionIdMerge;
                cached.descriptionId = descriptionIdMerge;
            }
            else {
                mergedChanged = mergedChanged || cached.descriptionId !== undefined;
                delete cached.descriptionId;
            }
        }
        else if (descriptionIdMerge !== undefined) {
            // HB-912 addendum 12: an id stated without its
            // body names a description version whose body
            // this update does not state — pairing it with
            // the cached body fabricated a body/id pair
            // the server never stated (the addendum 10
            // judgement, mirrored). The body and its
            // attribution clear; the id stands alone, as
            // the parser's id fallback does.
            mergedChanged =
                mergedChanged ||
                    cached.description !== undefined ||
                    cached.descriptionAuthor !== undefined ||
                    cached.descriptionAuthorPn !== undefined ||
                    cached.descriptionAuthorUsername !== undefined ||
                    cached.descriptionSetAt !== undefined ||
                    cached.descriptionId !== descriptionIdMerge;
            delete cached.description;
            delete cached.descriptionAuthor;
            delete cached.descriptionAuthorPn;
            delete cached.descriptionAuthorUsername;
            delete cached.descriptionSetAt;
            cached.descriptionId = descriptionIdMerge;
        }
        // HB-1078 addendum 2: description attribution merges
        // only onto a stated body — attribution merged onto
        // an absent body published an author for a
        // description that does not stand.
        if (!descriptionDelete && descriptionMerge === undefined && cached.description !== undefined) {
            if (descriptionAuthorMerge !== undefined) {
                mergedChanged = mergedChanged || cached.descriptionAuthor !== descriptionAuthorMerge;
                cached.descriptionAuthor = descriptionAuthorMerge;
            }
            if (descriptionAuthorPnMerge !== undefined) {
                mergedChanged = mergedChanged || cached.descriptionAuthorPn !== descriptionAuthorPnMerge;
                cached.descriptionAuthorPn = descriptionAuthorPnMerge;
            }
            if (descriptionAuthorUsernameMerge !== undefined) {
                mergedChanged = mergedChanged || cached.descriptionAuthorUsername !== descriptionAuthorUsernameMerge;
                cached.descriptionAuthorUsername = descriptionAuthorUsernameMerge;
            }
            if (descriptionSetAtMerge !== undefined) {
                mergedChanged = mergedChanged || cached.descriptionSetAt !== descriptionSetAtMerge;
                cached.descriptionSetAt = descriptionSetAtMerge;
            }
        }
        if (ownerPnMerge !== undefined) {
            mergedChanged = mergedChanged || cached.ownerPn !== ownerPnMerge;
            cached.ownerPn = ownerPnMerge;
        }
        if (ownerUsernameMerge !== undefined) {
            mergedChanged = mergedChanged || cached.ownerUsername !== ownerUsernameMerge;
            cached.ownerUsername = ownerUsernameMerge;
        }
        if (typeof announce === 'boolean') {
            mergedChanged = mergedChanged || cached.announce !== announce;
            cached.announce = announce;
        }
        if (typeof restrict === 'boolean') {
            mergedChanged = mergedChanged || cached.restrict !== restrict;
            cached.restrict = restrict;
        }
        if (typeof joinApprovalMode === 'boolean') {
            mergedChanged = mergedChanged || cached.joinApprovalMode !== joinApprovalMode;
            cached.joinApprovalMode = joinApprovalMode;
        }
        if (ephemeralValid) {
            mergedChanged = mergedChanged || cached.ephemeralDuration !== ephemeralDuration;
            cached.ephemeralDuration = ephemeralDuration;
        }
        if (memberAddMode === 'admin' || memberAddMode === 'all_member') {
            mergedChanged = mergedChanged || cached.memberAddMode !== memberAddMode;
            cached.memberAddMode = memberAddMode;
        }
        // HB-912 addendum 8: a merge that changed the entry is the
        // newest activity on it, so it refreshes LRU recency like a
        // cache hit does — mutating in place left the just-merged
        // group the oldest entry, and the next insert evicted it
        // (merge included) ahead of untouched groups.
        if (mergedChanged) {
            this.metadataCache.delete(key);
            this.metadataCache.set(key, cached);
            // HB-795 addendum 83: the merge rewrote fields in
            // place — re-charge the entry and re-judge the
            // aggregate before it can drift past the budget.
            this.metadataCacheBytesTotal -= this.metadataEntryBytes.get(key) ?? 0;
            const charge = metadataBytesOf(cached);
            this.metadataEntryBytes.set(key, charge);
            this.metadataCacheBytesTotal += charge;
            this.evictMetadataOverflow();
        }
        // The ticket retirement and sequence move for this merge
        // already landed above the cached check (HB-795 add. 4 B2 /
        // add. 5), so the in-flight fetch cannot overwrite the
        // merged entry when it resolves either.
    }
    groupQuery(jid, type, children) {
        // HB-849 (+ add. 1): the id used to be passed through raw as
        // the query's `to` — a non-string went out with no valid
        // address at all (its failure only surfaced later, in a
        // method's tail call), and a bare string id addressed a
        // non-group jid on write paths while the read path
        // normalized the same id. Normalize at this choke point so
        // every group method addresses the wire the same way, and a
        // non-string is refused before anything is sent.
        this.assertLive();
        return this.iq.queryIq({ to: normalizeGroupId(jid), xmlns: 'w:g2', type, children });
    }
    /**
     * HB-849 add. 3: queries addressed to the group server itself
     * (create / leave / invite) bypass normalizeGroupId, which now
     * refuses the bare server address as a caller-supplied group id.
     */
    groupServerQuery(type, children) {
        this.assertLive();
        return this.iq.queryIq({ to: iq_js_1.GROUP_SERVER_JID, xmlns: 'w:g2', type, children });
    }
    async getGroupMetadata(jid, options) {
        this.assertLive();
        // HB-793: the cache is keyed by the normalized id parseGroupNode
        // produces, so lookups, coalescing and the query itself must use
        // that form — a bare caller id otherwise never hits the cache.
        const key = normalizeGroupId(jid);
        // HB-975 addenda 19/30: options must be a record, and a
        // present fresh must be a boolean — the string 'false'
        // used to read as a cache request the caller never made.
        if (options !== undefined && (typeof options !== 'object' || options === null || isArrayValue(options))) {
            throw new errors_js_1.KernelError('service/invalid-request', 'getGroupMetadata options must be an object when supplied', {});
        }
        // HB-729 addendum 21: a typo'd 'fres' key silently
        // served the cache the caller asked to bypass.
        if (options !== undefined) {
            rejectUnknownOptionKeys(options, GET_GROUP_METADATA_OPTION_KEYS, 'getGroupMetadata options');
        }
        // Snapshot once (HB-1004 addendum 25): a getter-backed options
        // object answering false then true skipped both the cache
        // check's in-flight registration and coalescing.
        // HB-1004 addendum 123: a throwing fresh getter is the
        // structured invalid-request verdict, never a raw escape.
        let freshOption;
        try {
            freshOption = options?.fresh;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'getGroupMetadata options could not be read', {});
        }
        if (freshOption !== undefined && typeof freshOption !== 'boolean') {
            throw new errors_js_1.KernelError('service/invalid-request', 'getGroupMetadata fresh must be a boolean when supplied', {});
        }
        const fresh = freshOption === true;
        if (!fresh) {
            const cached = this.metadataCache.get(key);
            if (cached !== undefined) {
                // LRU touch: a hit makes the entry the most recent.
                this.metadataCache.delete(key);
                this.metadataCache.set(key, cached);
                return (0, exports.copyGroupMetadata)(cached);
            }
            const inFlight = this.metadataInFlight.get(key);
            if (inFlight !== undefined) {
                return inFlight.then((metadata) => (0, exports.copyGroupMetadata)(metadata));
            }
        }
        // HB-795 addendum 59: a new distinct id above the
        // written in-flight cap refuses structurally
        // instead of departing. HB-795 addendum 128
        // (fix1787): the cap counts flights running, so a
        // fresh fetch replacing its own id's flight is
        // admitted only while the total stays under it.
        if (this.metadataFlightsRunning >= MAX_METADATA_IN_FLIGHT) {
            throw new errors_js_1.KernelError('service/invalid-request', 'too many group metadata fetches are already in flight', {
                inFlight: this.metadataFlightsRunning,
                limit: MAX_METADATA_IN_FLIGHT
            });
        }
        this.metadataFlightsRunning += 1;
        // HB-795: only the newest fetch for a key may write the cache.
        // A fetch that resolves after a fresher one started keeps its
        // own result for its caller but must not overwrite fresher
        // cache state.
        const ticket = {};
        this.metadataFetchTicket.set(key, ticket);
        const fetch = (async () => {
            const result = await this.groupQuery(key, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }]);
            // HB-1007: the response identity was never checked against
            // the request — metadata for a different group was
            // returned to this caller and cached under the other id,
            // while the requested group stayed uncached. A response
            // naming another group answers a question nobody asked.
            // HB-609 addendum 58: the binding selects among the
            // group children instead of letting the first decide.
            const { metadata, rosterTruncated } = parseMetadataResponseWithTruncation(result, key);
            // HB-897 addendum 8: a roster the examined
            // budget truncated is not cached as a complete
            // one — the caller keeps this answer, and the
            // next read refetches the roster whole instead
            // of serving the partial record forever.
            if (this.metadataFetchTicket.get(key) === ticket && !rosterTruncated) {
                this.cacheMetadata(metadata);
            }
            return metadata;
        })();
        // HB-795 addendum 41: a fresh fetch registers as the
        // in-flight fetch too, replacing the superseded entry — a
        // normal caller arriving after the fresh fetch started used
        // to attach to the older fetch (whose ticket the fresh one
        // retired) and receive its stale snapshot while the cache
        // went on to hold the fresh one. The settle handlers below
        // only delete the entry while it still names their own
        // fetch, so replacing it here cannot strand the fresh one.
        this.metadataInFlight.set(key, fetch);
        void fetch.then(() => {
            this.metadataFlightsRunning -= 1;
            if (this.metadataInFlight.get(key) === fetch)
                this.metadataInFlight.delete(key);
            if (this.metadataFetchTicket.get(key) === ticket)
                this.metadataFetchTicket.delete(key);
        }, () => {
            this.metadataFlightsRunning -= 1;
            if (this.metadataInFlight.get(key) === fetch)
                this.metadataInFlight.delete(key);
            if (this.metadataFetchTicket.get(key) === ticket)
                this.metadataFetchTicket.delete(key);
        });
        // HB-794: even the fetching caller receives a copy, so the
        // object held by the cache is never reachable from outside.
        return fetch.then((metadata) => (0, exports.copyGroupMetadata)(metadata));
    }
    async createGroup(subject, participants) {
        this.assertLive();
        // HB-805: a non-string subject used to be dropped by the
        // encoder, so the group was created without the requested
        // subject while the call resolved as a success.
        // HB-851 addendum 2: a whitespace-only subject names no
        // group — it departed verbatim and the call resolved.
        // HB-982 addendum 40: the caller's subject is capped like
        // the parsed one — a 1.000.000-char subject departed
        // verbatim into the create stanza.
        if (typeof subject !== 'string' || subject.length > MAX_DISPLAY_TEXT_LENGTH || subject.trim().length === 0 || (0, safe_render_js_1.hasLoneSurrogate)(subject) || DISPLAY_TEXT_FORBIDDEN.test(subject)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'createGroup requires a non-empty string subject within the length cap', {});
        }
        // HB-803: a non-array participants value (a string or number
        // carries a length too) used to pass the cap check below and
        // then throw a raw TypeError from .map; a null value threw
        // on the length read itself.
        if (!isArrayValue(participants)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'createGroup requires an array of participant jids', {});
        }
        // fix2283 (HB-851 addendum 6): a participants array
        // carrying a definitive refusal field beside lawful
        // jids states the list was not issued — it refuses
        // before any query departs.
        if (hasDefinitiveFields(participants)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'createGroup participants carried a definitive refusal field', {});
        }
        // HB-1004 add. 30: snapshot the elements once, before
        // validation — the wire map used to re-read the caller's
        // array, so an element getter valid at validation could
        // depart as an empty or retargeted jid.
        // HB-1004 addendum 74: snapshot with the cap enforced
        // DURING the walk — a Proxy whose length claims 1 while
        // its iterator yields 5_000 used to sail past the length
        // gate above and put 5_000 participants on one stanza.
        // HB-982 addendum 62: validation and dedupe run during
        // the walk and the cap counts unique validated
        // participants — capping the raw length first refused
        // 1025 copies of one participant although the group
        // holds one. A separate examined budget keeps a lying
        // iterator bounded, and an absurd claimed length is
        // refused before any element is read (HB-982
        // addendum 9).
        // HB-1004 addendum 203: the length claim and the
        // walk below were read outside any guard — a
        // throwing length getter or iterator escaped raw
        // without a code (addendum 74 closed the lying
        // length, not the throwing one). Both reads take
        // the structured refusal.
        let claimedCreateLength;
        try {
            claimedCreateLength = participants.length;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'createGroup participants could not be read (an accessor threw)', {});
        }
        if (claimedCreateLength > MAX_PARTICIPANTS * 64) {
            throw new errors_js_1.KernelError('service/invalid-request', `createGroup accepts at most ${MAX_PARTICIPANTS} participants per group, got ${claimedCreateLength}`, { count: claimedCreateLength, max: MAX_PARTICIPANTS });
        }
        const participantList = [];
        const seenCreateParticipants = new Set();
        let examinedCreateParticipants = 0;
        try {
            for (const participant of participants) {
                examinedCreateParticipants++;
                if (examinedCreateParticipants > MAX_PARTICIPANTS * 64) {
                    throw new errors_js_1.KernelError('service/invalid-request', `createGroup accepts at most ${MAX_PARTICIPANTS} participants per group, got more than ${MAX_PARTICIPANTS}`, { count: examinedCreateParticipants, max: MAX_PARTICIPANTS });
                }
                // HB-851 (+ add. 1): an element that is not a non-empty
                // string used to go out as a <participant> whose jid the
                // encoder dropped (or an empty jid verbatim), so the group
                // was created without that member while the call resolved.
                // HB-851 addendum 2: whitespace-only is not a jid.
                // HB-1018 add. 14: whitespace anywhere in an identifier
                // names nobody either — it departed verbatim.
                if (!(0, iq_js_1.isCleanIdentifier)(participant)) {
                    throw new errors_js_1.KernelError('service/invalid-request', 'createGroup participants must be non-empty string jids', {});
                }
                // HB-795 addendum 29: dedupe and the wire both
                // carry the canonical spelling — a
                // device-suffixed or leading-zero copy of a
                // listed participant is the same participant.
                // HB-849 addendum 11: the spelling is also the
                // domain binding — a non-user address refuses
                // here, before any stanza is sent.
                const participantId = canonicalOutboundParticipant(participant, 'createGroup');
                // HB-795 addendum 78: the same hosted-class
                // fold as participantsUpdate — one member
                // listed in both spellings is one member.
                if (seenCreateParticipants.has((0, identity_js_1.userIdentityKeyOf)(participantId))) {
                    continue;
                }
                if (participantList.length >= MAX_PARTICIPANTS) {
                    throw new errors_js_1.KernelError('service/invalid-request', `createGroup accepts at most ${MAX_PARTICIPANTS} participants per group, got more than ${MAX_PARTICIPANTS}`, { count: participantList.length + 1, max: MAX_PARTICIPANTS });
                }
                seenCreateParticipants.add((0, identity_js_1.userIdentityKeyOf)(participantId));
                participantList.push(participantId);
            }
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'createGroup participants could not be read (an accessor threw)', {});
        }
        // HB-795 add. 12: a participant listed twice departed
        // twice on the create stanza. Dedupe first-wins after
        // validation, before the wire map below.
        participantList.splice(0, participantList.length, ...new Set(participantList));
        // A create is a single stanza that makes a single group, so an
        // oversize participant list cannot be batched the way list-shaped
        // calls are: splitting it would create several groups, or one
        // group silently missing members. It is refused above, before
        // the snapshot (HB-982 addendum 9).
        // Batch 3.0.24 item 55: pin the cache epoch this create
        // is sent under — a dispose (with or without a restart)
        // landing while the query is in flight moves the epoch,
        // and the cache write below must not resurrect the
        // cleared entry into the next lifecycle.
        const epochAtSend = this.metadataCacheEpoch;
        const result = await this.groupServerQuery('set', [
            {
                tag: 'create',
                attrs: { subject, key: newKey() },
                content: participantList.map((jid) => ({ tag: 'participant', attrs: { jid } }))
            }
        ]);
        let metadata;
        let createRosterTruncated = false;
        try {
            const parsed = parseMetadataResponseWithTruncation(result);
            metadata = parsed.metadata;
            createRosterTruncated = parsed.rosterTruncated;
        }
        catch (error) {
            // HB-882: the create stanza was already sent and the
            // group may already exist on the server — only its
            // identity is unrecoverable from a success response with
            // no usable group node. A bare parse error invites a
            // blind retry, which would create a SECOND group, so
            // the error carries the create's own facts and the
            // recovery route (reconcile via fetchAllParticipating)
            // instead of empty context.
            throw new errors_js_1.KernelError('groups/invalid-response', 'create group response carried no usable group node; the group may already exist on the server', {
                subject,
                participants: [...participantList],
                recovery: 'fetchAllParticipating',
                parseError: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
        // HB-794: the cache holds a copy — the returned object stays
        // reachable by the host. HB-1004 add. 49: the emit carries
        // its own copy too, so a listener mutating the upsert
        // cannot poison the object this caller receives.
        // HB-897 addendum 8: a truncated create roster is
        // not cached as complete either (the single-fetch
        // judgement); the next read refetches it whole.
        if (!createRosterTruncated) {
            this.cacheMetadata((0, exports.copyGroupMetadata)(metadata), epochAtSend);
        }
        // HB-631 addendum 9: the upsert emit takes the same
        // epoch pin as the cache write — a create resolving
        // after a dispose -> start cycle must not publish
        // its pre-dispose record into the new lifecycle
        // while the cache refuses it (three answers).
        // HB-897 addendum 13: the emit takes the cache's
        // truncation judgement too — a truncated create
        // roster upserted whole replaced a host's
        // complete roster with the partial one while
        // the cache refetched. The return value keeps
        // the record.
        if (!createRosterTruncated && this.metadataCacheEpoch === epochAtSend) {
            this.emitEvent('groups.upsert', { groups: [(0, exports.copyGroupMetadata)(metadata)] });
        }
        return metadata;
    }
    async leaveGroup(jid) {
        this.assertLive();
        // HB-849 add. 1: the <group id> child is the other wire
        // surface carrying the caller's id (the query itself is
        // addressed to the group server) — a bare id used to ride
        // here verbatim while the read path normalized it. The
        // normalization also refuses a non-string id before the
        // query departs (HB-804's departed-then-failed facet).
        const id = normalizeGroupId(jid);
        const epochAtSend = this.metadataCacheEpoch;
        try {
            await this.groupServerQuery('set', [{ tag: 'leave', attrs: {}, content: [{ tag: 'group', attrs: { id } }] }]);
        }
        catch (error) {
            // HB-865 add. 1: a failure here can mean the response was
            // lost AFTER the server applied the leave, so the cached
            // metadata must not keep claiming this account is still
            // a member — drop it before the error propagates.
            if (this.epochCurrent(epochAtSend)) {
                this.invalidateGroupMetadata(jid);
            }
            throw error;
        }
        if (this.epochCurrent(epochAtSend)) {
            this.invalidateGroupMetadata(jid);
            // HB-865 addendum 7: a successful leave announces
            // the departure on the participants event, like
            // the community leave does — hosts following the
            // bus saw the community departure but never the
            // group one.
            this.emitEvent('group-participants.update', { id, action: 'remove' });
        }
    }
    async updateSubject(jid, subject) {
        this.assertLive();
        // HB-847: TextEncoder.encode stringifies almost anything
        // (42 -> "42", null -> "null", {} -> "[object Object]",
        // undefined -> ""), so a wrong-typed subject used to be
        // written to the group verbatim; the one input that did
        // throw (a Symbol) threw a raw TypeError. Refuse a
        // wrong-typed or empty subject at the boundary instead.
        // HB-851 addendum 3: whitespace-only names nothing either
        // (the createGroup guard) — it departed and was emitted.
        // HB-982 addendum 40: overlong subjects are refused like
        // empty ones (the createGroup cap).
        if (typeof subject !== 'string' || subject.length > MAX_DISPLAY_TEXT_LENGTH || subject.trim().length === 0 || (0, safe_render_js_1.hasLoneSurrogate)(subject) || DISPLAY_TEXT_FORBIDDEN.test(subject)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'updateSubject requires a non-empty string subject within the length cap', {});
        }
        // HB-871: the emit below carries the normalized id — the wire
        // query and the metadata cache are keyed by that form, so
        // echoing the caller's raw id made hosts keying by the
        // normalized form silently miss the update.
        const id = normalizeGroupId(jid);
        const epochAtSend = this.metadataCacheEpoch;
        try {
            await this.groupQuery(jid, 'set', [{ tag: 'subject', attrs: {}, content: new TextEncoder().encode(subject) }]);
        }
        catch (error) {
            // HB-865 add. 1: the write may already be applied on the
            // server (response lost after apply) — drop the cached
            // metadata before the error propagates so no later read
            // serves the pre-write subject as current.
            if (this.epochCurrent(epochAtSend)) {
                this.invalidateGroupMetadata(jid);
            }
            throw error;
        }
        // HB-631 addendum 9: a subject written before a
        // dispose must not regress the subject a post-restart
        // write already published.
        if (this.epochCurrent(epochAtSend)) {
            this.invalidateGroupMetadata(jid);
            this.emitEvent('groups.update', { groups: [{ id, subject }] });
        }
    }
    async updateDescription(jid, description) {
        this.assertLive();
        // HB-848: a wrong-typed description used to be stringified
        // into the body when truthy (5 -> "5", true -> "true") and
        // to silently DELETE the description when falsy (0, null) —
        // while the emit echoed the raw wrong-typed value. Only a
        // string (set) or undefined (the explicit delete) is
        // meaningful, so the emit below only ever carries a
        // validated value.
        // HB-851 addendum 4: a whitespace-only description names
        // nothing either (the updateSubject judgement) — it
        // departed as a whitespace body and was emitted as fact,
        // while the parse/merge side counts blank as absent, so
        // the event and the cache disagreed. The empty string
        // stays the recorded delete form; only a non-empty blank
        // is refused.
        if (description !== undefined &&
            (typeof description !== 'string' ||
                description.length > MAX_DISPLAY_TEXT_LENGTH ||
                (description.length > 0 && description.trim().length === 0) ||
                (0, safe_render_js_1.hasLoneSurrogate)(description) ||
                DISPLAY_TEXT_FORBIDDEN.test(description))) {
            throw new errors_js_1.KernelError('service/invalid-request', 'updateDescription description must be a string within the length cap when present', {});
        }
        // HB-871: the emit below carries the normalized id (see
        // updateSubject) — the wire and the cache use that form.
        const id = normalizeGroupId(jid);
        let epochAtSend = this.metadataCacheEpoch;
        // HB-922: the metadata read only supplies the optional
        // `prev` token — a failed read (cache/transport) used to
        // fail the whole call before the write was ever tried,
        // even though the write is fully meaningful without prev.
        // A failed read now degrades to a prev-less write.
        let prev;
        try {
            const metadata = await this.getGroupMetadata(jid);
            prev = metadata.descriptionId;
        }
        catch {
            prev = undefined;
        }
        // HB-912 addendum 7: the issued description id is
        // snapshotted before the write so the emit below can
        // carry the very id the wire published — the emit
        // used to state the new body alone, pairing it with
        // the superseded id in every host store that merged
        // it (the community mirror already emits its id).
        const descriptionId = description ? newKey() : undefined;
        // HB-631 addendum 24: the epoch was pinned at the
        // head — a dispose -> start cycle landing during
        // the metadata read moved it, so the write below
        // departed into the new lifecycle while the
        // publish gate stayed on the old epoch and the
        // landed write published nothing there. Re-pin
        // immediately before the write: the gate judges
        // the lifecycle the write actually departs in
        // (the settingUpdate addendum 20 shape). A write
        // resolving across a later cycle still publishes
        // nothing — no re-pin happens after it.
        epochAtSend = this.metadataCacheEpoch;
        try {
            await this.groupQuery(jid, 'set', [
                {
                    tag: 'description',
                    attrs: {
                        ...(descriptionId !== undefined ? { id: descriptionId } : { delete: 'true' }),
                        ...(prev ? { prev } : {})
                    },
                    ...(description
                        ? { content: [{ tag: 'body', attrs: {}, content: new TextEncoder().encode(description) }] }
                        : {})
                }
            ]);
        }
        catch (error) {
            // HB-865 add. 1: the write may already be applied on the
            // server (response lost after apply) — and the metadata
            // read above just refreshed the cache with pre-write
            // state, so dropping it here matters doubly.
            if (this.epochCurrent(epochAtSend)) {
                this.invalidateGroupMetadata(jid);
            }
            throw error;
        }
        if (!this.epochCurrent(epochAtSend)) {
            return;
        }
        this.invalidateGroupMetadata(jid);
        // HB-851 addendum 4: the empty string deletes on the wire,
        // so its emit states no description — carrying
        // description:'' read as "set to empty", not "deleted",
        // and disagreed with the undefined form of the same call.
        // HB-912 addendum 7: a set emit pairs the body with
        // the id issued above; a delete issues no id and
        // states none, so no stale pairing survives it.
        // HB-912 addendum 11: the delete emit stated only
        // the id — the merge read no field and host stores
        // kept the deleted body paired with its deletion
        // forever (the community mirror already states
        // description: null). The delete states the null
        // the merge (addendum 9) already applies.
        this.emitEvent('groups.update', {
            groups: [{ id, ...(description ? { description, descriptionId } : { description: null }) }]
        });
    }
    async participantsUpdate(jid, participants, action) {
        this.assertLive();
        let epochAtSend = this.metadataCacheEpoch;
        // HB-982 addendum 66: a total cap binds the whole call —
        // the per-stanza batching below had no total bound, so a
        // 10.240-entry list departed as ten queries in one call.
        // An absurd claimed length is refused before any
        // snapshot read, and the snapshot walk enforces the
        // total on unique validated participants under a
        // separate examined budget.
        // HB-1004 addendum 203: the length claim was read
        // outside any guard — a throwing length getter
        // escaped raw without a code. The read takes the
        // structured refusal.
        if (isArrayValue(participants)) {
            // fix2283 (HB-851 addendum 6): the same definitive
            // judgement as createGroup — a refused list
            // departs in no batch.
            if (hasDefinitiveFields(participants)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'participantsUpdate participants carried a definitive refusal field', {});
            }
            let claimedUpdateLength;
            try {
                claimedUpdateLength = participants.length;
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'participantsUpdate participants could not be read (an accessor threw)', {});
            }
            if (claimedUpdateLength > MAX_PARTICIPANTS_UPDATE_TOTAL * 16) {
                throw new errors_js_1.KernelError('service/invalid-request', `participantsUpdate accepts at most ${MAX_PARTICIPANTS_UPDATE_TOTAL} participants per call, got ${claimedUpdateLength}`, {
                    count: claimedUpdateLength,
                    max: MAX_PARTICIPANTS_UPDATE_TOTAL
                });
            }
        }
        // HB-1004 (+ add. 30): snapshot the caller's array once, at
        // the head. Validation used to run over the live array and
        // each batch was sliced from it after the previous batch's
        // await, so a mutation mid-flight sent unvalidated elements
        // (or silently dropped validated ones), and an element
        // getter could flip between validation and the wire.
        if (!isArrayValue(participants)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'participantsUpdate requires at least one participant', {});
        }
        const participantList = [];
        const seenUpdateParticipants = new Set();
        let examinedUpdateParticipants = 0;
        // HB-1004 addendum 203: the walk itself takes the
        // same guard — a throwing iterator or element
        // getter escaped raw without a code.
        try {
            for (const participant of participants) {
                examinedUpdateParticipants++;
                if (examinedUpdateParticipants > MAX_PARTICIPANTS_UPDATE_TOTAL * 16) {
                    throw new errors_js_1.KernelError('service/invalid-request', `participantsUpdate accepts at most ${MAX_PARTICIPANTS_UPDATE_TOTAL} participants per call, got ${examinedUpdateParticipants}`, {
                        count: examinedUpdateParticipants,
                        max: MAX_PARTICIPANTS_UPDATE_TOTAL
                    });
                }
                // HB-852 (+ add. 1): an element that is not a non-empty
                // string used to go out as a <participant> whose jid the
                // encoder dropped (or an empty jid verbatim); the guarded
                // response side then produced no outcome for it, so the
                // call resolved as if the participant had been processed —
                // and a batch of only such elements still emitted a
                // group-participants.update naming nobody. Validate the
                // whole list before any stanza is sent.
                // HB-851 addendum 3: whitespace-only is not a jid.
                // HB-1018 add. 14: whitespace anywhere in an identifier
                // names nobody either — it departed verbatim.
                if (!(0, iq_js_1.isCleanIdentifier)(participant)) {
                    throw new errors_js_1.KernelError('service/invalid-request', 'participantsUpdate participants must be non-empty string jids', {});
                }
                // HB-795 addendum 29: dedupe and the wire both
                // carry the canonical spelling — a
                // device-suffixed or leading-zero copy of a
                // listed participant is the same participant,
                // and a canonical answer then matches it.
                // HB-849 addendum 11: the spelling is also the
                // domain binding — a non-user address refuses
                // here, before any stanza is sent.
                const participantId = canonicalOutboundParticipant(participant, 'participantsUpdate');
                // HB-795 addendum 78: the request dedupe
                // folds the hosted class — one participant
                // listed plain and hosted departed twice
                // and spent the total cap on the twin. The
                // first stated form departs.
                if (seenUpdateParticipants.has((0, identity_js_1.userIdentityKeyOf)(participantId))) {
                    continue;
                }
                if (participantList.length >= MAX_PARTICIPANTS_UPDATE_TOTAL) {
                    throw new errors_js_1.KernelError('service/invalid-request', `participantsUpdate accepts at most ${MAX_PARTICIPANTS_UPDATE_TOTAL} participants per call, got ${participantList.length + 1}`, {
                        count: participantList.length + 1,
                        max: MAX_PARTICIPANTS_UPDATE_TOTAL
                    });
                }
                seenUpdateParticipants.add((0, identity_js_1.userIdentityKeyOf)(participantId));
                participantList.push(participantId);
            }
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'participantsUpdate participants could not be read (an accessor threw)', {});
        }
        if (participantList.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'participantsUpdate requires at least one participant', {});
        }
        // HB-795 add. 12: a participant listed twice was sent
        // twice and earned two outcome slots. Dedupe
        // first-wins after validation, before batching.
        const uniqueParticipantList = [...new Set(participantList)];
        // HB-954: the action was never guarded — it is used verbatim
        // as the stanza tag and as the response lookup key, so an
        // unrecorded string ('bogus', a typo) departed as a stanza
        // tag and resolved as if applied. Only the four recorded
        // actions may depart (the communityParticipantsUpdate shape).
        if (action !== 'add' && action !== 'remove' && action !== 'promote' && action !== 'demote') {
            throw new errors_js_1.KernelError('service/invalid-request', "participantsUpdate action must be 'add', 'remove', 'promote' or 'demote'", {});
        }
        // HB-871: the per-batch emit below carries the normalized id
        // (see updateSubject) — the wire and the cache use that form.
        const id = normalizeGroupId(jid);
        // One stanza carries at most MAX_PARTICIPANTS participants: send
        // a larger list as successive stanzas, merge the outcomes, and
        // emit one update per batch that actually reached the server, so
        // no requested participant is silently dropped.
        const outcomes = [];
        try {
            for (let offset = 0; offset < uniqueParticipantList.length; offset += MAX_PARTICIPANTS) {
                const batch = uniqueParticipantList.slice(offset, offset + MAX_PARTICIPANTS);
                // HB-631 addendum 24: re-pin before each batch
                // query — a dispose -> start cycle landing
                // between batches moved the head pin, so the
                // later batches departed into the new
                // lifecycle while their emits and the final
                // invalidation stayed gated on the old epoch
                // and the landed batches published nothing
                // there (the settingUpdate addendum 20 shape).
                epochAtSend = this.metadataCacheEpoch;
                const result = await this.groupQuery(jid, 'set', [
                    {
                        tag: action,
                        attrs: {},
                        content: batch.map((participant) => ({ tag: 'participant', attrs: { jid: participant } }))
                    }
                ]);
                // HB-609 addendum 61: the first <action> container
                // used to decide the verdict — an empty first
                // container shadowed the outcomes behind it and
                // the batch resolved as if nobody had been
                // processed. Candidates are merged in order
                // (addendum 70); a response with no container at
                // all keeps the invalid-response refusal.
                let batchOutcomes = [];
                let sawActionNode = false;
                // HB-609 addendum 70: candidates MERGE instead
                // of the first non-empty one deciding — a first
                // container stating one of three outcomes used
                // to shadow the second container's full answer,
                // and the missing-fill then reported the other
                // two as 'missing' failures the server never
                // stated. Outcomes accumulate across containers
                // (first outcome per requested identity wins);
                // the scan stops early only once every
                // requested participant is answered. The
                // requested/dedupe sets therefore live outside
                // the candidate loop.
                const requested = new Set(batch);
                const requestedBare = new Set(batch.filter((entry) => !entry.includes('@')));
                // HB-795 addendum 56: a hosted-form answer
                // (628111@hosted, 999@hosted.lid) for a plain-form
                // request of the same class and userpart read as
                // 'missing' — matching compares userpart + address
                // class, and the outcome still names the form the
                // host requested. The first requested form of a
                // class+userpart keys the cross-form slot; an exact
                // spelling match always wins first.
                const requestedByClass = new Map();
                for (const entry of batch) {
                    const kind = (0, identity_js_1.classifyAddress)(entry);
                    if (kind === 'user-pn' || kind === 'user-lid') {
                        const key = `${kind}:${entry.split('@')[0]}`;
                        if (!requestedByClass.has(key)) {
                            requestedByClass.set(key, entry);
                        }
                    }
                }
                const seenOutcomeJids = new Set();
                // HB-982 addendum 108: the candidate scan
                // counts every child examined — junk
                // children ahead of the action container
                // used to walk without bound.
                let candidatesExamined = 0;
                // HB-982 addendum 111: the outcome examined
                // budget spans every action container in
                // the response — it used to restart per
                // container, so junk multiplied across
                // containers without bound.
                let outcomesExamined = 0;
                for (const { tag: candidateTag, node } of (0, iq_js_1.iterateChildren)(result)) {
                    candidatesExamined += 1;
                    if (candidatesExamined > MAX_RESPONSE_CHILD_EXAMINE) {
                        break;
                    }
                    if (candidateTag !== action) {
                        continue;
                    }
                    sawActionNode = true;
                    // An entry without a jid names no participant, so it earns no
                    // outcome at all — reporting it with the default '200' would
                    // fabricate a success the server never stated.
                    // HB-982: the response side is capped like every sibling
                    // parser (parseGroupNode) — an anomalous response naming
                    // far more participants than were requested must not
                    // grow the outcomes or the emit without bound.
                    // HB-1007: an outcome naming a jid this batch never
                    // requested was accepted and, at status '200', emitted
                    // as applied. Only requested jids earn outcomes; a
                    // bare requested id matches its full-jid answer form.
                    // HB-1007 addendum 2: a bare requested id matched an
                    // answer on ANY domain ('6281@newsletter' was
                    // accepted and emitted applied), and conflicting
                    // duplicate outcomes for one jid were both kept.
                    // Bare answers count only on participant domains,
                    // and the first outcome per jid wins.
                    // HB-982 addendum 49: the outcome cap counts entries
                    // that pass the requested/dedupe filter — capping the
                    // raw scan first let 1024 unrequested entries shadow
                    // the one valid outcome behind them. A separate
                    // examined budget bounds the scan.
                    for (const { tag: entryTag, node: entry } of (0, iq_js_1.iterateChildren)(node)) {
                        // HB-982 addendum 108: junk-tag
                        // children spend the budget too —
                        // counting only participant entries
                        // let an unbounded junk prefix walk
                        // whole.
                        outcomesExamined += 1;
                        if (outcomesExamined > MAX_PARTICIPANT_EXAMINE || batchOutcomes.length >= MAX_PARTICIPANTS) {
                            break;
                        }
                        if (entryTag !== 'participant') {
                            continue;
                        }
                        // HB-852 addendum 4: identity resolves
                        // through the same chain as the roster
                        // (jid, then phone_number, then lid) —
                        // an outcome naming a participant only
                        // by phone_number earned no outcome
                        // here and the fill reported 'missing'
                        // for an explicit server rejection.
                        // The raw jid remains the fallback when
                        // the chain names nobody, so a
                        // non-canonical jid spelling still
                        // matches its requested participant.
                        // HB-1004 addendum 208 + HB-852
                        // addendum 6: the chain and the
                        // fallback resolve from one snapshot
                        // read, and every valid identity form
                        // the entry states is matched — a
                        // cross-form (PN<->LID) answer naming
                        // the requested participant only
                        // through its pairing field used to be
                        // dropped as 'missing'.
                        const identities = outcomeIdentitiesOf(entry);
                        if (identities.length === 0) {
                            continue;
                        }
                        // HB-795 addendum 29: matching keys on
                        // the canonical spelling — a
                        // device-suffixed or leading-zero answer
                        // names the requested participant, and
                        // two spellings of one answer earn one
                        // outcome. HB-852 addendum 6: the
                        // outcome names the requested form that
                        // matched, so the fill and the emit
                        // credit the participant the host asked
                        // about, in the form it asked.
                        let matchedRequested;
                        for (const identity of identities) {
                            if (requested.has(identity)) {
                                matchedRequested = identity;
                                break;
                            }
                        }
                        if (matchedRequested === undefined) {
                            for (const identity of identities) {
                                const kind = (0, identity_js_1.classifyAddress)(identity);
                                if (kind !== 'user-pn' && kind !== 'user-lid') {
                                    continue;
                                }
                                const crossForm = requestedByClass.get(`${kind}:${identity.split('@')[0]}`);
                                if (crossForm !== undefined) {
                                    matchedRequested = crossForm;
                                    break;
                                }
                                const bareUser = identity.split('@')[0];
                                if (requestedBare.has(bareUser)) {
                                    matchedRequested = bareUser;
                                    break;
                                }
                            }
                        }
                        if (matchedRequested === undefined) {
                            continue;
                        }
                        // HB-795 add. 26: one bare requested id
                        // answered in both address forms (PN and
                        // LID) earned two outcomes for one
                        // participant. The dedupe key is the
                        // matched requested identity.
                        const outcomeKey = `req:${matchedRequested}`;
                        if (seenOutcomeJids.has(outcomeKey)) {
                            continue;
                        }
                        const status = (0, exports.participantOutcomeStatus)(entry);
                        if (status === undefined) {
                            continue;
                        }
                        seenOutcomeJids.add(outcomeKey);
                        batchOutcomes.push({ jid: matchedRequested, status });
                    }
                    // HB-609 addendum 70: stop only when the
                    // merged outcomes answer every requested
                    // participant; a partial container yields
                    // to the candidates behind it.
                    if (seenOutcomeJids.size >= batch.length) {
                        break;
                    }
                }
                if (!sawActionNode) {
                    throw new errors_js_1.KernelError('groups/invalid-response', `participants update response carried no <${action}> node`, { action });
                }
                // HB-852 addendum 3: a requested participant the
                // response never named — or named only with a
                // malformed status, which earns no outcome above —
                // used to vanish from the result while the call
                // resolved as a partial success. Every requested
                // participant earns an explicit outcome; an
                // unanswered one is 'missing', a failure the host
                // can act on, never a fabricated '200'. The fill
                // runs after candidate selection so an empty first
                // container still yields to a fuller one behind it.
                const answeredJids = new Set(batchOutcomes.map((entry) => entry.jid));
                for (const participant of batch) {
                    if (!answeredJids.has(participant)) {
                        batchOutcomes.push({ jid: participant, status: 'missing' });
                    }
                }
                outcomes.push(...batchOutcomes);
                // HB-852 add. 1, layered with the element guard above
                // (mirroring HB-682 add. 1 on the inbound side): a batch
                // the server answered without naming any participant
                // changed nobody, so it earns no update event.
                // HB-852 add. 2: the event names only the participants
                // the server actually applied (status '200') — an
                // entry the server rejected (403/404/...) is recorded
                // in the outcomes, but naming it in the update would
                // claim a roster change that never happened, and the
                // event shape carries no status for a listener to
                // tell the difference. A batch where nothing was
                // applied earns no event at all, like the empty batch
                // of add. 1.
                const applied = batchOutcomes.filter((entry) => entry.status === '200');
                if (applied.length > 0 && this.epochCurrent(epochAtSend)) {
                    this.emitEvent('group-participants.update', {
                        id,
                        participants: applied.map((entry) => entry.jid),
                        action
                    });
                }
            }
        }
        catch (error) {
            // HB-866: the batches before the failure DID reach the
            // server (their events already went out), so the cached
            // metadata is stale the moment this throws — drop it, and
            // let the outcomes those batches earned ride the error's
            // context instead of vanishing with the throw.
            if (this.epochCurrent(epochAtSend)) {
                this.invalidateGroupMetadata(jid);
            }
            if (outcomes.length > 0 && isKernelError(error)) {
                throw new errors_js_1.KernelError((0, safe_render_js_1.safeErrorCode)(error) ?? 'groups/participants-update-failed', (0, errors_js_1.safeErrorMessage)(error), {
                    ...(0, safe_render_js_1.safeErrorContext)(error),
                    partialOutcomes: [...outcomes]
                });
            }
            if (outcomes.length > 0) {
                // HB-866 add. 1: a NON-KernelError failure (a raw
                // host/transport error the port passed through
                // verbatim) used to bypass the wrap above, so the
                // successful batches' outcomes vanished with the
                // raw rethrow. Wrap it with the same context, the
                // original message verbatim.
                throw new errors_js_1.KernelError('groups/participants-update-failed', (0, errors_js_1.safeErrorMessage)(error), {
                    partialOutcomes: [...outcomes]
                });
            }
            throw error;
        }
        if (this.epochCurrent(epochAtSend)) {
            this.invalidateGroupMetadata(jid);
        }
        return outcomes;
    }
    /**
     * HB-1081: the join-request surface. Notifications
     * already emit `group.join-request`, and this
     * service can switch joinApprovalMode on — but the
     * host had no way to list or answer the requests
     * that mode collects. The wire is the shared
     * membership_approval_requests /
     * membership_requests_action shape the community
     * surface already speaks; the parsers are the
     * shared ones above.
     */
    async requestParticipantsList(jid) {
        this.assertLive();
        if (!(0, iq_js_1.isCleanIdentifier)(jid)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'requestParticipantsList jid must be a non-empty string', {});
        }
        const result = await this.groupQuery(jid, 'get', [{ tag: 'membership_approval_requests', attrs: {} }]);
        // HB-609 addendum 63: candidates merge in order
        // (first copy of a request wins) — an empty first
        // container used to shadow the records behind it
        // (the community list shape).
        let records = [];
        // HB-795 addendum 85: the cross-container merge
        // completes per attribute, like the parser's own
        // within-container dedupe (addendum 68) — a sparse
        // record in the first container used to swallow
        // the rich copy in the second whole. The key
        // folds the hosted class (addendum 79), so the
        // same requester stated in either spelling
        // completes one record; the first stated jid
        // form stays.
        const seenRecords = new Map();
        let sawRequests = false;
        let sawCleanParse = false;
        let firstError;
        let candidatesExamined = 0;
        const examinedBudget = { remaining: MAX_PARTICIPANT_EXAMINE };
        for (const { tag: candidateTag, node } of (0, iq_js_1.iterateChildren)(result)) {
            candidatesExamined += 1;
            if (candidatesExamined > MAX_PARTICIPANT_EXAMINE) {
                break;
            }
            examinedBudget.remaining -= 1;
            if (examinedBudget.remaining < 0) {
                break;
            }
            if (candidateTag !== 'membership_approval_requests') {
                continue;
            }
            sawRequests = true;
            try {
                for (const record of (0, exports.parseApprovalRequestRecords)(node, examinedBudget)) {
                    const recordKey = record['jid'] !== undefined ? `jid:${(0, identity_js_1.userIdentityKeyOf)(record['jid'])}` : JSON.stringify(record);
                    const existingRecord = seenRecords.get(recordKey);
                    if (existingRecord !== undefined) {
                        for (const [name, value] of Object.entries(record)) {
                            if (existingRecord[name] === undefined) {
                                existingRecord[name] = value;
                            }
                        }
                        continue;
                    }
                    // HB-795 addendum 135 (fix1858): a new
                    // record past the cap is skipped, not a
                    // stop — a later duplicate still completes
                    // its sparse first copy.
                    if (records.length >= exports.MAX_APPROVAL_REQUESTS) {
                        continue;
                    }
                    seenRecords.set(recordKey, record);
                    records.push(record);
                }
                sawCleanParse = true;
            }
            catch (error) {
                firstError ??= error;
                continue;
            }
            // HB-795 addendum 135 (fix1858): no cap break
            // between containers either — duplicates in a
            // later container still complete, bounded by
            // the shared examined budget.
        }
        if (!sawRequests) {
            throw new errors_js_1.KernelError('groups/invalid-response', 'approval requests response carried no membership_approval_requests node', {});
        }
        if (!sawCleanParse && firstError !== undefined) {
            throw firstError;
        }
        return records;
    }
    async requestParticipantsUpdate(jid, participants, action) {
        this.assertLive();
        const epochAtSend = this.metadataCacheEpoch;
        if (!(0, iq_js_1.isCleanIdentifier)(jid)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'requestParticipantsUpdate jid must be a non-empty string', {});
        }
        if (action !== 'approve' && action !== 'reject') {
            throw new errors_js_1.KernelError('service/invalid-request', "requestParticipantsUpdate action must be 'approve' or 'reject'", {});
        }
        // The participant list takes the participantsUpdate
        // boundary: snapshot once, clean identifiers only,
        // canonical spellings, deduped — one stanza carries
        // at most MAX_PARTICIPANTS, so a longer list refuses
        // instead of departing whole.
        if (!isArrayValue(participants)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'requestParticipantsUpdate requires at least one participant', {});
        }
        // fix2335 (HB-851 addendum 8): a participants array
        // carrying a definitive refusal field beside lawful
        // jids states the list was not issued — the approve
        // roster must not be driven by it, so it refuses
        // before any query departs (the fix2283 judgement).
        if (hasDefinitiveFields(participants)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'requestParticipantsUpdate participants carried a definitive refusal field', {});
        }
        const participantList = [];
        const seenParticipants = new Set();
        let examinedParticipants = 0;
        try {
            for (const participant of participants) {
                examinedParticipants += 1;
                if (examinedParticipants > MAX_PARTICIPANTS * 16) {
                    throw new errors_js_1.KernelError('service/invalid-request', `requestParticipantsUpdate accepts at most ${MAX_PARTICIPANTS} participants per call`, {});
                }
                if (!(0, iq_js_1.isCleanIdentifier)(participant)) {
                    throw new errors_js_1.KernelError('service/invalid-request', 'requestParticipantsUpdate participants must be non-empty string jids', {});
                }
                const participantId = canonicalOutboundParticipant(participant, 'requestParticipantsUpdate');
                // HB-795 addendum 78: the same hosted-class
                // fold as participantsUpdate.
                if (seenParticipants.has((0, identity_js_1.userIdentityKeyOf)(participantId))) {
                    continue;
                }
                if (participantList.length >= MAX_PARTICIPANTS) {
                    throw new errors_js_1.KernelError('service/invalid-request', `requestParticipantsUpdate accepts at most ${MAX_PARTICIPANTS} participants per call`, {});
                }
                seenParticipants.add((0, identity_js_1.userIdentityKeyOf)(participantId));
                participantList.push(participantId);
            }
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'requestParticipantsUpdate participants could not be read (an accessor threw)', {});
        }
        if (participantList.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'requestParticipantsUpdate requires at least one participant', {});
        }
        const id = normalizeGroupId(jid);
        let outcomes;
        try {
            const result = await this.groupQuery(jid, 'set', [
                {
                    tag: 'membership_requests_action',
                    attrs: {},
                    content: [
                        {
                            tag: action,
                            attrs: {},
                            content: participantList.map((participant) => ({ tag: 'participant', attrs: { jid: participant } }))
                        }
                    ]
                }
            ]);
            // HB-609 addendum 70: candidates merge (first
            // outcome per jid wins), stopping once every
            // requested participant is answered (the
            // community update shape).
            outcomes = [];
            let sawActionNode = false;
            let candidatesExamined = 0;
            const examinedBudget = { remaining: MAX_PARTICIPANT_EXAMINE };
            for (const { tag: wrapperTag, node: wrapper } of (0, iq_js_1.iterateChildren)(result)) {
                candidatesExamined += 1;
                examinedBudget.remaining -= 1;
                if (candidatesExamined > MAX_PARTICIPANT_EXAMINE || examinedBudget.remaining < 0) {
                    break;
                }
                if (wrapperTag !== 'membership_requests_action') {
                    continue;
                }
                for (const { tag: actionTag, node: actionNode } of (0, iq_js_1.iterateChildren)(wrapper)) {
                    candidatesExamined += 1;
                    examinedBudget.remaining -= 1;
                    if (candidatesExamined > MAX_PARTICIPANT_EXAMINE || examinedBudget.remaining < 0) {
                        break;
                    }
                    if (actionTag !== action) {
                        continue;
                    }
                    sawActionNode = true;
                    for (const outcome of (0, exports.parseParticipantOutcomes)(actionNode, 'requestParticipantsUpdate', participantList, 'groups/invalid-response', examinedBudget)) {
                        if (!outcomes.some((entry) => entry.jid === outcome.jid)) {
                            outcomes.push(outcome);
                        }
                    }
                    if (outcomes.length >= participantList.length) {
                        break;
                    }
                }
                if (outcomes.length >= participantList.length || candidatesExamined > MAX_PARTICIPANT_EXAMINE) {
                    break;
                }
            }
            if (!sawActionNode) {
                outcomes = (0, exports.parseParticipantOutcomes)(undefined, 'requestParticipantsUpdate', participantList, 'groups/invalid-response');
            }
            outcomes = (0, exports.fillMissingOutcomes)(outcomes, participantList);
        }
        catch (error) {
            // The write may already be applied on the server
            // (response lost after apply) — drop the cached
            // metadata before the error propagates, like
            // participantsUpdate.
            if (this.epochCurrent(epochAtSend)) {
                this.invalidateGroupMetadata(jid);
            }
            throw error;
        }
        // HB-1081: an approved request changes the roster
        // the cache serves; announce the applied subset on
        // the participants event (a rejection changes no
        // roster, so it earns no event).
        const applied = outcomes.filter((entry) => entry.status === '200');
        if (action === 'approve' && applied.length > 0 && this.epochCurrent(epochAtSend)) {
            this.emitEvent('group-participants.update', {
                id,
                participants: applied.map((entry) => entry.jid),
                action
            });
        }
        if (this.epochCurrent(epochAtSend)) {
            this.invalidateGroupMetadata(jid);
        }
        return outcomes;
    }
    async revokeInviteV4(groupJid, invitedJid) {
        this.assertLive();
        if (!(0, iq_js_1.isCleanIdentifier)(groupJid)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'revokeInviteV4 groupJid must be a non-empty string', {});
        }
        if (!(0, iq_js_1.isCleanIdentifier)(invitedJid)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'revokeInviteV4 invitedJid must be a non-empty string', {});
        }
        // HB-795 addendum 32: the invited jid binds to its
        // canonical user spelling — a device or
        // leading-zero spelling revoked nobody the
        // canonical roster names (the community shape).
        const invited = canonicalOutboundParticipant(invitedJid, 'revokeInviteV4');
        await this.groupQuery(groupJid, 'set', [
            { tag: 'revoke', attrs: {}, content: [{ tag: 'participant', attrs: { jid: invited } }] }
        ]);
        return true;
    }
    async acceptInviteV4(key, inviteMessage) {
        this.assertLive();
        if (!isRecordValue(key)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'acceptInviteV4 requires an invite message key', {});
        }
        if (!isRecordValue(inviteMessage)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'acceptInviteV4 requires an invite message', {});
        }
        // HB-729 addendum 21: refuse keys outside the
        // recorded sets up front (the community shape).
        rejectUnknownOptionKeys(key, GROUP_INVITE_KEY_KEYS, 'acceptInviteV4 key');
        rejectUnknownOptionKeys(inviteMessage, GROUP_INVITE_MESSAGE_KEYS, 'acceptInviteV4 inviteMessage');
        // HB-1004 add. 16: snapshot every field exactly
        // once, under a guard — a flipping or throwing
        // getter must not retarget the accept.
        let admin;
        let groupJid;
        let inviteCode;
        let inviteExpiration;
        try {
            admin = key.chat;
            groupJid = inviteMessage.groupJid;
            inviteCode = inviteMessage.inviteCode;
            inviteExpiration = inviteMessage.inviteExpiration;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'acceptInviteV4 key/inviteMessage could not be read', {});
        }
        if (!(0, iq_js_1.isCleanIdentifier)(admin)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'acceptInviteV4 key.chat must be a non-empty string', {});
        }
        // HB-795 addendum 32: the admin is a user address
        // in canonical spelling — a group address riding
        // as the inviting admin names nobody.
        const adminJid = canonicalOutboundParticipant(admin, 'acceptInviteV4');
        if (!(0, iq_js_1.isCleanIdentifier)(groupJid)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'acceptInviteV4 inviteMessage.groupJid must be a non-empty string', {});
        }
        this.assertInviteCode(inviteCode);
        // HB-1005: only a non-negative safe integer within
        // the shared epoch ceiling is a stamp.
        if (inviteExpiration !== undefined &&
            (typeof inviteExpiration !== 'number' ||
                !Number.isSafeInteger(inviteExpiration) ||
                inviteExpiration < 0 ||
                inviteExpiration > MAX_EPOCH_SECONDS)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'acceptInviteV4 inviteExpiration must be a non-negative safe integer within the epoch ceiling when present', {});
        }
        const result = await this.groupQuery(groupJid, 'set', [
            {
                tag: 'accept',
                attrs: {
                    code: inviteCode,
                    ...(inviteExpiration !== undefined ? { expiration: String(inviteExpiration) } : {}),
                    admin: adminJid
                }
            }
        ]);
        const from = nonBlankId((0, iq_js_1.attrOf)(result, 'from'));
        if (!from) {
            throw new errors_js_1.KernelError('groups/invalid-response', 'accept invite response carried no sender jid', {});
        }
        // HB-1007 addendum 6: the answer's sender is the
        // joined group — it must normalize to the very
        // group the invite named.
        let joinedFrom;
        try {
            joinedFrom = normalizeGroupId(from, 'groups/invalid-response');
        }
        catch {
            joinedFrom = undefined;
        }
        if (joinedFrom === undefined || joinedFrom !== normalizeGroupId(groupJid)) {
            throw new errors_js_1.KernelError('groups/invalid-response', 'accept invite response sender does not name the invited group; the join may already have taken effect on the server', { inviteCode, recovery: 'fetchAllParticipating' });
        }
        return joinedFrom;
    }
    async inviteCode(jid) {
        this.assertLive();
        const result = await this.groupQuery(jid, 'get', [{ tag: 'invite', attrs: {} }]);
        const code = inviteCodeOf(result);
        if (!code) {
            throw new errors_js_1.KernelError('groups/invalid-response', 'invite response carried no code', {});
        }
        return code;
    }
    async revokeInviteCode(jid) {
        this.assertLive();
        // HB-661 addendum 1: the rotation is server-side —
        // the old code dies and a new one is issued — but
        // the write used to emit nothing, so a host holding
        // the old code from the invite notification kept
        // composing links from a revoked code forever.
        // Announce the rotation on the notification's own
        // shape, like every sibling own-write mutator.
        const id = normalizeGroupId(jid);
        const epochAtSend = this.metadataCacheEpoch;
        let code;
        try {
            const result = await this.groupQuery(jid, 'set', [{ tag: 'invite', attrs: {} }]);
            code = inviteCodeOf(result);
        }
        catch (error) {
            // HB-661 addendum 1: the write may already be
            // applied on the server (response lost after
            // apply), so the code a host holds may already
            // be revoked — state the staleness (the
            // notification's revoked form) before the
            // error propagates, the HB-865 addendum 1
            // discipline.
            if (this.epochCurrent(epochAtSend)) {
                this.invalidateGroupMetadata(jid);
                this.emitEvent('groups.update', { groups: [{ id, inviteCode: null }] });
            }
            throw error;
        }
        if (!code) {
            // The set was answered, so the rotation may
            // stand server-side with its code unreadable —
            // the same staleness signal as the lost
            // response above.
            if (this.epochCurrent(epochAtSend)) {
                this.invalidateGroupMetadata(jid);
                this.emitEvent('groups.update', { groups: [{ id, inviteCode: null }] });
            }
            throw new errors_js_1.KernelError('groups/invalid-response', 'revoke invite response carried no code', {});
        }
        if (this.epochCurrent(epochAtSend)) {
            this.invalidateGroupMetadata(jid);
            this.emitEvent('groups.update', { groups: [{ id, inviteCode: code }] });
        }
        return code;
    }
    /**
     * HB-939: the invite code rides as a stanza attribute — a
     * non-string code used to be dropped by the encoder in
     * silence, so the invite departed with no code at all and the
     * caller learned about it only as a server error or timeout.
     * Refuse a non-string or empty code at the boundary of every
     * invite method, before any query is sent (the HB-765 guard
     * shape, mirroring the HB-849 choke-point discipline).
     */
    assertInviteCode(code) {
        // HB-851 addendum 3: a whitespace-only code names no invite.
        // HB-1018 add. 14: whitespace anywhere in the code neither.
        // HB-939 addendum 1: a code outside the recorded
        // charset ('a/b', 'a?x#y') departed verbatim — it
        // names no invite the server issued.
        if (!(0, iq_js_1.isCleanIdentifier)(code) || !INVITE_CODE_PATTERN.test(code)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'an invite code must be a non-empty string in the recorded invite-code charset', {});
        }
    }
    async acceptInvite(code) {
        this.assertLive();
        this.assertInviteCode(code);
        const result = await this.groupServerQuery('set', [{ tag: 'invite', attrs: { code } }]);
        // HB-609 addendum 61: the first <group> child used to
        // decide the verdict — a jid-less first child shadowed
        // the joined group behind it and the consumed invite
        // took the recovery error. Candidates are tried in
        // order until one names a group (the addendum 58
        // shape).
        // HB-1007 addendum 5: a non-blank jid is not a group — a
        // newsletter/user/bare-domain answer used to be returned
        // as the joined group. Bind it through normalizeGroupId;
        // a refusal takes the same recovery error as a missing jid.
        let joined;
        // HB-982 addendum 98: the candidate scan counts every
        // child examined, like the metadata scan.
        let candidatesExamined = 0;
        for (const { tag: candidateTag, node: candidate } of (0, iq_js_1.iterateChildren)(result)) {
            candidatesExamined += 1;
            if (candidatesExamined > MAX_RESPONSE_CHILD_EXAMINE) {
                break;
            }
            if (candidateTag !== 'group') {
                continue;
            }
            // fix2395 (HB-851 addendum 9): a candidate
            // carrying a definitive refusal field stated
            // no join landed — it is skipped like an
            // unrecorded candidate, and the recovery
            // error below answers when none remains.
            if (hasDefinitiveFields(candidate)) {
                continue;
            }
            const rawJoined = nonBlankId((0, iq_js_1.attrOf)(candidate, 'jid'));
            if (rawJoined === undefined) {
                continue;
            }
            try {
                joined = normalizeGroupId(rawJoined, 'groups/invalid-response');
                break;
            }
            catch {
                joined = undefined;
            }
        }
        if (!joined) {
            // HB-883: the invite was already consumed by the query
            // above, so on the server this account has joined — a
            // bare parse error would leave the host unable to name
            // the group it now belongs to. The error carries the
            // spent invite code and the recovery route (reconcile
            // via fetchAllParticipating against the pre-join set)
            // instead of empty context.
            throw new errors_js_1.KernelError('groups/invalid-response', 'accept invite response carried no group jid; the join may already have taken effect on the server', { inviteCode: code, recovery: 'fetchAllParticipating' });
        }
        return joined;
    }
    async acceptInviteWithStatus(code) {
        this.assertLive();
        this.assertInviteCode(code);
        const result = await this.groupServerQuery('set', [{ tag: 'invite', attrs: { code } }]);
        // HB-609 addendum 61: candidates are tried in order
        // until one yields a usable verdict (the addendum 58
        // shape) — a jid-less or malformed first <group> used
        // to shadow the joined group behind it. A jid-less
        // candidate still states the joined verdict, so it is
        // kept as the fallback while later candidates are
        // tried for the jid.
        // HB-1007 addendum 5: bind a present jid to the group
        // domain — a newsletter/user answer is a malformed
        // success, like the blank jid of HB-1018 add. 14.
        // HB-1018 add. 14: a present-but-blank jid is a malformed
        // success, not an absent one — it states no verdict and
        // never returns ' ' as fact.
        let joinedWithoutJid = false;
        // HB-982 addendum 98: both candidate scans count every
        // child examined, like the metadata scan.
        let joinedExamined = 0;
        for (const { tag: candidateTag, node: candidate } of (0, iq_js_1.iterateChildren)(result)) {
            joinedExamined += 1;
            if (joinedExamined > MAX_RESPONSE_CHILD_EXAMINE) {
                break;
            }
            if (candidateTag !== 'group') {
                continue;
            }
            // fix2395: a definitive candidate states no
            // joined verdict, with or without a jid.
            if (hasDefinitiveFields(candidate)) {
                continue;
            }
            // HB-914 addendum 8: attrOf mapped a present
            // jid="" to absent, so the candidate took the
            // jid-less fallback and resolved 'joined'
            // without a jid — a present-but-empty jid is
            // a malformed success (HB-1018 add. 14), not
            // an absent one. Only a truly absent jid
            // states the fallback verdict.
            const jidAttr = rawStringAttr(candidate, 'jid');
            if (!jidAttr.present) {
                joinedWithoutJid = true;
                continue;
            }
            let jid = jidAttr.value !== undefined ? nonBlankId(jidAttr.value) : undefined;
            if (jid !== undefined) {
                try {
                    jid = normalizeGroupId(jid, 'groups/invalid-response');
                }
                catch {
                    jid = undefined;
                }
            }
            if (jid !== undefined) {
                return { status: 'joined', jid };
            }
        }
        if (joinedWithoutJid) {
            return { status: 'joined' };
        }
        let pendingWithoutJid = false;
        let pendingExamined = 0;
        for (const { tag: candidateTag, node: candidate } of (0, iq_js_1.iterateChildren)(result)) {
            pendingExamined += 1;
            if (pendingExamined > MAX_RESPONSE_CHILD_EXAMINE) {
                break;
            }
            if (candidateTag !== 'membership_approval_request') {
                continue;
            }
            // fix2395: a definitive approval candidate
            // states no pending verdict either.
            if (hasDefinitiveFields(candidate)) {
                continue;
            }
            // HB-914 addendum 8: same present-vs-absent
            // read as the joined branch above — jid=""
            // is malformed, not a jid-less pending verdict.
            const jidAttr = rawStringAttr(candidate, 'jid');
            if (!jidAttr.present) {
                pendingWithoutJid = true;
                continue;
            }
            // HB-1007 addendum 5: same group-domain binding as the
            // joined branch above.
            let jid = jidAttr.value !== undefined ? nonBlankId(jidAttr.value) : undefined;
            if (jid !== undefined) {
                try {
                    jid = normalizeGroupId(jid, 'groups/invalid-response');
                }
                catch {
                    jid = undefined;
                }
            }
            if (jid !== undefined) {
                return { status: 'pending', jid };
            }
        }
        if (pendingWithoutJid) {
            return { status: 'pending' };
        }
        // HB-921: the invite was already consumed by the query above
        // (the HB-883 mechanism), so a malformed response leaves the
        // caller not knowing whether the join took effect, is
        // pending, or failed — carry the spent code and the recovery
        // route in the error context, exactly as acceptInvite does.
        throw new errors_js_1.KernelError('groups/invalid-response', 'accept invite response carried neither a group nor an approval request node', { inviteCode: code, recovery: 'fetchAllParticipating' });
    }
    async getInviteInfo(code) {
        this.assertLive();
        const epochAtSend = this.metadataCacheEpoch;
        this.assertInviteCode(code);
        const result = await this.groupServerQuery('get', [{ tag: 'invite', attrs: { code } }]);
        const metadata = parseMetadataResponse(result);
        // HB-865 addendum 6: a fresh invite-info read is
        // newer than the cache entry for the same id —
        // invalidate it like the community read does
        // (addendum 5), so the next metadata read refetches
        // instead of serving the pre-invite subject.
        if (this.epochCurrent(epochAtSend)) {
            this.invalidateGroupMetadata(metadata.id);
        }
        return metadata;
    }
    async settingUpdate(jid, setting) {
        this.assertLive();
        // HB-729: a wrong-typed truthy/falsy value used to coerce into the
        // opposite wire value ('false' -> announcement, 0 -> unlocked).
        // Refuse it at the boundary instead of sending a command that
        // contradicts the caller's intent.
        if (!isRecordValue(setting)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'group settingUpdate requires a setting object', {});
        }
        // HB-729 addendum 12: an unrecognised key (a typo'd
        // 'announc') used to be ignored while the recognised keys
        // applied and the call resolved as a full success — the
        // host believed the typo'd setting had changed too.
        // Refuse unknown keys up front, before any query (the
        // chatModify addendum 11 judgement).
        let settingKeys;
        try {
            settingKeys = Object.keys(setting);
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'group settingUpdate setting could not be read', {});
        }
        for (const key of settingKeys) {
            if (key !== 'announce' && key !== 'restrict' && key !== 'memberAddMode') {
                throw new errors_js_1.KernelError('service/invalid-request', `group settingUpdate received an unrecognised setting key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`, { key: (0, safe_render_js_1.sliceWellFormed)(key, 512) });
            }
        }
        // HB-1004 add. 16: snapshot each field exactly once.
        // Validation, the empty check, the wire tag and the emit
        // used to re-read the caller's object, so a getter flipping
        // after validation reversed the command (announce false
        // departed as 'announcement') and emitted the flipped value.
        // HB-1004 addendum 123: a throwing setting getter is the
        // structured invalid-request verdict, never a raw escape.
        let announce;
        let restrict;
        let memberAddMode;
        try {
            announce = setting.announce;
            restrict = setting.restrict;
            memberAddMode = setting.memberAddMode;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'group settingUpdate setting could not be read', {});
        }
        if (announce !== undefined && typeof announce !== 'boolean') {
            throw new errors_js_1.KernelError('service/invalid-request', 'group settingUpdate announce must be a boolean when present', {});
        }
        if (restrict !== undefined && typeof restrict !== 'boolean') {
            throw new errors_js_1.KernelError('service/invalid-request', 'group settingUpdate restrict must be a boolean when present', {});
        }
        // HB-751 add. 2: the setting used to have no memberAddMode key
        // at all, so a caller passing one alongside a valid setting got
        // a partial application with no signal — the announcement went
        // out, the member-add mode was silently dropped. Accept the
        // key with the same validation and wire shape as the dedicated
        // memberAddMode method below.
        if (memberAddMode !== undefined && memberAddMode !== 'admin' && memberAddMode !== 'all_member') {
            throw new errors_js_1.KernelError('service/invalid-request', "group settingUpdate memberAddMode must be 'admin' or 'all_member' when present", {});
        }
        // HB-729 add. 4: an empty setting (or one whose keys are all
        // undefined) used to resolve as a success while sending
        // nothing; refuse it like chatModify refuses an empty mod.
        if (announce === undefined && restrict === undefined && memberAddMode === undefined) {
            throw new errors_js_1.KernelError('service/invalid-request', 'group settingUpdate requires at least one defined setting', {});
        }
        // HB-871: the emit below carries the normalized id (see
        // updateSubject) — the wire and the cache use that form.
        const id = normalizeGroupId(jid);
        // HB-865 (+ add. 2): the two settings ride two separate
        // queries, and a write the server confirmed stays applied
        // even when the OTHER query fails afterwards. The applied
        // subset is therefore invalidated + emitted from the finally
        // block: a half-applied settingUpdate no longer leaves a
        // stale cache and a silent bus behind, and the caller can
        // tell "nothing applied" (no event) from "half applied"
        // (an event naming only the applied key).
        const applied = {};
        let attempted = false;
        // HB-631 addendum 20: the epoch was pinned once at
        // the head — a dispose -> start cycle landing
        // between the queries moved the epoch, so the later
        // query departed and landed in the NEW lifecycle
        // while the finally stayed gated on the old epoch
        // and published nothing there. Re-pin before each
        // query: the publish gate judges the lifecycle the
        // last query actually departed in. A single query
        // resolving across the cycle still publishes
        // nothing (addendum 9) — no re-pin happens after it.
        let epochAtSend = this.metadataCacheEpoch;
        try {
            if (announce !== undefined) {
                attempted = true;
                epochAtSend = this.metadataCacheEpoch;
                await this.groupQuery(jid, 'set', [{ tag: announce ? 'announcement' : 'not_announcement', attrs: {} }]);
                applied.announce = announce;
            }
            if (restrict !== undefined) {
                attempted = true;
                epochAtSend = this.metadataCacheEpoch;
                await this.groupQuery(jid, 'set', [{ tag: restrict ? 'locked' : 'unlocked', attrs: {} }]);
                applied.restrict = restrict;
            }
            if (memberAddMode !== undefined) {
                attempted = true;
                epochAtSend = this.metadataCacheEpoch;
                await this.groupQuery(jid, 'set', [
                    {
                        tag: 'member_add_mode',
                        attrs: {},
                        content: memberAddMode === 'all_member' ? 'all_member_add' : 'admin_add'
                    }
                ]);
                applied.memberAddMode = memberAddMode;
            }
        }
        finally {
            if (attempted && this.epochCurrent(epochAtSend)) {
                this.invalidateGroupMetadata(jid);
            }
            if (this.epochCurrent(epochAtSend) &&
                (applied.announce !== undefined || applied.restrict !== undefined || applied.memberAddMode !== undefined)) {
                this.emitEvent('groups.update', {
                    groups: [
                        {
                            id,
                            ...(applied.announce !== undefined ? { announce: applied.announce } : {}),
                            ...(applied.restrict !== undefined ? { restrict: applied.restrict } : {}),
                            ...(applied.memberAddMode !== undefined ? { memberAddMode: applied.memberAddMode } : {})
                        }
                    ]
                });
            }
        }
    }
    async toggleEphemeral(jid, durationSeconds) {
        this.assertLive();
        // HB-727: sanitizeInt used to collapse every invalid input to 0,
        // which silently DISABLED disappearing messages (NaN, negatives,
        // Infinity and wrong-typed values all sent [not_ephemeral]), and
        // an unbounded value produced an expiration of ~285,000 years.
        // Like the HB-707 mute guard, refuse invalid input at the
        // boundary instead: 0 (disable) up to the 90-day server maximum.
        if (typeof durationSeconds !== 'number' ||
            !Number.isSafeInteger(durationSeconds) ||
            durationSeconds < 0 ||
            durationSeconds > MAX_EPHEMERAL_DURATION_SECONDS) {
            throw new errors_js_1.KernelError('service/invalid-request', `toggleEphemeral durationSeconds must be a safe integer between 0 and ${MAX_EPHEMERAL_DURATION_SECONDS}`, {});
        }
        const duration = durationSeconds;
        const epochAtSend = this.metadataCacheEpoch;
        const child = duration > 0 ? { tag: 'ephemeral', attrs: { expiration: String(duration) } } : { tag: 'not_ephemeral', attrs: {} };
        // HB-871: the emit below carries the normalized id (see
        // updateSubject) — the wire and the cache use that form.
        const id = normalizeGroupId(jid);
        try {
            await this.groupQuery(jid, 'set', [child]);
        }
        catch (error) {
            // HB-865 add. 1: the write may already be applied on the
            // server (response lost after apply) — drop the cached
            // metadata before the error propagates.
            if (this.epochCurrent(epochAtSend)) {
                this.invalidateGroupMetadata(jid);
            }
            throw error;
        }
        if (this.epochCurrent(epochAtSend)) {
            this.invalidateGroupMetadata(jid);
            this.emitEvent('groups.update', { groups: [{ id, ephemeralDuration: duration }] });
        }
    }
    async joinApprovalMode(jid, on) {
        this.assertLive();
        // HB-729: a truthy non-boolean ('false') used to send state "on".
        if (typeof on !== 'boolean') {
            throw new errors_js_1.KernelError('service/invalid-request', 'joinApprovalMode on must be a boolean', {});
        }
        // HB-871: the emit below carries the normalized id (see
        // updateSubject) — the wire and the cache use that form.
        const id = normalizeGroupId(jid);
        const epochAtSend = this.metadataCacheEpoch;
        try {
            await this.groupQuery(jid, 'set', [
                {
                    tag: 'membership_approval_mode',
                    attrs: {},
                    content: [{ tag: 'group_join', attrs: { state: on ? 'on' : 'off' } }]
                }
            ]);
        }
        catch (error) {
            // HB-865 add. 1: the write may already be applied on the
            // server (response lost after apply) — drop the cached
            // metadata before the error propagates.
            if (this.epochCurrent(epochAtSend)) {
                this.invalidateGroupMetadata(jid);
            }
            throw error;
        }
        if (this.epochCurrent(epochAtSend)) {
            this.invalidateGroupMetadata(jid);
            this.emitEvent('groups.update', { groups: [{ id, joinApprovalMode: on }] });
        }
    }
    async memberAddMode(jid, mode) {
        this.assertLive();
        // HB-729: any unrecorded mode used to fall through to 'admin_add'.
        if (mode !== 'admin' && mode !== 'all_member') {
            throw new errors_js_1.KernelError('service/invalid-request', "memberAddMode mode must be 'admin' or 'all_member'", {});
        }
        // HB-871: the emit below carries the normalized id (see
        // updateSubject) — the wire and the cache use that form.
        const id = normalizeGroupId(jid);
        const epochAtSend = this.metadataCacheEpoch;
        try {
            await this.groupQuery(jid, 'set', [
                { tag: 'member_add_mode', attrs: {}, content: mode === 'all_member' ? 'all_member_add' : 'admin_add' }
            ]);
        }
        catch (error) {
            // HB-865 add. 1: the write may already be applied on the
            // server (response lost after apply) — drop the cached
            // metadata before the error propagates.
            if (this.epochCurrent(epochAtSend)) {
                this.invalidateGroupMetadata(jid);
            }
            throw error;
        }
        if (this.epochCurrent(epochAtSend)) {
            this.invalidateGroupMetadata(jid);
            this.emitEvent('groups.update', { groups: [{ id, memberAddMode: mode }] });
        }
    }
    async fetchAllParticipating() {
        this.assertLive();
        // HB-795 add. 1: snapshot the fetch tickets as the bulk
        // query is sent. A ticket already in this snapshot belongs
        // to a single fetch that started before the query, so the
        // bulk result is newer than it; a ticket created after the
        // snapshot belongs to a fetch that started after the query
        // was sent and reflects server state at least as new, so
        // the bulk pass must not delete it (see the loop below).
        const ticketsAtSend = new Map(this.metadataFetchTicket);
        // HB-795 add. 2: snapshot the cache write sequences alongside
        // the tickets. A single fetch that starts after the bulk query
        // was sent can resolve first with newer data; its cache write
        // moves this key's sequence, so the bulk pass arriving later
        // can tell its record is older and must not overwrite the
        // fresher entry (see the loop below).
        const seqAtSend = new Map(this.metadataCacheSeq);
        // HB-795 addendum 45: the epoch rides the snapshot —
        // a tombstone pruned (or a dispose) between send and
        // arrival returns keys to "no sequence", and the
        // epoch is what tells that apart from a snapshot
        // that also read none.
        // HB-795 addendum 47: the per-key prune marks ride
        // it too — a prune between send and arrival stales
        // only its own key, where the epoch move staled
        // every record the cache did not hold.
        const prunedAtSend = new Map(this.metadataPrunedSeq);
        const epochAtSend = this.metadataCacheEpoch;
        const result = await this.iq.queryIq({
            to: iq_js_1.GROUP_SERVER_JID,
            xmlns: 'w:g2',
            type: 'get',
            child: {
                tag: 'participating',
                attrs: {},
                content: [
                    { tag: 'participants', attrs: {} },
                    { tag: 'description', attrs: {} }
                ]
            }
        });
        return this.applyParticipatingResult(result, { ticketsAtSend, seqAtSend, prunedAtSend, epochAtSend });
    }
    /**
     * HB-1035 addendum 35: apply one participating result
     * to the cache and the bus — the shared tail of the
     * explicit fetch above and of a core participating
     * result the dirty-mark answer fetched (subscribed
     * through SessionPort.onParticipatingSync). The
     * snapshots pin the freshness guards to the moment
     * the producing query was sent; a core result
     * snapshots at ingest, which the core dispatches
     * synchronously on the fetch's resolution.
     */
    applyParticipatingResult(result, snapshots) {
        const { ticketsAtSend, seqAtSend, prunedAtSend, epochAtSend } = snapshots;
        // fix2147/fix2180 (HB-520 addenda 4/5): the result
        // node (or its content array) carrying a definitive
        // refusal beside a lawful container is not a
        // participating answer on either ingest path.
        if (nodeOrContentHasDefinitiveFields(result)) {
            throw new errors_js_1.KernelError('groups/invalid-response', 'participating response carried a definitive refusal beside its groups node', {});
        }
        // HB-609 addendum 61: the first <groups> container
        // used to decide the verdict — an empty first
        // container shadowed the participating list behind
        // it and the call resolved with {}. Candidates are
        // merged in order (addendum 115) until a complete
        // one ends the answer; a candidate that parses
        // nothing wrote no cache entry and retired no ticket,
        // so trying the next one is side-effect free.
        let data = {};
        // HB-795 addendum 54: completeness of the bulk scan —
        // absence from a COMPLETE participating answer proves
        // the membership ended, so cached keys it does not
        // name are evicted below; a scan any budget cut
        // short proves nothing about the groups behind the
        // cut and evicts nothing.
        let bulkComplete = true;
        let bulkPresentIds = new Set();
        // HB-795 add. 6: records the seq guard below proves stale are
        // kept out of the bulk emit as well as the cache — a host
        // merging the emit into its store must not regress a newer
        // value it already applied from a notification.
        let staleIds = new Set();
        // HB-897 addendum 13: records whose roster a
        // budget truncated are kept out of the bulk
        // emit too — the cache already refuses them
        // (addendum 8), but the emit published the
        // partial roster whole, so a host applying
        // it replaced a complete roster with
        // participants: [] beside size: 2. The
        // return value keeps the record (the
        // caller's own answer); the next read
        // refetches it whole.
        let truncatedIds = new Set();
        let sawGroupsNode = false;
        // HB-609 addendum 115: the first container won as
        // soon as it parsed one group, even when a budget
        // had truncated its scan — the fuller container
        // behind it was discarded and the call resolved
        // with a partial list. Candidates now merge with
        // id dedupe until a complete container ends the
        // answer; the dedupe set, the parsed cap, and the
        // participant budget therefore span the candidate
        // loop. Completeness is the last scanned
        // candidate's: a complete container proves the
        // merged answer whole (absence eviction stays
        // conservative — the merged present set only ever
        // names more ids than that container alone).
        const seenIds = new Set();
        // HB-795 addendum 68: per-id roster-truncation memory,
        // so a duplicate copy completing a sparse first copy
        // re-caches only when the combined roster is whole.
        const rosterTruncatedById = new Map();
        let participantBudget = MAX_TOTAL_PARTICIPANTS;
        // HB-982 addendum 213 (fix1824): the examined budget
        // spans every candidate container — it used to reset
        // per container, so N junk containers forced
        // N x (MAX_PARTICIPATING_EXAMINE + 1) reads in one
        // answer while every other budget was already shared.
        let groupsExamined = 0;
        let groupsParsed = 0;
        let sawGroupElement = false;
        let lastCandidateComplete = false;
        let candidateScanTruncated = false;
        // HB-982 addendum 108: the candidate scan counts
        // every child examined — junk children ahead of
        // the container used to walk without bound.
        let candidatesExamined = 0;
        for (const { tag: candidateTag, node: groupsNode } of (0, iq_js_1.iterateChildren)(result)) {
            candidatesExamined += 1;
            if (candidatesExamined > MAX_RESPONSE_CHILD_EXAMINE) {
                candidateScanTruncated = true;
                break;
            }
            if (candidateTag !== 'groups') {
                continue;
            }
            // fix2180 (HB-520 addendum 5): a container (or
            // its content array) carrying a definitive
            // refusal beside an empty listing read as a
            // complete empty answer — mass eviction plus
            // a remove per cached group. A refused
            // container is no container at all: it does
            // not mark the answer seen, a lawful
            // container behind it still wins, and with
            // none the invalid-response verdict below
            // speaks with the cache untouched.
            if (nodeOrContentHasDefinitiveFields(groupsNode)) {
                continue;
            }
            sawGroupsNode = true;
            // HB-795 add. 7: a duplicated id inside one bulk response
            // used to stale itself — the first copy's cache write moved
            // the sequence, so the second copy read as stale, was
            // filtered from the emit, yet still won the return value:
            // return, cache and emit gave three answers. The first
            // copy of an id wins everywhere; later duplicates are
            // skipped before they can touch any of the three.
            // HB-795 addendum 68: "wins" is per field — a later
            // duplicate completes only the fields the first copy
            // left unstated, never overwriting a stated one, so
            // return, cache and emit still give one answer.
            // HB-982 addendum 10: one total participant budget for the
            // whole bulk pass (return + cache copy + emit copy).
            // HB-982 addendum 49: the group cap counts successfully
            // parsed groups — capping the raw scan first let 2048
            // malformed entries shadow a valid group behind them. A
            // separate examined budget bounds the scan.
            let candidateComplete = true;
            for (const { tag: groupTag, node: groupNode } of (0, iq_js_1.iterateChildren)(groupsNode)) {
                // HB-982 addendum 108: junk-tag children
                // spend the budget too.
                groupsExamined += 1;
                if (groupsExamined > MAX_PARTICIPATING_EXAMINE) {
                    // HB-795 addendum 54: the scan stopped
                    // before the container ended — absence
                    // from this answer proves nothing.
                    candidateComplete = false;
                    break;
                }
                // HB-795 addendum 136 (fix1860): the parsed cap
                // no longer breaks the scan — it stops only
                // new ids (judged after the duplicate check
                // below), so a rich duplicate behind a full
                // listing still completes its sparse first
                // copy under the examined budget.
                if (groupTag !== 'group') {
                    continue;
                }
                sawGroupElement = true;
                try {
                    const rawId = (0, iq_js_1.attrOf)(groupNode, 'id');
                    if (!rawId) {
                        continue;
                    }
                    const { metadata: meta, rosterTruncated } = (0, exports.parseGroupNodeWithTruncation)(groupNode, participantBudget, rawId);
                    // HB-1004 addendum 105: the dedup key must be the
                    // PARSED id — a getter-backed attrs.id answering one
                    // id to the pre-check and another to the parse let a
                    // duplicate through under the second id.
                    // HB-795 addendum 68: a duplicate copy is no
                    // longer skipped before parsing — it completes
                    // the fields the first copy left unstated
                    // (first stated per field wins), so a sparse
                    // first copy cannot shadow the rich copy's
                    // subject/creator/roster. The completion spends
                    // the shared budget only on roster it actually
                    // adds, and a stale first copy (its record
                    // already replaced by the fresher cache answer)
                    // completes nothing.
                    if (seenIds.has(meta.id)) {
                        const existing = data[meta.id];
                        if (existing !== undefined && !staleIds.has(meta.id)) {
                            const completion = completeGroupMetadataFrom(existing, meta, {
                                targetTruncated: rosterTruncatedById.get(meta.id) === true,
                                sourceTruncated: rosterTruncated
                            });
                            participantBudget -= completion.addedParticipants;
                            // HB-897 addendum 20 (fix1736): a
                            // whole duplicate roster recovers
                            // the combined verdict — the
                            // first copy's truncation no
                            // longer shadows a roster the
                            // same response stated whole.
                            const combinedTruncated = (rosterTruncatedById.get(meta.id) === true && !completion.rosterWhole) ||
                                (completion.addedParticipants > 0 && rosterTruncated);
                            rosterTruncatedById.set(meta.id, combinedTruncated);
                            // HB-897 addendum 19 (fix1693): the
                            // duplicate completion syncs the emit
                            // withholding with the combined verdict
                            // — a completion that turned the record
                            // truncated published its partial roster
                            // in the emit while the cache kept the
                            // first copy, so return, emit and cache
                            // gave three answers (mirrors the
                            // community bulk pass).
                            if (combinedTruncated) {
                                truncatedIds.add(meta.id);
                                // The first copy may already sit in
                                // the cache as a complete record —
                                // the combined verdict says the
                                // roster is partial, so the cached
                                // copy must not keep answering as
                                // whole; the next read refetches.
                                this.invalidateGroupMetadata(meta.id);
                            }
                            else {
                                truncatedIds.delete(meta.id);
                                this.cacheMetadata((0, exports.copyGroupMetadata)(existing));
                            }
                        }
                        continue;
                    }
                    if (groupsParsed >= MAX_PARTICIPATING_GROUPS) {
                        // A new id past the cap: the listing is
                        // truncated (absence proves nothing),
                        // but the scan continues for duplicates.
                        candidateComplete = false;
                        continue;
                    }
                    groupsParsed += 1;
                    seenIds.add(meta.id);
                    rosterTruncatedById.set(meta.id, rosterTruncated);
                    data[meta.id] = meta;
                    // HB-795: this bulk result is newer than a single
                    // fetch that was already in flight when the bulk
                    // query was sent, so that fetch must not overwrite
                    // it when it resolves — retire its ticket. A ticket
                    // created after the query was sent (HB-795 add. 1)
                    // belongs to the newer fetch and is left alone: it
                    // keeps its right to write the cache when it
                    // resolves.
                    const sentTicket = ticketsAtSend.get(meta.id);
                    if (sentTicket !== undefined && this.metadataFetchTicket.get(meta.id) === sentTicket) {
                        this.metadataFetchTicket.delete(meta.id);
                    }
                    // HB-795 add. 2: the bulk record is only as new as the
                    // query that produced it. When a newer single fetch —
                    // or a groups.update merge (HB-912), or an
                    // invalidation — moved this key's write sequence after
                    // the bulk query was sent, the bulk record is older
                    // than the cached entry and must not overwrite it.
                    // HB-795 add. 6: the emit below must skip it too —
                    // carrying the stale record to hosts regressed the
                    // newer value in any host store merging the emit.
                    // HB-795 addendum 33: the return value must not
                    // carry it either — the stale record used to stay
                    // in `data` after the guard proved it stale, so
                    // return, cache and emit gave two answers. The
                    // return carries the fresher cached copy, or no
                    // record when the cache holds none.
                    if (this.metadataCacheEpoch !== epochAtSend ||
                        this.metadataCacheSeq.get(meta.id) !== seqAtSend.get(meta.id) ||
                        this.metadataPrunedSeq.get(meta.id) !== prunedAtSend.get(meta.id)) {
                        staleIds.add(meta.id);
                        const fresh = this.metadataCache.get(meta.id);
                        if (fresh !== undefined) {
                            data[meta.id] = (0, exports.copyGroupMetadata)(fresh);
                        }
                        else {
                            delete data[meta.id];
                        }
                        continue;
                    }
                    // HB-609 addendum 115: the participant
                    // budget is spent only by a record that
                    // passed the stale guard — a stale record
                    // used to consume the shared budget before
                    // the guard proved it stale, starving the
                    // live records behind it.
                    participantBudget -= meta.participants.length;
                    // HB-794: the cache holds a copy, not the object handed
                    // back to the caller and emitted on the bus.
                    // HB-897 addenda 6/8: a record whose roster
                    // any budget truncated — the shared storage
                    // cap, or the examined budget a junk prefix
                    // spent before the participants — is not
                    // cached as a complete roster; the next
                    // single read refetches it whole instead of
                    // serving the truncated record forever.
                    if (!rosterTruncated) {
                        this.cacheMetadata((0, exports.copyGroupMetadata)(meta));
                    }
                    else {
                        truncatedIds.add(meta.id);
                    }
                }
                catch {
                    // One malformed group node must not kill the whole fetch.
                    continue;
                }
            }
            bulkPresentIds = seenIds;
            lastCandidateComplete = candidateComplete;
            if (candidateComplete && groupsParsed > 0) {
                // A complete container ends the answer:
                // the merged records stand whole.
                break;
            }
        }
        bulkComplete = !candidateScanTruncated && lastCandidateComplete;
        if (!sawGroupsNode) {
            throw new errors_js_1.KernelError('groups/invalid-response', 'participating response carried no groups node', {});
        }
        // HB-795 addendum 70 (fix1237): group elements were
        // seen but not one record parsed — no participating
        // list is proven, so the empty success (and the
        // absence eviction it would drive over an empty
        // present set) is refused. A container with no
        // group elements stays the lawful empty answer.
        if (sawGroupElement && groupsParsed === 0) {
            throw new errors_js_1.KernelError('groups/invalid-response', 'participating response carried group records but none could be parsed', {});
        }
        // HB-795 addendum 54: a complete bulk answer that
        // does not name a cached group proves this account
        // no longer participates in it — the return value
        // already says so, and the cache must not keep
        // serving the pre-leave metadata as a second,
        // contradictory answer. Evict every absent cached
        // key through the invalidation path (sequence bump
        // + ticket retirement), honouring the same
        // freshness snapshot as the record guard above: a
        // key a newer single fetch, merge or invalidation
        // touched after this query was sent keeps its
        // fresher state, and a key whose single fetch is
        // still in flight from after the send is left to
        // that fetch. A truncated scan evicts nothing.
        if (bulkComplete && this.metadataCacheEpoch === epochAtSend) {
            for (const key of [...this.metadataCache.keys()]) {
                if (bulkPresentIds.has(key)) {
                    continue;
                }
                if (this.metadataCacheSeq.get(key) !== seqAtSend.get(key) ||
                    this.metadataPrunedSeq.get(key) !== prunedAtSend.get(key)) {
                    continue;
                }
                const currentTicket = this.metadataFetchTicket.get(key);
                if (currentTicket !== undefined && currentTicket !== ticketsAtSend.get(key)) {
                    continue;
                }
                this.invalidateGroupMetadata(key);
                // HB-795 addendum 69: the eviction was
                // silent on the bus — the emit below
                // names only records present, so a
                // bus-following host kept the departed
                // group forever. Name the departure
                // with the recorded leave announcement
                // (group-participants.update remove,
                // the leaveGroup pattern), under the
                // same freshness snapshot as the
                // eviction itself.
                this.emitEvent('group-participants.update', { id: key, action: 'remove' });
            }
        }
        // HB-1004 add. 49: emit copies so a listener cannot poison
        // the records this caller receives (the cache already holds
        // its own copies).
        // HB-631 addendum 34 (fix1671): the final emit takes the
        // eviction half's epoch gate — a fetch sent before
        // dispose and resolving after dispose->start filtered
        // every record stale and returned empty, yet still
        // published that empty update into the new lifecycle,
        // where a merging host read it as the current state.
        // A dead generation's resolution returns its data
        // without publishing.
        if (this.epochCurrent(epochAtSend)) {
            this.emitEvent('groups.update', {
                groups: Object.values(data)
                    .filter((meta) => !staleIds.has(meta.id) && !truncatedIds.has(meta.id))
                    .map(exports.copyGroupMetadata)
            });
        }
        return data;
    }
}
exports.GroupsService = GroupsService;
//# sourceMappingURL=groups.js.map