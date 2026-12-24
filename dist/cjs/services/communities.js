"use strict";
// Community domain service.
//
// Wire facts (namespace, stanza shapes, response layout) follow the
// recorded protocol facts for the 'w:g2' namespace. Communities ride
// the same namespace as groups but answer with a <community> payload
// node and a few community-only child tags (linked_parent,
// sub_groups, community_join), so the parsing and error policy mirror
// the group service: a response without the expected payload node is
// a structured error, and per-participant outcomes are read from the
// response stanza — a participant the server marks with an error
// attribute keeps that status, never a fabricated '200'.
Object.defineProperty(exports, "__esModule", { value: true });
exports.CommunitiesService = exports.parseCommunityNode = void 0;
const node_crypto_1 = require("node:crypto");
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const groups_js_1 = require("./groups.js");
const iq_js_1 = require("./iq.js");
/**
 * HB-1004 addendum 207: shape probes on host values
 * (Array.isArray, instanceof, a callable's bind) throw
 * raw on revoked proxies — the probe itself escaped
 * instead of the site's structured refusal. A value
 * that cannot answer its own shape is simply not that
 * shape; false here lets every site's structured
 * verdict speak (mirrors the group service).
 */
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
// fix2147/fix2180/fix2230 (batch 3.1.5):
// a record, node or array carrying acknowledged:false or
// a non-empty error field beside otherwise lawful
// material is the sender's definitive refusal of that
// material (the batch 3.1.4 predicate) — the refusal
// judges the material it rides on, which must never read
// as a lawful answer. Only those definitive fields
// judge; an empty error (undefined/null/false/''/0/[])
// states nothing, and a throwing getter proves nothing.
// fix2333/fix2334 (batch 3.1.6) extend the same judgement
// to constructor material and outbound participant lists;
// a callable slot carrying the field is judged like any
// other material.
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
const MAX_PARTICIPANTS = 1024;
/** HB-982 addendum 41: roster entries examined per community parse (mirrors groups) — the participant cap counts valid unique participants. HB-982 addendum 108: the budget counts every child examined, whatever its tag, in the node parse and the response/outcome scans below. */
const MAX_PARTICIPANT_EXAMINE = 8192;
/** HB-897 addendum 17 (fix1691): children the field-only scan examines after the participant budget is spent, so stated fields behind a junk prefix still settle before the record is judged complete (mirrors groups fix1558). */
const MAX_COMMUNITY_FIELD_SCAN_EXAMINE = 65_536;
/** HB-982 addendum 56: entries examined per bulk community pass — the community cap counts entries that pass validation. */
const MAX_COMMUNITY_EXAMINE = 16_384;
/** HB-982 addendum 40: longest display text (subject/description) surfaced or sent (mirrors groups). */
const MAX_DISPLAY_TEXT_LENGTH = 4096;
/** HB-939 addendum 1: the recorded invite-code charset (mirrors groups) — a code carrying '/', '?', '#' or '%' is not a code. */
const INVITE_CODE_PATTERN = /^[A-Za-z0-9_-]+$/;
/**
 * HB-1018 addendum 99: the display-text alphabet the
 * group parser already enforces (addendum 96) — peer
 * display text refuses C0/DEL/C1 controls (tab/newline/
 * carriage-return stay legal formatting) and the bidi
 * embedding/override and isolate controls, inbound and
 * outbound alike.
 */
const DISPLAY_TEXT_FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
/** HB-982 addendum 10: one total participant budget per bulk pass (mirrors groups). */
const MAX_TOTAL_PARTICIPANTS = 65_536;
/** Cap on communities taken from one participating result (invariant A: every collection is bounded). */
const MAX_COMMUNITIES = 2048;
/** HB-795 addendum 60: cap on community ids remembered as seen, so a complete bulk answer can evict the absent ones (invariant A: every collection is bounded). */
const MAX_SEEN_COMMUNITY_IDS = MAX_COMMUNITIES * 4;
/** Longest disappearing-message duration the server offers (90 days), mirroring the group guard. */
const MAX_EPHEMERAL_DURATION_SECONDS = 7_776_000;
/**
 * HB-914 addendum 2: roster identity fields are domain-bound
 * (mirrors the group parser) — a participant id, owner,
 * phone_number or lid outside its address domain is not
 * surfaced, and only the recorded participant admin values are.
 */
const RECORDED_PARTICIPANT_ADMIN = new Set(['admin', 'superadmin']);
/**
 * HB-914 addendum 10: the recorded bot-product closed set
 * (mirrors groups) — a community participant's
 * `bot_product` attribute outside this set is not a
 * recorded value and is not surfaced.
 */
const GROUP_BOT_PRODUCT_SET = new Set(groups_js_1.GROUP_BOT_PRODUCTS);
// HB-849 addendum 9: the domain check alone let a
// device-suffixed or leading-zero spelling surface verbatim
// as a ghost owner/phone/lid no canonical lookup could
// match (the group parser gained the canonical check in
// addendum 6). A roster identity field carries a decimal
// userpart in canonical spelling, device-stripped; a
// non-canonical value is omitted.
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
    // HB-849 addendum 20 (mirrors groups): the bare form
    // takes the shared phone-format alphabet — letters
    // mined digits into a fabricated PN here while the
    // field gate beside it refused the spaced form the
    // identity source accepts, splitting one person
    // into two slots.
    return (0, iq_js_1.barePhonePnAddressOf)(value);
};
const lidAddressOf = (value) => canonicalUserAddressOf(value, ['user-lid']);
/**
 * HB-1078: an attribution username form (mirrors
 * groups) — a username carrying an '@' must name a
 * user domain in canonical spelling; a bare username
 * keeps its clean-identifier text.
 */
const usernameFieldOf = (value) => {
    if (!(0, iq_js_1.isCleanIdentifier)(value)) {
        return undefined;
    }
    return value.includes('@') ? userAddressOf(value) : value;
};
/**
 * HB-914 addendum 8 (mirrors groups): attrOf maps a
 * present-but-empty attribute to undefined, so sites where
 * presence itself carries meaning read the raw slot: absent
 * stays absent, while a present empty or non-string value —
 * or an unreadable attrs map — is present-but-malformed,
 * never absent.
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
/** HB-1078: one attribution triple off a wire node (mirrors groups, HB-849 addendum 16 guard included). */
const attributionOf = (node, authorAttr, pnAttr, usernameAttr) => {
    const author = userAddressOf((0, iq_js_1.attrOf)(node, authorAttr));
    const pnCandidate = pnAddressOf((0, iq_js_1.attrOf)(node, pnAttr));
    // HB-849 addendum 30: the author's class comes from
    // classifyAddress, not the '@lid' suffix — a hosted-LID
    // author read as PN lost its legitimate PN pairing
    // (mirrors groups).
    const authorPn = pnCandidate !== undefined && author !== undefined && (0, identity_js_1.classifyAddress)(author) === 'user-pn' && pnCandidate.split('@')[0] !== author.split('@')[0]
        ? undefined
        : pnCandidate;
    const authorUsername = usernameFieldOf((0, iq_js_1.attrOf)(node, usernameAttr));
    return {
        ...(author !== undefined ? { author } : {}),
        ...(authorPn !== undefined ? { authorPn } : {}),
        ...(authorUsername !== undefined ? { authorUsername } : {})
    };
};
const newDescriptionId = () => (0, node_crypto_1.randomBytes)(6).toString('hex');
const newKey = () => (0, node_crypto_1.randomBytes)(10).toString('hex');
/**
 * One normalization for community/group ids: a bare id keys as the
 * full @g.us jid everywhere (mirrors the group choke point). A
 * non-string id is refused here with a structured error instead of
 * surfacing later as a raw TypeError.
 */
const normalizeId = (id, errorCode = 'service/invalid-request') => {
    if (typeof id !== 'string') {
        throw new errors_js_1.KernelError(errorCode, 'a community id must be a string', {});
    }
    // HB-849 add. 4: a whitespace-only id or the bare server
    // address ('@g.us') used to pass through as ' @g.us' / the
    // server address itself, so the query departed there and
    // resolved, and the wire parser fabricated the same id into
    // metadata. An id with no userpart, no domain, or any
    // whitespace names no community.
    // HB-1018 addendum 24 / HB-982 addendum 17: control bytes and overlong ids neither (shared predicate).
    if (!(0, iq_js_1.isCleanIdentifier)(id) || id.startsWith('@') || id.endsWith('@')) {
        throw new errors_js_1.KernelError(errorCode, 'a community id must carry a non-empty userpart', {});
    }
    // HB-849 addendum 5: mirror of the group choke point — a
    // qualified id is exactly one '@' on the g.us domain; a
    // wrong-domain or multi-@ id departed verbatim and resolved.
    let userPart = id;
    if (id.includes('@')) {
        const parts = id.split('@');
        if (parts.length !== 2 || parts[1] !== 'g.us') {
            throw new errors_js_1.KernelError(errorCode, 'a community id must be a bare id or a @g.us jid', {});
        }
        userPart = parts[0];
    }
    // HB-849 addendum 7: the userpart's own shape was never
    // checked here (the group choke point gained this in
    // addendum 6) — a leading-zero spelling keyed a ghost
    // identity the canonical groups cache could never hit, a
    // device suffix named no community, and a non-digit
    // userpart departed verbatim and was fabricated back by
    // the wire parser. A community userpart is one or two
    // hyphen-joined decimal segments, each canonical.
    // HB-849 addendum 10: each segment also caps at 32
    // digits, mirroring the group choke point.
    // HB-849 addendum 34: a segment of exactly "0" names
    // no community either (the ghost group segment and
    // the dead creator segment) — each segment must
    // carry a non-zero leading digit.
    if (!/^[1-9][0-9]{0,31}(?:-[1-9][0-9]{0,31})?$/.test(userPart)) {
        throw new errors_js_1.KernelError(errorCode, 'a community id must carry a canonical decimal userpart', {});
    }
    return id.includes('@') ? id : `${id}@g.us`;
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
 * HB-1004 addendum 208 + HB-852 addenda 5/6 (mirrors
 * groups): the identity forms one outcome entry states.
 * Each identity attribute is read exactly once into a
 * snapshot, and the participant chain plus the raw-jid
 * fallback both resolve from that snapshot — the fallback
 * used to re-read attrs.jid, so a flipping getter
 * retargeted the outcome at a participant the first read
 * never named. This parser also gains the raw-jid fallback
 * the group outcome scan has: a leading-zero answer used
 * to earn no outcome here, and the fill reported 'missing'
 * for an explicit server verdict. Every valid form the
 * entry states is a match candidate, mirroring the
 * roster's identities list — a cross-form (PN<->LID) answer
 * naming the requested participant only through its
 * pairing field is matched, while a same-domain pairing
 * field naming a different userpart names someone else and
 * is omitted (HB-849 addendum 16, as in the roster).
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
    // HB-849 addendum 28: the field gate takes the raw
    // attribute, like the roster (addendum 20) and the
    // group outcome (addendum 27) — nonBlankId refused
    // the spaced bare form, so a LID answer pairing
    // through '+62 811-1111' lost its PN candidate and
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
 * HB-795 addendum 32: an outbound user address departs in
 * canonical spelling — a bare digit string keys as its
 * phone-number address, a device suffix and leading zeros
 * drop, and a non-user or non-digit address names nobody
 * in the slot. HB-849 addendum 11: the participant list
 * binds through this same choke point — the spelling
 * helper above only normalised, so a newsletter, group or
 * nonsense address departed as a participant and the call
 * resolved without an outcome for it.
 */
const canonicalOutboundUser = (value, what) => {
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        if (/^\d+$/.test(value)) {
            // HB-849 addendum 18: the bare branch skipped
            // the 32-digit cap the qualified branch below
            // enforces, so a 100-digit bare participant
            // departed while its qualified spelling was
            // refused. The stripped spelling takes the
            // same cap.
            const user = value.replace(/^0+(?=\d)/, '');
            if (/^(?:0|[1-9][0-9]{0,31})$/.test(user)) {
                return `${user}@s.whatsapp.net`;
            }
        }
        throw new errors_js_1.KernelError('service/invalid-request', `${what} must be a user jid`, {});
    }
    const kind = (0, identity_js_1.classifyAddress)(value);
    const user = /^\d+$/.test(parsed.user) ? parsed.user.replace(/^0+(?=\d)/, '') : parsed.user;
    if ((kind !== 'user-pn' && kind !== 'user-lid') || !/^(?:0|[1-9][0-9]{0,31})$/.test(user)) {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} must be a user jid`, {});
    }
    return `${user}@${parsed.server}`;
};
const assertNonEmptyString = (value, what) => {
    // HB-851 addendum 2: whitespace-only names nothing (subject,
    // jid, code alike) — it departed verbatim and resolved.
    // HB-982 addendum 40: overlong caller text is refused like
    // blank text — a 1.000.000-char subject departed verbatim.
    if (typeof value !== 'string' ||
        value.length > MAX_DISPLAY_TEXT_LENGTH ||
        value.trim().length === 0 ||
        (0, safe_render_js_1.hasLoneSurrogate)(value) ||
        DISPLAY_TEXT_FORBIDDEN.test(value)) {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} must be a non-empty string within the length cap`, {});
    }
    return value;
};
/**
 * HB-1018 add. 14: an identifier (jid, invite code) carrying
 * whitespace anywhere names nobody — the trim-only guard above
 * let '6281 @s.whatsapp.net' depart verbatim. Display text
 * (subjects) keeps the trim-empty guard; identifiers use this.
 */
/**
 * HB-729 addendum 21: refuse object keys outside the
 * recorded set up front (the group settingUpdate
 * addendum 12 judgement).
 */
const rejectUnknownKeys = (record, known, what) => {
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
const COMMUNITY_INVITE_KEY_KEYS = new Set(['chat', 'id', 'fromMe', 'participant']);
const COMMUNITY_INVITE_MESSAGE_KEYS = new Set(['groupJid', 'inviteCode', 'inviteExpiration']);
const assertNonBlankId = (value, what) => {
    if (!(0, iq_js_1.isCleanIdentifier)(value)) {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} must be a non-empty string`, {});
    }
    return value;
};
/** HB-939 addendum 1: an outbound invite code takes the recorded charset too — 'a/b' departed verbatim (mirrors groups). */
const assertInviteCode = (value, what) => {
    const code = assertNonBlankId(value, what);
    if (!INVITE_CODE_PATTERN.test(code)) {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} must be an invite code in the recorded charset`, {});
    }
    return code;
};
/**
 * Validate a participant list before any stanza is sent: an element
 * that is not a non-empty string would otherwise go out as a
 * <participant> whose jid the encoder drops, so the call would
 * resolve as if that member had been processed. An oversize list is
 * refused loudly — one stanza makes one change, so splitting it
 * would silently change the operation's meaning.
 */
const assertParticipants = (participants, what) => {
    if (!isArrayValue(participants)) {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} requires at least one participant`, {});
    }
    // fix2334 (HB-851 addendum 7): a participants array
    // carrying a definitive refusal field beside lawful
    // jids states the list was not issued — it refuses
    // before any query departs, on all three paths that
    // share this gate.
    if (hasDefinitiveFields(participants)) {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} participants carried a definitive refusal field`, {});
    }
    // HB-1004 add. 30: snapshot the elements once, before
    // validation — callers used to map the live array onto the
    // wire after this check, so an element getter valid here
    // could depart as an empty or retargeted jid.
    // HB-1004 addendum 74: snapshot with the cap enforced DURING
    // the walk — a Proxy whose length claims 1 while its
    // iterator yields 5_000 used to sail past the length gate
    // above and put 5_000 participants on one stanza.
    // HB-982 addendum 62: validation and dedupe run during the
    // walk and the cap counts unique validated participants —
    // capping the raw length first refused 1025 copies of one
    // participant although the call names one. A separate
    // examined budget keeps a lying iterator bounded, and an
    // absurd claimed length is refused before any element is
    // read (HB-982 addendum 9).
    // HB-1004 addendum 203: the length claim and the walk
    // below were read outside any guard — a throwing length
    // getter or iterator escaped raw without a code (the
    // lying-length facet was closed by addendum 74, the
    // throwing one was not). Both reads take the structured
    // refusal.
    let claimedLength;
    try {
        claimedLength = participants.length;
    }
    catch {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} participants could not be read (an accessor threw)`, {});
    }
    if (claimedLength > MAX_PARTICIPANTS * 64) {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} accepts at most ${MAX_PARTICIPANTS} participants per call, got ${claimedLength}`, { count: claimedLength, max: MAX_PARTICIPANTS });
    }
    const participantList = [];
    const seenParticipants = new Set();
    let examinedParticipants = 0;
    try {
        for (const participant of participants) {
            examinedParticipants++;
            if (examinedParticipants > MAX_PARTICIPANTS * 64) {
                throw new errors_js_1.KernelError('service/invalid-request', `${what} accepts at most ${MAX_PARTICIPANTS} participants per call, got more than ${MAX_PARTICIPANTS}`, { count: examinedParticipants, max: MAX_PARTICIPANTS });
            }
            // HB-851 addendum 2: whitespace-only is not a jid.
            // HB-1018 add. 14: whitespace anywhere in an identifier neither.
            if (!(0, iq_js_1.isCleanIdentifier)(participant)) {
                throw new errors_js_1.KernelError('service/invalid-request', `${what} participants must be non-empty string jids`, {});
            }
            // HB-795 addendum 29: dedupe and the wire both carry
            // the canonical spelling — a device-suffixed or
            // leading-zero copy of a listed participant is the
            // same participant, not a second one.
            // HB-849 addendum 11: the spelling is also the
            // domain binding — a non-user address refuses
            // here, before any stanza is sent.
            const participantId = canonicalOutboundUser(participant, `${what} participants`);
            // HB-795 addendum 78 (mirrors groups): the
            // request dedupe folds the hosted class —
            // one participant listed plain and hosted
            // departed twice. The first stated form
            // departs.
            if (seenParticipants.has((0, identity_js_1.userIdentityKeyOf)(participantId))) {
                continue;
            }
            if (participantList.length >= MAX_PARTICIPANTS) {
                throw new errors_js_1.KernelError('service/invalid-request', `${what} accepts at most ${MAX_PARTICIPANTS} participants per call, got more than ${MAX_PARTICIPANTS}`, { count: participantList.length + 1, max: MAX_PARTICIPANTS });
            }
            seenParticipants.add((0, identity_js_1.userIdentityKeyOf)(participantId));
            participantList.push(participantId);
        }
    }
    catch (error) {
        if (isKernelError(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('service/invalid-request', `${what} participants could not be read (an accessor threw)`, {});
    }
    if (participantList.length === 0) {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} requires at least one participant`, {});
    }
    // HB-795 add. 19: a participant listed twice departed
    // twice on the wire. The validated list dedupes
    // first-wins before any stanza is built.
    return participantList;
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
// HB-982 addendum 40: overlong display text counts as absent
// (mirrors groups).
// HB-1018 addendum 67: inbound lone-surrogate text counts
// as absent too.
// HB-1018 addendum 99: control/bidi-bearing display
// text counts as absent the same way (mirrors groups
// addendum 96) — a U+202E subject surfaced verbatim
// and spoofed the rendered name.
value !== undefined &&
    value.length <= MAX_DISPLAY_TEXT_LENGTH &&
    value.trim().length > 0 &&
    !(0, safe_render_js_1.hasLoneSurrogate)(value) &&
    !DISPLAY_TEXT_FORBIDDEN.test(value)
    ? value
    : undefined;
/**
 * Strict non-negative integer parse for server-supplied values that
 * are surfaced to the host as facts (mirrors the group parser): a
 * value that is not a finite non-negative number is rejected as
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
 * HB-897 addendum 5 (mirrors groups): epoch-second fields
 * share the tree's 2100-01-01 ceiling and a size beyond the
 * membership ceiling reads as unstated — a strict integer
 * outside the representable range is not a stated fact.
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
 * HB-1004 addendum 322: the examined budget an exported
 * parser receives is caller input — its remaining field
 * was read and written unguarded, so a throwing getter,
 * a hostile valueOf, or a throwing setter escaped raw
 * without a code, and a NaN budget never exhausted.
 * The budget is snapshotted once under a guard and
 * sanitised to a finite count (NaN is the exhausted
 * budget); the parse spends the snapshot, and each
 * spend writes through to the caller's object
 * best-effort (mirrors the group parser).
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
const firstUsableFieldChild = (node, tag, budget, judge) => {
    for (const entry of (0, iq_js_1.iterateChildren)(node)) {
        budget.remaining -= 1;
        if (budget.remaining < 0) {
            break;
        }
        // fix2459 (HB-795 addendum 164): an inner candidate
        // (description body) with a definitive refusal
        // beside its lawful material states nothing — it
        // skips like an unrecorded candidate, so a lawful
        // candidate behind it can still win (mirrors
        // groups, fix2458).
        if (entry.tag === tag && !hasDefinitiveFields(entry.node)) {
            // Pin the content once (mirrors groups): the
            // definitive judgement and the judge read the
            // same material, never two getter answers.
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
/** Parse one <community> node into metadata; throws a structured error when malformed. */
/**
 * fix1325 (HB-897 addendum 15): the community parse
 * reports whether the roster it read is truncated — an
 * examined budget ran out mid-walk, or unique
 * participants were seen past the storage cap — so the
 * bulk pass never publishes a partial roster as a
 * complete one (mirrors parseGroupNodeWithTruncation).
 */
const parseCommunityNodeWithTruncation = (community, participantBudget = MAX_PARTICIPANTS, pinnedId, 
// HB-982 addendum 111: a caller scanning several
// containers hands one examined budget through —
// each container used to restart its own.
examinedBudget) => {
    if (!community) {
        throw new errors_js_1.KernelError('communities/invalid-response', 'community response carried no community node', {});
    }
    // fix2230 (HB-795 addendum 153): a community node
    // (or its content array) carrying a definitive
    // refusal beside lawful metadata still minted
    // authoritative subject and roster from a reading
    // its sender declared failed (the group parser's
    // fix2183 judgement, mirrored).
    if (nodeOrContentHasDefinitiveFields(community)) {
        throw new errors_js_1.KernelError('communities/invalid-response', 'community node carried a definitive refusal beside its metadata', {});
    }
    // HB-1004 addendum 202: a caller that already pinned the
    // id (the bulk dedup pre-check) hands it in — re-reading
    // attrs.id here let a flipping getter answer one id to
    // the pre-check and another to the parse, so the record
    // keyed under the flipped id and shadowed its twin
    // (mirrors the group parser).
    const rawId = pinnedId ?? (0, iq_js_1.attrOf)(community, 'id');
    if (!rawId) {
        throw new errors_js_1.KernelError('communities/invalid-response', 'community node carried no id', {});
    }
    const id = normalizeId(rawId, 'communities/invalid-response');
    // HB-982 addendum 8: single pass (mirrors parseGroupNode) —
    // bounded participants plus every field node, instead of
    // a full rescan per childOf and a full filter before the slice.
    // HB-982 addendum 10: participantBudget shares a bulk total.
    // HB-609 addendum 63: the first node of a tag used to win
    // unconditionally — a blank description, a garbage
    // expiration, an unrecorded mode or addressing text, or
    // a wrong-domain linked parent shadowed the valid
    // candidate behind it (mirrors the group parser). Each
    // value field keeps the first candidate that passes its
    // own validation; presence tags keep their presence
    // reading, and a winning description body pairs only
    // with its own id.
    // HB-1004 addendum 313: Math.trunc ran the budget's
    // valueOf unguarded — a hostile budget object threw raw
    // out of the exported parser (mirrors groups). Only a
    // number budget is judged; NaN keeps its empty cap.
    if (typeof participantBudget !== 'number') {
        throw new errors_js_1.KernelError('communities/invalid-response', 'community participant budget must be a number', {});
    }
    const participantCap = Math.max(0, Math.min(MAX_PARTICIPANTS, Math.trunc(participantBudget) || 0));
    const seenTags = new Set();
    let descriptionWinner;
    let descriptionIdFallback;
    let memberAddWinner;
    let memberAddSeen = false;
    // HB-914 addendum 15: joinApprovalMode was presence-only —
    // a stated community_join state="off" (and any unrecorded
    // state) read as ON. A recorded state decides; bare
    // presence without a state keeps the presence reading; a
    // present-but-unrecorded state fabricates no ON (mirrors
    // groups).
    let joinApprovalWinner;
    let joinApprovalStateSeen = false;
    let joinApprovalExamined = 0;
    let ephemeralWinner;
    let linkedParentWinner;
    let addressingWinner;
    const fieldsSettled = () => seenTags.has('announcement') &&
        seenTags.has('locked') &&
        seenTags.has('membership_approval_mode') &&
        seenTags.has('parent') &&
        seenTags.has('default_sub_community') &&
        descriptionWinner !== undefined &&
        memberAddWinner !== undefined &&
        ephemeralWinner !== undefined &&
        linkedParentWinner !== undefined &&
        addressingWinner !== undefined;
    const participants = [];
    // HB-982 addendum 41: the cap counts valid UNIQUE participants
    // (mirrors groups) — raw counting let invalid/duplicate
    // entries spend the roster budget ahead of a valid one.
    // HB-795 addendum 44 / HB-897 addendum 6 (mirrors groups):
    // uniqueness is cross-form (every identity form an entry
    // carries keys one slot, later forms merge their fields),
    // and unique participants past the storage cap still
    // count toward the size fallback.
    // HB-795 addendum 77 (mirrors groups): both maps key
    // on the folded class+userpart identity key, never
    // the verbatim stated spelling.
    const seenIdentities = new Map();
    // HB-795 addendum 71 (mirrors groups): the PN/LID claims
    // each roster slot stands on, keyed by every identity
    // the slot is known under (counted-not-stored slots
    // included), for the cross-entry pairing-conflict
    // check at the match below.
    const slotClaims = new Map();
    let seenParticipantCount = 0;
    // HB-982 addendum 108: the examined budget counted only
    // participant children, so junk-tag children never spent
    // it — a node whose fields never settle (no parent, no
    // addressing mode) walked its whole content, however
    // long. Every child examined spends the budget now.
    // HB-982 addendum 149: one inner-scan budget for every
    // field candidate in this parse (see fieldChildrenNamed).
    examinedBudget = bindExaminedBudget(examinedBudget, 'communities/invalid-response');
    const fieldBudget = examinedBudget ?? { remaining: MAX_PARTICIPANT_EXAMINE };
    let childrenExamined = 0;
    // fix1325 (mirrors HB-897 addenda 8/14 in the group
    // parser): a walk an examined budget stopped read a
    // partial roster — unless the unique participants
    // already seen equal the stated size and every one
    // is stored, in which case the stop behind a
    // provably complete roster truncates nothing. The
    // stated size is pinned once here and reused by the
    // size floor below.
    const statedSize = strictGroupSize((0, iq_js_1.attrOf)(community, 'size'));
    const rosterProvablyComplete = () => statedSize !== undefined && seenParticipantCount === statedSize && participants.length === seenParticipantCount;
    let rosterTruncated = false;
    // HB-897 addendum 17 (fix1691): the budget stop
    // judged only the roster — fields stated behind
    // the stop point (announcement, member_add_mode)
    // were never read, yet a provably complete roster
    // in front of the junk marked the record complete
    // and the defaults (announce=false,
    // memberAddMode=admin) were published as the
    // community's stated settings; and the settled-
    // fields break below stopped without judging the
    // roster against the stated size at all. A budget
    // stop now continues as a bounded field-only scan
    // (participants no longer spend work): fields
    // behind the stop point settle, and only when the
    // field scan itself runs out of budget with fields
    // still unsettled does the stop truncate on field
    // grounds (mirrors the group parser, fix1558).
    let budgetSpent = false;
    let fieldScanExamined = 0;
    for (const { tag, node: entry } of (0, iq_js_1.iterateChildren)(community)) {
        // fix2230: a participant child carrying a
        // definitive refusal beside its identity is not
        // a roster member the sender stated.
        if (tag === 'participant' && nodeOrContentHasDefinitiveFields(entry)) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'community participant carried a definitive refusal beside its identity', {});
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
            if (fieldScanExamined > MAX_COMMUNITY_FIELD_SCAN_EXAMINE) {
                rosterTruncated = !(rosterProvablyComplete() && fieldsSettled());
                break;
            }
            if (tag === 'participant') {
                continue;
            }
        }
        if (tag !== 'participant') {
            // fix2459 (HB-795 addendum 164): a field child
            // (description, member_add_mode,
            // membership_approval_mode, ephemeral,
            // linked_parent, addressing_mode, a presence
            // tag) carrying a definitive refusal beside
            // its lawful setting states nothing — it skips
            // like an unrecorded child, so it neither
            // settles the field nor shadows a lawful
            // candidate behind it (mirrors groups,
            // fix2458).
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
                        // attribution rides with its body
                        // (mirrors groups).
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
                // community_join state decides; an unrecorded
                // state marks the statement present-but-
                // unrecorded without shadowing a recorded
                // state behind it. The inner scan spends its
                // own examined budget (mirrors groups).
                if (joinApprovalWinner === undefined) {
                    for (const { tag: joinTag, node: joinNode } of (0, iq_js_1.iterateChildren)(entry)) {
                        joinApprovalExamined += 1;
                        if (joinApprovalExamined > MAX_PARTICIPANT_EXAMINE) {
                            break;
                        }
                        if (joinTag !== 'community_join') {
                            continue;
                        }
                        // fix2459: a community_join carrying a
                        // definitive refusal beside its state
                        // states no state — it skips like an
                        // unrecorded inner node, leaving the
                        // outer child's presence reading and
                        // any lawful state behind it (mirrors
                        // groups, fix2458).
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
                    const parsed = strictNonNegativeInt((0, iq_js_1.attrOf)(entry, 'expiration'));
                    // HB-912 add. 3: above the 90-day server
                    // maximum is not a stated setting
                    // (mirrors the group parser cap).
                    if (parsed !== undefined && parsed <= MAX_EPHEMERAL_DURATION_SECONDS) {
                        ephemeralWinner = parsed;
                    }
                }
            }
            else if (tag === 'not_ephemeral') {
                // HB-897 addendum 12: the recorded off form
                // states duration 0 here too (mirrors the
                // group parser) — ignoring it read
                // ephemeral-off as unstated.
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
                    // HB-865 addendum 9: a community naming
                    // ITSELF as its parent states a relation
                    // that cannot exist — the self candidate
                    // used to win and settle the field,
                    // hiding the real parent behind it
                    // (mirrors the group parser). A self
                    // candidate states nothing; a later one
                    // may.
                    const raw = nonBlankId((0, iq_js_1.attrOf)(entry, 'jid'));
                    if (raw !== undefined) {
                        try {
                            const candidate = normalizeId(raw, 'communities/invalid-response');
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
            else if (tag === 'addressing_mode') {
                if (addressingWinner === undefined) {
                    // HB-954 addendum 2: only the recorded
                    // addressing texts state a mode.
                    const text = nonBlankId((0, iq_js_1.textOf)(entry));
                    if (text === 'lid' || text === 'pn') {
                        addressingWinner = text;
                    }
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
                // LID pairing as its own (mirrors groups).
                const idIsLid = (0, identity_js_1.classifyAddress)(participantId) === 'user-lid';
                // HB-849 addendum 16 (mirrors groups): an
                // identity field in the id's own domain
                // naming a different userpart is omitted;
                // a cross-domain field is the legitimate
                // PN<->LID pairing and stands.
                // HB-849 addendum 20 (mirrors groups): the
                // field gate takes the raw attribute —
                // nonBlankId refused the spaced bare form
                // the identity source accepts, so the
                // pairing field vanished and the person
                // rostered twice. pnAddressOf binds both
                // forms itself.
                const phoneCandidate = pnAddressOf((0, iq_js_1.attrOf)(entry, 'phone_number'));
                let phoneNumber = phoneCandidate !== undefined && !idIsLid && phoneCandidate.split('@')[0] !== idUser ? undefined : phoneCandidate;
                const lidCandidate = lidAddressOf(nonBlankId((0, iq_js_1.attrOf)(entry, 'lid')));
                let lid = lidCandidate !== undefined && idIsLid && lidCandidate.split('@')[0] !== idUser ? undefined : lidCandidate;
                const adminCandidate = nonBlankId((0, iq_js_1.attrOf)(entry, 'type'));
                const admin = adminCandidate !== undefined && RECORDED_PARTICIPANT_ADMIN.has(adminCandidate) ? adminCandidate : undefined;
                // HB-914 addendum 10: the community roster
                // never read bot_product, so a bot
                // participant's recorded product was dropped
                // here while the group roster surfaced it.
                // The closed-set read mirrors groups.
                const botCandidate = (0, iq_js_1.attrOf)(entry, 'bot_product');
                const botProduct = botCandidate !== undefined && GROUP_BOT_PRODUCT_SET.has(botCandidate) ? botCandidate : undefined;
                const identities = [participantId, phoneNumber, lid].filter((identity) => identity !== undefined);
                // HB-795 addendum 71 (mirrors groups): this
                // entry's pairing claims, one per identity
                // class. PN<->LID pairing is bijective per
                // account, so a same-class claim differing
                // from the matched slot's claim is a
                // contradiction between entries — not
                // evidence of one person.
                const entryPn = idIsLid ? phoneNumber?.split('@')[0] : idUser;
                const entryLid = idIsLid ? idUser : lid?.split('@')[0];
                // HB-795 addendum 77 (mirrors groups): the
                // dedupe keys fold the hosted class — one
                // person stated plain and hosted is one
                // roster slot, the first stated form its
                // id, the hosted copy a cross-form match
                // that completes it.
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
                            // Same person, contradictory
                            // pairing field: omit the field
                            // of the conflicting class and
                            // merge the rest.
                            if (pnConflict) {
                                phoneNumber = undefined;
                            }
                            if (lidConflict) {
                                lid = undefined;
                            }
                        }
                        else {
                            // A different person claiming the
                            // slot's pairing identity: the
                            // entry stands alone, the
                            // contradictory pairing field is
                            // omitted, the matched slot is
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
                    if (existing !== undefined) {
                        // HB-795 addendum 44 (mirrors groups):
                        // an exact same-id duplicate keeps the
                        // first copy's admin verdict (addendum
                        // 9); a cross-form match completes it.
                        if (existing.id !== participantId && existing.admin === undefined && admin !== undefined) {
                            existing.admin = admin;
                        }
                        if (existing.phoneNumber === undefined && phoneNumber !== undefined) {
                            existing.phoneNumber = phoneNumber;
                        }
                        if (existing.lid === undefined && lid !== undefined) {
                            existing.lid = lid;
                        }
                        // HB-914 addendum 10 (mirrors
                        // groups): only a cross-form match
                        // completes the bot verdict; an
                        // exact same-id duplicate keeps the
                        // first copy's verdict whole.
                        if (existing.id !== participantId && existing.botProduct === undefined && botProduct !== undefined) {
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
        // HB-897 addendum 6 (mirrors groups): the walk no
        // longer stops at the storage cap — unique
        // participants past it still feed the size fallback,
        // so the scan runs until the examined budget is
        // spent (the budget transition at the head of the
        // loop, HB-897 addendum 17).
    }
    // HB-897 addendum 17 (fix1691): a field scan that
    // reached the end of the children read every field
    // the node states — truncation then judges the
    // roster alone, against the stated size (the
    // addendum 14 proof, mirrored).
    if (budgetSpent && fieldScanExamined <= MAX_COMMUNITY_FIELD_SCAN_EXAMINE) {
        rosterTruncated = !rosterProvablyComplete();
    }
    // A size attribute that does not parse strictly is not a size
    // the server stated; fall back to the participant count, the
    // same fallback the group parser uses.
    // HB-897 add. 3: the strict helper rejects the
    // non-decimal-integer forms Number() used to accept (' ',
    // '0x10', '1.5'), so those fall back to the participant
    // count like any other unstated size.
    // HB-897 addenda 4/5/6 (mirrors groups): the size floors
    // at the unique participants seen under the examined
    // budget, and a size beyond the membership ceiling is
    // unstated.
    const size = Math.max(statedSize ?? 0, seenParticipantCount);
    // HB-1078 addendum 1: the stated subject is pinned
    // once — the attribution below pairs with it, so a
    // blank/bidi/absent subject must not publish its
    // author or stamp as a ghost attribution (mirrors
    // groups).
    const statedSubject = nonBlankText((0, iq_js_1.attrOf)(community, 'subject'));
    const metadata = {
        id,
        subject: statedSubject ?? '',
        size,
        participants,
        announce: seenTags.has('announcement'),
        restrict: seenTags.has('locked'),
        // HB-914 addendum 15: a recorded community_join state
        // decides; bare presence without a state keeps the
        // presence reading; a present-but-unrecorded state
        // fabricates no ON (mirrors groups).
        joinApprovalMode: joinApprovalWinner ?? (seenTags.has('membership_approval_mode') && !joinApprovalStateSeen),
        // HB-914 addendum 16: one isCommunity semantics in
        // both parsers — a <parent> or <default_sub_community>
        // child marks the community node itself; a
        // <linked_parent> child marks a sub-group pointing at
        // its parent, and counting it here made this parser
        // call a sub-group a community while the group parser
        // (correctly) did not.
        isCommunity: seenTags.has('parent') || seenTags.has('default_sub_community')
    };
    // Only the two recorded member_add_mode texts state a mode; an
    // absent child keeps the restrictive 'admin' default, and a
    // present-but-unrecorded text leaves the field unstated instead
    // of inventing one (mirrors the group parser).
    if (memberAddWinner !== undefined) {
        metadata.memberAddMode = memberAddWinner;
    }
    else if (!memberAddSeen) {
        metadata.memberAddMode = 'admin';
    }
    const owner = userAddressOf(nonBlankId((0, iq_js_1.attrOf)(community, 'creator')));
    if (owner !== undefined) {
        metadata.owner = owner;
    }
    const creation = (0, iq_js_1.attrOf)(community, 'creation');
    if (creation !== undefined) {
        // HB-897 addendum 5 (mirrors groups): a stamp beyond
        // the shared epoch ceiling is omitted, like absence.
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
    // and the owner's alternate forms ride the community
    // node itself (mirrors groups).
    // HB-1078 addendum 1: the subject attribution pairs
    // with a stated subject — an unstated subject (blank,
    // bidi-only, absent) publishes no author and no stamp
    // (mirrors groups).
    if (statedSubject !== undefined) {
        const subjectAttribution = attributionOf(community, 's_o', 's_o_pn', 's_o_username');
        if (subjectAttribution.author !== undefined) {
            metadata.subjectAuthor = subjectAttribution.author;
        }
        if (subjectAttribution.authorPn !== undefined) {
            metadata.subjectAuthorPn = subjectAttribution.authorPn;
        }
        if (subjectAttribution.authorUsername !== undefined) {
            metadata.subjectAuthorUsername = subjectAttribution.authorUsername;
        }
        const subjectSetAt = strictEpochSeconds((0, iq_js_1.attrOf)(community, 's_t'));
        if (subjectSetAt !== undefined) {
            metadata.subjectSetAt = subjectSetAt;
        }
    }
    const ownerPnCandidate = pnAddressOf((0, iq_js_1.attrOf)(community, 'creator_pn'));
    if (ownerPnCandidate !== undefined &&
        // HB-849 addendum 30: the owner's class comes from
        // classifyAddress — a hosted-LID owner read as PN
        // lost its legitimate PN pairing here (mirrors groups).
        !(owner !== undefined && (0, identity_js_1.classifyAddress)(owner) === 'user-pn' && ownerPnCandidate.split('@')[0] !== owner.split('@')[0])) {
        metadata.ownerPn = ownerPnCandidate;
    }
    const ownerUsername = usernameFieldOf((0, iq_js_1.attrOf)(community, 'creator_username'));
    if (ownerUsername !== undefined) {
        metadata.ownerUsername = ownerUsername;
    }
    if (linkedParentWinner !== undefined) {
        metadata.linkedParent = linkedParentWinner;
    }
    // HB-954 addendum 2: only the recorded addressing
    // texts state a mode — any other clean identifier
    // text used to surface verbatim as a metadata fact,
    // fabricating a setting (the memberAddMode mirror
    // above omits unrecorded texts the same way).
    if (addressingWinner !== undefined) {
        metadata.addressingMode = addressingWinner;
    }
    // fix1325: unique participants seen past the storage
    // cap truncate the stored roster the same way an
    // exhausted examined budget does (mirrors groups).
    if (seenParticipantCount > participants.length) {
        rosterTruncated = true;
    }
    return { metadata, rosterTruncated };
};
/** Parse one <community> node into metadata; throws a structured error when malformed. */
const parseCommunityNode = (community, participantBudget = MAX_PARTICIPANTS, pinnedId, examinedBudget) => parseCommunityNodeWithTruncation(community, participantBudget, pinnedId, examinedBudget).metadata;
exports.parseCommunityNode = parseCommunityNode;
/**
 * HB-1004 add. 49: the emitted object and the returned object used
 * to be the same instance, so a bus listener mutating the emit
 * poisoned the caller's result. CommunityMetadata is a flat record
 * plus a flat participant list, so a two-level copy is complete
 * (mirrors copyGroupMetadata).
 */
const copyCommunityMetadata = (metadata) => ({
    ...metadata,
    participants: metadata.participants.map((participant) => ({ ...participant }))
});
/**
 * Complete a bulk community record from a duplicate copy
 * (HB-795 addendum 68, mirroring the group bulk pass):
 * the first copy wins every field it stated, fields it
 * left unstated complete from the later copy. A boolean
 * true is a stated child presence and a false is its
 * absence (HB-795 addendum 140, fix1864), so a true
 * completes a sparse false; the numeric size keeps its
 * first-stated default. Returns the participants added, so the
 * caller spends the shared budget only on roster
 * actually completed.
 */
// HB-897 addendum 20 (fix1736, mirrors groups): a
// truncated target roster completed from a whole source
// roster is whole again.
const completeCommunityMetadataFrom = (target, source, roster) => {
    const fill = (field) => {
        if (target[field] === undefined && source[field] !== undefined) {
            target[field] = source[field];
        }
    };
    if (target.subject === '' && source.subject !== '') {
        target.subject = source.subject;
    }
    // HB-795 addendum 140 (fix1864): true is presence the
    // parser stated from a child tag, false is absence.
    target.announce ||= source.announce;
    target.restrict ||= source.restrict;
    target.joinApprovalMode ||= source.joinApprovalMode;
    target.isCommunity ||= source.isCommunity;
    // fix1306: the group completion's pairing discipline —
    // paired fields complete only as their stated unit.
    const pairedPn = (pnCandidate, author) => pnCandidate !== undefined && author !== undefined && (0, identity_js_1.classifyAddress)(author) === 'user-pn' && pnCandidate.split('@')[0] !== author.split('@')[0]
        ? undefined
        : pnCandidate;
    if (source.subject === target.subject) {
        fill('subjectAuthor');
        fill('subjectSetAt');
        if (target.subjectAuthorPn === undefined) {
            const paired = pairedPn(source.subjectAuthorPn, target.subjectAuthor);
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
        const paired = pairedPn(source.ownerPn, target.owner);
        if (paired !== undefined) {
            target.ownerPn = paired;
        }
    }
    if (source.owner !== undefined && source.owner === target.owner) {
        fill('ownerUsername');
    }
    fill('creation');
    fill('linkedParent');
    fill('description');
    const descriptionPaired = source.description !== undefined && source.description === target.description;
    if (target.descriptionId === undefined && source.descriptionId !== undefined && (target.description === undefined || descriptionPaired)) {
        target.descriptionId = source.descriptionId;
    }
    if (descriptionPaired) {
        fill('descriptionAuthor');
        fill('descriptionSetAt');
        if (target.descriptionAuthorPn === undefined) {
            const paired = pairedPn(source.descriptionAuthorPn, target.descriptionAuthor);
            if (paired !== undefined) {
                target.descriptionAuthorPn = paired;
            }
        }
        if (source.descriptionAuthor !== undefined && source.descriptionAuthor === target.descriptionAuthor) {
            fill('descriptionAuthorUsername');
        }
    }
    fill('ephemeralDuration');
    fill('memberAddMode');
    fill('addressingMode');
    if (target.participants.length === 0 && source.participants.length > 0) {
        target.participants = source.participants.map((participant) => ({ ...participant }));
        // HB-795 addendum 84 (mirrors groups): the
        // completed roster raises the size floor with
        // it — the sparse copy's size stayed below the
        // roster it now carries, publishing the
        // impossible size < participants.length.
        target.size = Math.max(target.size, source.size, target.participants.length);
        return { addedParticipants: target.participants.length, rosterWhole: !roster.sourceTruncated };
    }
    // HB-897 addendum 20 (fix1736, mirrors groups): a
    // whole duplicate supersedes a truncated target
    // roster — union by participant id, verdict whole.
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
        target.size = Math.max(target.size, source.size, target.participants.length);
        return { addedParticipants, rosterWhole: true };
    }
    return { addedParticipants: 0, rosterWhole: false };
};
/**
 * HB-609 addendum 58: the first <community> child used to
 * decide the verdict — a broken or foreign first child
 * shadowed the valid community behind it, and the binding
 * check then refused an answer that was present. The first
 * child that parses (and, when a request names one, names
 * the requested community) wins; a parseable answer naming
 * another community keeps the binding refusal.
 */
// HB-897 addendum 18 (fix1692): the response scan
// carries the winning parse's truncation verdict —
// discarding it let a single read publish a roster
// the storage cap had cut as a complete record.
const parseCommunityResponseWithTruncation = (result, requested) => {
    // fix2230 (HB-795 addendum 153): the result node (or
    // its content array) carrying a definitive refusal
    // beside a lawful community child judged nothing —
    // the child minted metadata the sender had refused
    // (the group scan's fix2183 judgement, mirrored).
    if (nodeOrContentHasDefinitiveFields(result)) {
        throw new errors_js_1.KernelError('communities/invalid-response', 'community metadata response carried a definitive refusal beside its community node', {});
    }
    let firstParsed;
    let firstTruncated = false;
    let firstError;
    // HB-982 addendum 108: the scan counts every child
    // examined — junk children ahead of the community
    // answer used to be walked (and each candidate fully
    // parsed) without bound, where the group mirror stops
    // at its budget.
    let childrenExamined = 0;
    // HB-982 addendum 111: one examined budget spans the
    // scan and every candidate parse.
    const examinedBudget = { remaining: MAX_PARTICIPANT_EXAMINE };
    for (const { tag, node } of (0, iq_js_1.iterateChildren)(result)) {
        childrenExamined += 1;
        if (childrenExamined > MAX_PARTICIPANT_EXAMINE) {
            break;
        }
        examinedBudget.remaining -= 1;
        if (examinedBudget.remaining < 0) {
            break;
        }
        // HB-609 addendum 100: the identical interactive
        // query is answered under either container tag in
        // the recorded shapes — accepting only <community>
        // here made this method refuse the <group> shape
        // outright. Both tags are candidates under the
        // same identity binding below.
        if (tag !== 'community' && tag !== 'group') {
            continue;
        }
        let parsed;
        try {
            parsed = parseCommunityNodeWithTruncation(node, MAX_PARTICIPANTS, undefined, examinedBudget);
        }
        catch (error) {
            firstError ??= error;
            continue;
        }
        if (firstParsed === undefined) {
            firstParsed = parsed.metadata;
            firstTruncated = parsed.rosterTruncated;
        }
        if (requested === undefined || parsed.metadata.id === requested) {
            return parsed;
        }
    }
    if (firstParsed !== undefined && requested !== undefined) {
        throw new errors_js_1.KernelError('communities/invalid-response', 'community metadata response named a different community than requested', {
            requested,
            received: firstParsed.id
        });
    }
    if (firstError !== undefined) {
        throw firstError;
    }
    return { metadata: (0, exports.parseCommunityNode)(undefined), rosterTruncated: firstTruncated };
};
const parseCommunityResponse = (result, requested) => parseCommunityResponseWithTruncation(result, requested).metadata;
/** HB-609 addendum 58: the group-node mirror of parseCommunityResponse. HB-897 addendum 18 (fix1692): carries the truncation verdict like its community twin. */
const parseGroupResponseWithTruncation = (result, requested) => {
    // fix2230: the result-level definitive judgement of
    // the community scan above, on its group twin.
    if (nodeOrContentHasDefinitiveFields(result)) {
        throw new errors_js_1.KernelError('communities/invalid-response', 'group metadata response carried a definitive refusal beside its group node', {});
    }
    let firstParsed;
    let firstTruncated = false;
    let firstError;
    // HB-982 addendum 108: same examined budget as the
    // community scan above.
    let childrenExamined = 0;
    // HB-982 addendum 111: one examined budget spans the
    // scan and every candidate parse.
    const examinedBudget = { remaining: MAX_PARTICIPANT_EXAMINE };
    for (const { tag, node } of (0, iq_js_1.iterateChildren)(result)) {
        childrenExamined += 1;
        if (childrenExamined > MAX_PARTICIPANT_EXAMINE) {
            break;
        }
        examinedBudget.remaining -= 1;
        if (examinedBudget.remaining < 0) {
            break;
        }
        // HB-609 addendum 100: mirror of the community
        // scan above — <community> is a candidate here
        // too, under the same identity binding.
        if (tag !== 'group' && tag !== 'community') {
            continue;
        }
        let parsed;
        try {
            parsed = (0, groups_js_1.parseGroupNodeWithTruncation)(node, MAX_PARTICIPANTS, undefined, examinedBudget);
        }
        catch (error) {
            firstError ??= error;
            continue;
        }
        if (firstParsed === undefined) {
            firstParsed = parsed.metadata;
            firstTruncated = parsed.rosterTruncated;
        }
        if (requested === undefined || parsed.metadata.id === requested) {
            return parsed;
        }
    }
    if (firstParsed !== undefined && requested !== undefined) {
        throw new errors_js_1.KernelError('communities/invalid-response', 'group metadata response named a different group than requested', {
            requested,
            received: firstParsed.id
        });
    }
    if (firstError !== undefined) {
        throw firstError;
    }
    return { metadata: (0, groups_js_1.parseGroupNode)(undefined), rosterTruncated: firstTruncated };
};
const parseGroupResponse = (result, requested) => parseGroupResponseWithTruncation(result, requested).metadata;
/**
 * HB-609 addendum 58: the first <invite> child without a
 * code used to refuse the call while a coded invite sat
 * behind it. The first invite carrying a code wins.
 */
const inviteCodeOf = (result) => {
    // HB-982 addendum 108: same examined budget as the
    // metadata scans above — every child examined spends it.
    let childrenExamined = 0;
    for (const { tag, node } of (0, iq_js_1.iterateChildren)(result)) {
        childrenExamined += 1;
        if (childrenExamined > MAX_PARTICIPANT_EXAMINE) {
            break;
        }
        if (tag !== 'invite') {
            continue;
        }
        // fix2394 (HB-939 addendum 3): an invite child
        // carrying a definitive refusal field stated its
        // code was never issued — it is skipped like an
        // unrecorded child, and a lawful coded invite
        // behind it may still answer.
        if (hasDefinitiveFields(node)) {
            continue;
        }
        const code = nonBlankId((0, iq_js_1.attrOf)(node, 'code'));
        if (code !== undefined && INVITE_CODE_PATTERN.test(code)) {
            return code;
        }
    }
    return undefined;
};
class CommunitiesService {
    port;
    bus;
    name = 'communities';
    iq;
    /**
     * HB-1004 addendum 204: the bus emit slot, snapshotted
     * and bound at construction. Every emit site read
     * `this.bus?.emit` live, so an emit getter turning
     * hostile after construction threw raw AFTER the write
     * had landed — and in mutate()'s catch path the emit
     * throw replaced the original failure.
     */
    busEmit;
    /** HB-631 addendum 4: the disposed latch — dispose() was a no-op, so every community query and emit still departed from a disposed service. */
    disposedFlag = false;
    // HB-631 addendum 12: the lifecycle epoch — dispose
    // advances it, and every emitting method pins the epoch
    // at departure so a pre-dispose resolution cannot
    // publish into a restarted lifecycle (the GroupsService
    // epochAtSend discipline, mirrored).
    lifecycleEpoch = 0;
    /**
     * HB-795 addendum 60: community ids this service has
     * seen (participating bulk answers, metadata reads),
     * insertion-ordered and capped. A complete bulk
     * answer that does not name a seen id proves the
     * membership ended, so the group cache entry for it
     * is invalidated instead of serving pre-leave
     * metadata forever (the group bulk pass's addendum
     * 54, mirrored).
     */
    seenCommunityIds = new Set();
    /**
     * HB-795 addendum 92: the per-id write sequence the
     * bulk guard consults (the group bulk pass's add. 2/33
     * discipline, mirrored). Mutators and single reads
     * move it; a bulk query snapshots it at send, and a
     * record whose sequence moved since is older than
     * the write that moved it. Pruned sequences record
     * a prune mark so a snapshot spanning the prune
     * stales that key alone; only a prune-mark overflow
     * moves the sequence epoch (the group addendum 47
     * shape). The fresh copies are the latest full
     * records this service itself published — a stale
     * bulk record is replaced by its fresh copy in the
     * return, or by absence when none is held.
     */
    communityWriteSeq = new Map();
    communityWritePrunedSeq = new Map();
    communityFreshRecords = new Map();
    communityWriteSeqCounter = 0;
    communityWritePruneCounter = 0;
    communityWriteSeqEpoch = 0;
    /** HB-1035 addendum 36: unsubscribe handle for the core participating-sync subscription. */
    unsubscribeParticipatingSync;
    /** HB-1035 addendum 36: generation of the participating-sync subscription — a handler stranded by a dead unsubscribe handle stays inert past it. */
    participatingSyncGeneration = 0;
    /** Participating handle whose async release ack has not settled yet (fix2117). */
    pendingParticipatingRelease;
    assertLive() {
        if (this.disposedFlag) {
            throw new errors_js_1.KernelError('service/disposed', 'the communities service was disposed', {});
        }
    }
    constructor(port, bus) {
        this.port = port;
        this.bus = bus;
        // A null port used to be stored verbatim and surface as a
        // raw TypeError on the first method call; refuse it at
        // construction with a structured error instead (mirrors the
        // group service guard).
        // HB-975 addendum 25: an array is not a port or a bus.
        if (!isRecordValue(port)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'CommunitiesService requires a session port', {});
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
            throw new errors_js_1.KernelError('service/invalid-request', 'CommunitiesService port.query could not be read', {});
        }
        if (typeof querySlot !== 'function') {
            throw new errors_js_1.KernelError('service/invalid-request', 'CommunitiesService port.query must be a function', {});
        }
        // fix2333 (HB-975 addendum 111): a port or query slot
        // carrying a definitive refusal field beside its
        // lawful material was never issued — it takes the
        // same refusal as an error-only port, before any
        // binding or subscription.
        if (hasDefinitiveFields(port) || hasDefinitiveFields(querySlot)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'CommunitiesService port carried a definitive refusal field', {});
        }
        if (bus !== undefined) {
            if (!isRecordValue(bus)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'CommunitiesService bus must be an event bus with an emit() method', {});
            }
            let emitSlot;
            try {
                emitSlot = bus.emit;
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'CommunitiesService bus.emit could not be read', {});
            }
            // HB-1004 addendum 207: a revoked callable
            // answers typeof 'function' while its bind
            // throws raw — the verdict probes liveness
            // and the bind is guarded into the same
            // structured refusal.
            if (typeof emitSlot !== 'function' || !isLiveCallable(emitSlot)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'CommunitiesService bus must be an event bus with an emit() method', {});
            }
            // fix2333: the bus and its emit slot take the
            // same definitive judgement as the port above,
            // before the emit slot is bound.
            if (hasDefinitiveFields(bus) || hasDefinitiveFields(emitSlot)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'CommunitiesService bus carried a definitive refusal field', {});
            }
            try {
                this.busEmit = emitSlot.bind(bus);
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'CommunitiesService bus.emit could not be bound', {});
            }
        }
        this.iq = new iq_js_1.IqClient(port);
        this.subscribeParticipatingSync();
    }
    /**
     * HB-1035 addendum 36: ingest participating results
     * the core fetched while answering communities
     * dirty marks, so the `groups` clean vouches for a
     * sync this surface actually received (the
     * communityFetchAllParticipating tail). Installed
     * from the constructor AND start(), released by
     * dispose() — the GroupsService discipline. A port
     * without the optional subscription simply never
     * delivers a core result, as before.
     */
    /**
     * fix2117 (HB-676 addendum 249): release the participating
     * handle, clearing it only on a released verdict — dispose
     * used to empty the handle and settle the unsubscribe
     * without judging its ack, so even a false/null (or, after
     * fix2113, a definitive-record) refusal dropped the handle
     * and a restart registered a second handler over the
     * leaked one, one leaked registration per dispose/start
     * cycle. The groups participating-sync discipline: a
     * refused or still-pending ack retains the handle, and
     * start retries the release before subscribing fresh. A
     * throwing or dead handle keeps the legacy released
     * verdict; the generation guard silences its handler.
     */
    releaseParticipatingSync() {
        const unsubscribe = this.unsubscribeParticipatingSync;
        if (unsubscribe === undefined) {
            return true;
        }
        if (this.pendingParticipatingRelease === unsubscribe) {
            return false;
        }
        if (!isLiveCallable(unsubscribe)) {
            this.unsubscribeParticipatingSync = undefined;
            return true;
        }
        let returned;
        try {
            returned = unsubscribe();
        }
        catch {
            this.unsubscribeParticipatingSync = undefined;
            return true;
        }
        const verdict = (0, thenable_js_1.judgeAck)(returned, (asyncVerdict) => {
            if (this.pendingParticipatingRelease === unsubscribe) {
                this.pendingParticipatingRelease = undefined;
            }
            if (asyncVerdict !== 'refused' && this.unsubscribeParticipatingSync === unsubscribe) {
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
            // fix2117: a handle retained by a refused dispose
            // ack is released before subscribing fresh; a
            // still-refused (or unsettled) ack refuses the
            // start rather than stacking a second handler.
            this.participatingSyncGeneration += 1;
            if (!this.releaseParticipatingSync()) {
                throw new errors_js_1.KernelError('service/invalid-request', 'CommunitiesService previous participating subscription could not be released', {});
            }
        }
        let slot;
        try {
            slot = this.port.onParticipatingSync;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'CommunitiesService port.onParticipatingSync could not be read', {});
        }
        if (slot === undefined) {
            return;
        }
        if (typeof slot !== 'function' || !isLiveCallable(slot)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'CommunitiesService port.onParticipatingSync must be a function when supplied', {});
        }
        const generation = this.participatingSyncGeneration + 1;
        this.participatingSyncGeneration = generation;
        const handler = (sync) => {
            if (generation !== this.participatingSyncGeneration || this.disposedFlag) {
                return;
            }
            try {
                if (!sync || typeof sync !== 'object' || sync.kind !== 'communities' || !sync.result || typeof sync.result !== 'object') {
                    return;
                }
                // fix2147 (HB-520 addendum 4): an error
                // stanza (or a sync/result record carrying
                // a definitive refusal) beside an empty
                // container read as a complete empty
                // participating answer — every seen
                // community evicted with a remove emitted.
                // The fetch path's judgement
                // (requireIqResult) now gates ingest too;
                // a refused result ingests nothing
                // (mirrors groups).
                (0, iq_js_1.requireIqResult)(sync.result, 'w:g2:participating-sync');
                if (hasDefinitiveFields(sync) || nodeOrContentHasDefinitiveFields(sync.result)) {
                    return;
                }
                this.applyCommunityParticipatingResult(sync.result, this.lifecycleEpoch);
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
            throw new errors_js_1.KernelError('service/invalid-request', 'CommunitiesService port.onParticipatingSync threw when subscribing', {});
        }
        if (typeof unsubscribe !== 'function' || !isLiveCallable(unsubscribe)) {
            this.participatingSyncGeneration += 1;
            throw new errors_js_1.KernelError('service/invalid-request', 'CommunitiesService port.onParticipatingSync must return an unsubscribe function', {});
        }
        this.unsubscribeParticipatingSync = unsubscribe;
    }
    /** HB-795 addendum 60: remember one seen community id under the seen cap, oldest first out. */
    noteSeenCommunity(id) {
        if (this.seenCommunityIds.has(id)) {
            return;
        }
        while (this.seenCommunityIds.size >= MAX_SEEN_COMMUNITY_IDS) {
            const oldest = this.seenCommunityIds.values().next().value;
            this.seenCommunityIds.delete(oldest);
        }
        this.seenCommunityIds.add(id);
    }
    /** HB-795 addendum 92: move one id's write sequence — a write landed for it after any bulk snapshot taken before this move. */
    bumpCommunityWriteSeq(id) {
        this.communityWriteSeqCounter += 1;
        this.communityWriteSeq.set(id, this.communityWriteSeqCounter);
        while (this.communityWriteSeq.size > MAX_SEEN_COMMUNITY_IDS) {
            const oldest = this.communityWriteSeq.keys().next().value;
            this.communityWriteSeq.delete(oldest);
            this.communityWritePruneCounter += 1;
            this.communityWritePrunedSeq.set(oldest, this.communityWritePruneCounter);
        }
        while (this.communityWritePrunedSeq.size > MAX_SEEN_COMMUNITY_IDS) {
            const oldest = this.communityWritePrunedSeq.keys().next().value;
            this.communityWritePrunedSeq.delete(oldest);
            this.communityWriteSeqEpoch += 1;
        }
    }
    /** HB-795 addendum 92: keep the fresh full copy a stale bulk record is replaced by, under the seen cap. */
    storeFreshCommunityRecord(metadata) {
        this.communityFreshRecords.delete(metadata.id);
        this.communityFreshRecords.set(metadata.id, copyCommunityMetadata(metadata));
        while (this.communityFreshRecords.size > MAX_SEEN_COMMUNITY_IDS) {
            const oldest = this.communityFreshRecords.keys().next().value;
            this.communityFreshRecords.delete(oldest);
        }
    }
    /**
     * HB-1004 addendum 204: forward one event through the
     * bound snapshot, isolated — a host emit that throws
     * synchronously (or returns a rejecting thenable)
     * loses this event only; it must never fail a call
     * whose write already landed, nor replace the
     * original error on a failure path.
     */
    emitEvent(event, payload, epochAtSend) {
        // HB-631 addendum 4: no emit leaves a disposed service,
        // including a call still in flight when dispose() lands.
        // HB-631 addendum 12: a stale-epoch emit is dropped
        // too — the result belongs to a lifecycle that was
        // disposed while the query was in flight, and a
        // restart must not inherit its publications.
        if (this.disposedFlag || epochAtSend !== this.lifecycleEpoch || this.busEmit === undefined) {
            return;
        }
        try {
            (0, thenable_js_1.settleThenable)(this.busEmit(event, payload));
        }
        catch {
            // A throwing host bus loses this event only.
        }
    }
    start() {
        this.subscribeParticipatingSync();
        this.disposedFlag = false;
    }
    dispose() {
        this.disposedFlag = true;
        this.lifecycleEpoch += 1;
        // HB-795 addendum 120 (fix1687): the seen/seq/
        // fresh state dies with the lifecycle — a bulk
        // sent before this dispose resolved into the
        // restarted service and its snapshot still
        // matched the surviving sequences, so its
        // pre-dispose records stored as the new
        // lifecycle's fresh copies (the group dispose
        // clears its cache, sequences and tickets the
        // same way).
        this.seenCommunityIds.clear();
        this.communityWriteSeq.clear();
        this.communityWritePrunedSeq.clear();
        this.communityFreshRecords.clear();
        // HB-1035 addendum 36: the participating-sync
        // generation moves before its handle runs, so a
        // handler a dead handle strands is inert from
        // here on.
        this.participatingSyncGeneration += 1;
        // fix2117 (HB-676 addendum 249): the unsubscribe ack is
        // judged (judgeAck, post-fix2113) — a refused ack
        // retains the handle for the start-time retry instead
        // of dropping it over the leaked registration.
        this.releaseParticipatingSync();
    }
    communityQuery(jid, type, children) {
        // Normalize at this choke point so every community method
        // addresses the wire the same way, and a non-string target
        // is refused before anything is sent.
        this.assertLive();
        return this.iq.queryIq({ to: normalizeId(jid), xmlns: 'w:g2', type, children });
    }
    /**
     * HB-849 add. 4: queries addressed to the group server itself
     * (create / leave / invite / participating) bypass
     * normalizeId, which now refuses the bare server address as a
     * caller-supplied community id.
     */
    communityServerQuery(type, children) {
        this.assertLive();
        return this.iq.queryIq({ to: iq_js_1.GROUP_SERVER_JID, xmlns: 'w:g2', type, children });
    }
    /**
     * HB-865 add. 3: a community is the same @g.us id the group
     * service caches metadata for, but community mutators used to
     * succeed silently — no emit, no invalidation — so the cached
     * subject/roster stayed stale forever after an own write.
     * Announce the change on the same bus events the group
     * mutators use: a partial groups.update merges the changed
     * scalar fields into the cached entry, and a
     * group-participants.update drops the entry so the next read
     * refetches the roster.
     */
    emitCommunityUpdate(update, epochAtSend) {
        // HB-795 addendum 92: a landed mutator write moves
        // the id's write sequence before it publishes, so
        // a bulk result sent before the write reads as
        // stale beside it; the partial fields also land
        // on the held fresh copy, so a stale bulk record
        // is replaced by a copy carrying this write.
        // HB-795 addendum 121 (fix1690): the state effects
        // take the emit's epoch gate — a mutator resolving
        // after a dispose -> start cycle bumped the
        // sequence and overwrote the restarted lifecycle's
        // fresh copy with pre-dispose values while its
        // emit was correctly dropped, so the next bulk
        // served the regressed copy as current.
        const id = update['id'];
        if (typeof id === 'string' && !this.disposedFlag && epochAtSend === this.lifecycleEpoch) {
            this.bumpCommunityWriteSeq(id);
            const fresh = this.communityFreshRecords.get(id);
            if (fresh !== undefined) {
                // HB-795 addendum 138 (fix1862): a subject or
                // description replaced without attribution
                // must not keep the old author/stamp — the
                // fresh copy paired the new text with an
                // attribution nobody stated for it. The
                // announce/restrict settings sync like
                // joinApprovalMode below; without them a
                // stale bulk revived the pre-setting values.
                if (typeof update['subject'] === 'string') {
                    if (update['subject'] !== fresh.subject && update['subjectAuthor'] === undefined) {
                        delete fresh.subjectAuthor;
                        delete fresh.subjectAuthorPn;
                        delete fresh.subjectAuthorUsername;
                        delete fresh.subjectSetAt;
                    }
                    fresh.subject = update['subject'];
                }
                if (update['description'] === null || typeof update['description'] === 'string') {
                    const nextDescription = update['description'] === null ? undefined : update['description'];
                    if (nextDescription !== fresh.description && update['descriptionAuthor'] === undefined) {
                        delete fresh.descriptionAuthor;
                        delete fresh.descriptionAuthorPn;
                        delete fresh.descriptionAuthorUsername;
                        delete fresh.descriptionSetAt;
                    }
                    if (nextDescription === undefined) {
                        delete fresh.description;
                    }
                    else {
                        fresh.description = nextDescription;
                    }
                }
                if (typeof update['announce'] === 'boolean') {
                    fresh.announce = update['announce'];
                }
                if (typeof update['restrict'] === 'boolean') {
                    fresh.restrict = update['restrict'];
                }
                if (typeof update['descriptionId'] === 'string') {
                    fresh.descriptionId = update['descriptionId'];
                }
                if (typeof update['ephemeralDuration'] === 'number') {
                    fresh.ephemeralDuration = update['ephemeralDuration'];
                }
                if (update['memberAddMode'] === 'admin' || update['memberAddMode'] === 'all_member') {
                    fresh.memberAddMode = update['memberAddMode'];
                }
                if (typeof update['joinApprovalMode'] === 'boolean') {
                    fresh.joinApprovalMode = update['joinApprovalMode'];
                }
            }
        }
        this.emitEvent('groups.update', { groups: [update] }, epochAtSend);
    }
    /**
     * HB-865 add. 4: a community is the same @g.us id the group
     * service caches metadata for (no TTL), but a community
     * mutator whose response was lost after the server applied
     * the write threw with no event at all, so the pre-write
     * cache was served forever — the group mutators already
     * invalidate on failure (HB-865 add. 1). The invalidation
     * rides group-participants.update, the event whose listener
     * drops the cached entry; a bare groups.update would merge
     * nothing and leave the entry standing. `id` must already be
     * normalized so the catch path itself cannot throw and mask
     * the original failure.
     */
    emitCacheInvalidation(id, epochAtSend) {
        // HB-795 addendum 92: an invalidation announces a
        // write that may have landed (a mutator failure, a
        // roster change, a fresh read) — it moves the
        // write sequence like the write itself, so a bulk
        // snapshot from before it cannot publish over it.
        // HB-795 addendum 121 (fix1690): the sequence move
        // takes the emit's epoch gate, like the update
        // path above — a pre-dispose invalidation landing
        // after a restart moved the new lifecycle's
        // sequence and staled its own bulk answer.
        if (!this.disposedFlag && epochAtSend === this.lifecycleEpoch) {
            this.bumpCommunityWriteSeq(id);
        }
        this.emitEvent('group-participants.update', { id }, epochAtSend);
    }
    async mutate(id, run) {
        const epochAtSend = this.lifecycleEpoch;
        try {
            return await run();
        }
        catch (error) {
            this.emitCacheInvalidation(id, epochAtSend);
            throw error;
        }
    }
    async communityMetadata(jid) {
        this.assertLive();
        const epochAtSend = this.lifecycleEpoch;
        assertNonBlankId(jid, 'communityMetadata jid');
        const result = await this.communityQuery(jid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }]);
        // HB-1007 add. 1: the response identity was never checked
        // against the request — metadata for a different community
        // was returned to this caller and emitted as an upsert
        // (mirrors the HB-1007 group check). HB-609 addendum
        // 58: the binding now selects among the community
        // children instead of letting the first one decide.
        const { metadata, rosterTruncated } = parseCommunityResponseWithTruncation(result, normalizeId(jid));
        // HB-795 addendum 92: a single read is a write
        // beside any bulk in flight — it stores the fresh
        // copy a stale bulk record is replaced by and
        // moves the write sequence (the invalidation
        // below moves it again, harmlessly).
        // HB-897 addendum 18 (fix1692): a roster the
        // storage cap truncated is not the fresh copy
        // and earns no upsert — publishing it replaced
        // the host's complete roster with the partial
        // one beside the full stated size, and the
        // stored partial copy then answered stale bulk
        // records as if whole. The return value keeps
        // the record; the invalidation below still
        // names it, so the next read refetches it whole
        // (the group single-read judgement, mirrored).
        if (!this.disposedFlag && epochAtSend === this.lifecycleEpoch) {
            if (!rosterTruncated) {
                this.storeFreshCommunityRecord(metadata);
            }
            this.bumpCommunityWriteSeq(metadata.id);
        }
        // HB-1004 add. 49: emit a copy so a listener cannot poison
        // the object this caller receives.
        if (!rosterTruncated) {
            this.emitEvent('groups.upsert', { groups: [copyCommunityMetadata(metadata)] }, epochAtSend);
        }
        // HB-865 addendum 5: this fresh read is newer than
        // whatever the group cache holds for the same
        // @g.us id, but the upsert above is not a cache
        // input (the group cache listens to groups.update
        // merges and participant invalidations, and a
        // full record never merges). Announce the
        // invalidation so the next group read refetches
        // instead of serving the pre-read entry forever.
        this.emitCacheInvalidation(metadata.id, epochAtSend);
        // HB-795 addendum 60: a metadata read is a sighting
        // — a later complete bulk answer that omits this
        // id proves the membership ended.
        if (!this.disposedFlag && epochAtSend === this.lifecycleEpoch) {
            this.noteSeenCommunity(metadata.id);
        }
        return metadata;
    }
    async communityCreate(subject, body) {
        this.assertLive();
        const epochAtSend = this.lifecycleEpoch;
        assertNonEmptyString(subject, 'communityCreate subject');
        // HB-982 addendum 73: the body was lone-checked but
        // never length-capped — a 100k body departed verbatim
        // while the subject beside it was capped at 4096.
        // HB-851 addendum 5: a whitespace-only body names
        // nothing (the updateDescription judgement) — it
        // departed verbatim as a description the parse side
        // counts as absent, so wire and host fact disagreed.
        // The empty string and an absent body state no
        // description at all, so no description node is
        // sent for them below.
        if (body !== undefined &&
            (typeof body !== 'string' ||
                body.length > MAX_DISPLAY_TEXT_LENGTH ||
                (body.length > 0 && body.trim().length === 0) ||
                (0, safe_render_js_1.hasLoneSurrogate)(body) ||
                DISPLAY_TEXT_FORBIDDEN.test(body))) {
            throw new errors_js_1.KernelError('service/invalid-request', 'communityCreate body must be a string within the length cap when present', {});
        }
        const result = await this.communityServerQuery('set', [
            {
                tag: 'create',
                attrs: { subject },
                content: [
                    ...(body
                        ? [
                            {
                                tag: 'description',
                                attrs: { id: newDescriptionId() },
                                content: [{ tag: 'body', attrs: {}, content: new TextEncoder().encode(body) }]
                            }
                        ]
                        : []),
                    { tag: 'parent', attrs: { default_membership_approval_mode: 'request_required' } },
                    { tag: 'allow_non_admin_sub_group_creation', attrs: {} },
                    { tag: 'create_general_chat', attrs: {} }
                ]
            }
        ]);
        // HB-969: the create stanza was already sent and the
        // community may already exist on the server — returning
        // null would read as "not created" and invite a retry
        // that creates a second community. Throw with the
        // create's own facts and the recovery route instead
        // (mirrors the group create policy).
        let metadata;
        let rosterTruncated = false;
        try {
            const parsed = parseGroupResponseWithTruncation(result);
            metadata = parsed.metadata;
            rosterTruncated = parsed.rosterTruncated;
        }
        catch (error) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'create community response carried no usable group node; the community may already exist on the server', {
                subject,
                recovery: 'fetchAllParticipating',
                parseError: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
        // HB-795 addendum 92: the create is a write beside
        // any bulk in flight. HB-795 addendum 121
        // (fix1690): the sequence move takes the epoch
        // gate — a create resolving after a dispose ->
        // start cycle moved the new lifecycle's sequence
        // for a record it never published there.
        // HB-897 addendum 18 (fix1692): a truncated create
        // roster earns no upsert, like the single read.
        if (!this.disposedFlag && epochAtSend === this.lifecycleEpoch) {
            this.bumpCommunityWriteSeq(metadata.id);
        }
        // HB-1004 add. 49: emit a copy so a listener cannot poison
        // the object this caller receives.
        if (!rosterTruncated) {
            this.emitEvent('groups.upsert', { groups: [(0, groups_js_1.copyGroupMetadata)(metadata)] }, epochAtSend);
        }
        return metadata;
    }
    async communityCreateGroup(subject, participants, parentCommunityJid) {
        this.assertLive();
        const epochAtSend = this.lifecycleEpoch;
        assertNonEmptyString(subject, 'communityCreateGroup subject');
        const participantList = assertParticipants(participants, 'communityCreateGroup');
        assertNonBlankId(parentCommunityJid, 'communityCreateGroup parentCommunityJid');
        const result = await this.communityServerQuery('set', [
            {
                tag: 'create',
                attrs: { subject, key: newKey() },
                content: [
                    ...participantList.map((jid) => ({ tag: 'participant', attrs: { jid } })),
                    // HB-968: the linked_parent child carries a group
                    // id too — normalize it like the query target.
                    { tag: 'linked_parent', attrs: { jid: normalizeId(parentCommunityJid) } }
                ]
            }
        ]);
        // HB-969: same policy as communityCreate — a malformed
        // success response must not read as "not created".
        let metadata;
        let rosterTruncated = false;
        try {
            const parsed = parseGroupResponseWithTruncation(result);
            metadata = parsed.metadata;
            rosterTruncated = parsed.rosterTruncated;
        }
        catch (error) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'create community group response carried no usable group node; the group may already exist on the server', {
                subject,
                participants: [...participantList],
                recovery: 'fetchAllParticipating',
                parseError: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
        // HB-795 addendum 92: the create is a write beside
        // any bulk in flight. HB-795 addendum 121
        // (fix1690) and HB-897 addendum 18 (fix1692): the
        // sequence move takes the epoch gate and a
        // truncated create roster earns no upsert, like
        // the community create above.
        if (!this.disposedFlag && epochAtSend === this.lifecycleEpoch) {
            this.bumpCommunityWriteSeq(metadata.id);
        }
        // HB-1004 add. 49: emit a copy so a listener cannot poison
        // the object this caller receives.
        if (!rosterTruncated) {
            this.emitEvent('groups.upsert', { groups: [(0, groups_js_1.copyGroupMetadata)(metadata)] }, epochAtSend);
        }
        return metadata;
    }
    async communityLinkGroup(groupJid, communityJid) {
        this.assertLive();
        const epochAtSend = this.lifecycleEpoch;
        assertNonBlankId(groupJid, 'communityLinkGroup groupJid');
        assertNonBlankId(communityJid, 'communityLinkGroup communityJid');
        const groupId = normalizeId(groupJid);
        const communityId = normalizeId(communityJid);
        // HB-865 addendum 8: a group linking to itself
        // names the same id as parent and sub-group — a
        // structurally impossible relation that departed
        // as a query and resolved as a change. The
        // normalised equality (bare and qualified
        // spellings alike) refuses before any query.
        if (groupId === communityId) {
            throw new errors_js_1.KernelError('service/invalid-request', 'communityLinkGroup cannot link a group to itself', {});
        }
        try {
            await this.communityQuery(communityId, 'set', [
                { tag: 'links', attrs: {}, content: [{ tag: 'link', attrs: { link_type: 'sub_group', jid: groupId } }] }
            ]);
        }
        catch (error) {
            // HB-865 add. 4: the link may already be applied.
            this.emitCacheInvalidation(groupId, epochAtSend);
            this.emitCacheInvalidation(communityId, epochAtSend);
            throw error;
        }
        // HB-865 add. 4: linking rewrites the cached linkedParent /
        // isCommunity of both ids — success used to stay silent.
        this.emitCacheInvalidation(groupId, epochAtSend);
        this.emitCacheInvalidation(communityId, epochAtSend);
    }
    async communityUnlinkGroup(groupJid, communityJid) {
        this.assertLive();
        const epochAtSend = this.lifecycleEpoch;
        assertNonBlankId(groupJid, 'communityUnlinkGroup groupJid');
        assertNonBlankId(communityJid, 'communityUnlinkGroup communityJid');
        const groupId = normalizeId(groupJid);
        const communityId = normalizeId(communityJid);
        // HB-865 addendum 8: the self-link refusal above,
        // mirrored — unlinking a group from itself is the
        // same impossible relation.
        if (groupId === communityId) {
            throw new errors_js_1.KernelError('service/invalid-request', 'communityUnlinkGroup cannot unlink a group from itself', {});
        }
        try {
            await this.communityQuery(communityId, 'set', [
                { tag: 'unlink', attrs: { unlink_type: 'sub_group', jid: groupId } }
            ]);
        }
        catch (error) {
            // HB-865 add. 4: the unlink may already be applied.
            this.emitCacheInvalidation(groupId, epochAtSend);
            this.emitCacheInvalidation(communityId, epochAtSend);
            throw error;
        }
        // HB-865 add. 4: same silent-success facet as link.
        this.emitCacheInvalidation(groupId, epochAtSend);
        this.emitCacheInvalidation(communityId, epochAtSend);
    }
    /**
     * The group-metadata read the linked-groups flow needs first:
     * the caller's jid may be a sub-group, and only its full group
     * node names the linked parent community.
     */
    async fetchGroupMetadata(jid) {
        const result = await this.communityQuery(jid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }]);
        // HB-1007 add. 1: an unchecked response identity let a
        // different group's linked_parent retarget the second
        // query at a community nobody asked about (mirrors the
        // HB-1007 group check). HB-609 addendum 58: the
        // binding selects among the group children.
        return parseGroupResponse(result, normalizeId(jid));
    }
    async communityFetchLinkedGroups(jid) {
        this.assertLive();
        assertNonBlankId(jid, 'communityFetchLinkedGroups jid');
        const groupMetadata = await this.fetchGroupMetadata(jid);
        const linkedParent = groupMetadata.linkedParent;
        const communityJid = linkedParent ?? normalizeId(jid);
        const result = await this.communityQuery(communityJid, 'get', [{ tag: 'sub_groups', attrs: {} }]);
        // HB-609 addendum 63: the first <sub_groups> container
        // used to decide the verdict — an empty first
        // container shadowed the listing behind it and the
        // call resolved with no linked groups. Candidates
        // are merged in order (addendum 70); a response with
        // no container at all keeps the invalid-response
        // refusal, and containers that all state no group
        // are a genuine empty listing.
        let linkedGroups = [];
        let sawSubGroups = false;
        // HB-795 addendum 73: group elements seen vs records
        // that parsed — the zero-parse verdict below
        // distinguishes an unreadable listing from a
        // genuine empty one.
        let sawGroupElement = false;
        let linkedParsed = 0;
        // HB-609 addendum 70: candidates MERGE — a first
        // container listing one group used to shadow the
        // fuller listing behind it and the remaining groups
        // vanished silently. Entries accumulate across
        // containers (first copy of an id wins); the scan
        // stops at the listing cap. The dedupe set
        // therefore lives outside the candidate loop.
        // HB-795 add. 9: a duplicated linked id was listed twice
        // (the later copy's subject riding along as a second
        // fact). The first copy of an id wins; a duplicate does
        // not spend the listing cap either.
        // HB-795 addendum 66: first-copy-wins per id let a
        // sparse first entry ({id} alone) swallow the rich
        // fields its twin stated. A duplicate now completes
        // the fields the first entry left unstated — the
        // first stated value wins per field.
        const linkedById = new Map();
        let candidatesExamined = 0;
        // HB-982 addendum 111: the linked examined budget
        // spans every sub_groups container — it used to
        // restart per container.
        let linkedExamined = 0;
        for (const { tag: candidateTag, node: subGroupsNode } of (0, iq_js_1.iterateChildren)(result)) {
            // HB-982 addendum 108: every child examined
            // spends the budget, whatever its tag.
            candidatesExamined += 1;
            if (candidatesExamined > MAX_PARTICIPANT_EXAMINE) {
                break;
            }
            if (candidateTag !== 'sub_groups') {
                continue;
            }
            // fix2397 (HB-795 addendum 160): a container
            // carrying a definitive refusal field stated
            // no listing was issued — it counts as no
            // container at all, so a response carrying
            // only definitive containers takes the
            // invalid-response refusal below and a lawful
            // container behind it may still answer.
            if (hasDefinitiveFields(subGroupsNode)) {
                continue;
            }
            sawSubGroups = true;
            // HB-982 addendum 56: the cap counts entries that pass id
            // validation — capping the raw scan first let 2048
            // invalid entries shadow a valid linked group behind
            // them. A separate examined budget bounds the scan.
            for (const { tag: groupTag, node: groupNode } of (0, iq_js_1.iterateChildren)(subGroupsNode)) {
                // HB-982 addendum 108: junk-tag children
                // spend the budget too.
                linkedExamined += 1;
                // HB-795 addendum 132 (fix1823): the listing cap
                // no longer breaks the scan — a duplicate behind
                // a full listing still completes the sparse
                // first copy (addendum 66) under this examined
                // budget; only new ids are refused below.
                if (linkedExamined > MAX_COMMUNITY_EXAMINE) {
                    break;
                }
                if (groupTag !== 'group') {
                    continue;
                }
                sawGroupElement = true;
                // fix2397: an entry carrying a definitive
                // refusal field stated no linked group —
                // it is skipped like an unrecorded entry,
                // and when no entry parses the zero-parse
                // refusal below answers instead of a
                // fabricated empty listing.
                if (hasDefinitiveFields(groupNode)) {
                    continue;
                }
                const rawId = (0, iq_js_1.attrOf)(groupNode, 'id');
                if (!rawId) {
                    continue;
                }
                // HB-849 add. 4: a linked-group entry whose id has no
                // userpart (' ', '@g.us') names no group — skip it like
                // an id-less entry instead of fabricating the server
                // address into the listing.
                let linkedId;
                try {
                    linkedId = normalizeId(rawId);
                }
                catch {
                    continue;
                }
                linkedParsed += 1;
                if (linkedGroups.length >= MAX_COMMUNITIES && !linkedById.has(linkedId)) {
                    continue;
                }
                // HB-865 addendum 9: the community itself is
                // not one of its own sub-groups — an entry
                // naming the community returned it as its
                // own sub-group, a self-cycle for any
                // hierarchy walk.
                if (linkedId === communityJid) {
                    continue;
                }
                // HB-964: parse strictly like the metadata parsers —
                // Number() with only a NaN guard surfaced Infinity,
                // negatives, fractions, hex and rounded unsafe values
                // as stated creation/size facts. A value that does not
                // parse strictly is omitted, never fabricated.
                // HB-897 addendum 5: the range ceilings apply
                // here too — an out-of-range stamp or size is
                // omitted like a garbage one.
                const subject = nonBlankText((0, iq_js_1.attrOf)(groupNode, 'subject'));
                const creation = strictEpochSeconds((0, iq_js_1.attrOf)(groupNode, 'creation'));
                const owner = userAddressOf(nonBlankId((0, iq_js_1.attrOf)(groupNode, 'creator')));
                const size = strictGroupSize((0, iq_js_1.attrOf)(groupNode, 'size'));
                const existing = linkedById.get(linkedId);
                if (existing !== undefined) {
                    if (existing.subject === '' && subject !== undefined) {
                        existing.subject = subject;
                    }
                    if (existing.creation === undefined && creation !== undefined) {
                        existing.creation = creation;
                    }
                    if (existing.owner === undefined && owner !== undefined) {
                        existing.owner = owner;
                    }
                    if (existing.size === undefined && size !== undefined) {
                        existing.size = size;
                    }
                    continue;
                }
                const entry = { id: linkedId, subject: subject ?? '' };
                if (creation !== undefined) {
                    entry.creation = creation;
                }
                if (owner !== undefined) {
                    entry.owner = owner;
                }
                if (size !== undefined) {
                    entry.size = size;
                }
                linkedById.set(linkedId, entry);
                linkedGroups.push(entry);
            }
            // HB-795 addendum 132 (fix1823): later containers
            // are still scanned for duplicate completion
            // after the listing fills; the examined budgets
            // bound the walk.
        }
        if (!sawSubGroups) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'linked groups response carried no sub_groups node', {});
        }
        // HB-795 addendum 73: group elements were seen but
        // not one record parsed — resolving an empty
        // listing would fabricate a community with no
        // sub-groups. A container with no group elements
        // stays the genuine empty listing.
        if (sawGroupElement && linkedParsed === 0) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'linked groups response carried group records but none could be parsed', {});
        }
        // HB-983: the group parser already answered whether the
        // caller's node is a community — use its answer instead
        // of deriving the opposite from the linked parent's
        // absence (a plain group has no linked parent either).
        return { communityJid, isCommunity: groupMetadata.isCommunity, linkedGroups };
    }
    async communityLeave(id) {
        this.assertLive();
        const epochAtSend = this.lifecycleEpoch;
        assertNonBlankId(id, 'communityLeave id');
        // HB-968: the <community id> child carries the caller's id
        // too — a bare id used to ride here verbatim while the
        // query target was normalized (mirrors the group leave).
        const communityId = normalizeId(id);
        await this.mutate(communityId, () => this.communityServerQuery('set', [
            { tag: 'leave', attrs: {}, content: [{ tag: 'community', attrs: { id: communityId } }] }
        ]));
        // HB-865 add. 3: the left community's cached metadata must
        // not keep being served as if still a member.
        // HB-795 addendum 92: the leave is a write beside
        // any bulk in flight — its record must not publish
        // over the departure, and no fresh copy survives it.
        // HB-795 addendum 121 (fix1690): both effects take
        // the epoch gate — a leave resolving after a
        // restart deleted the new lifecycle's fresh copy
        // and moved its sequence for a departure the new
        // lifecycle never made.
        if (!this.disposedFlag && epochAtSend === this.lifecycleEpoch) {
            this.bumpCommunityWriteSeq(communityId);
            this.communityFreshRecords.delete(communityId);
            // HB-795 addendum 139 (fix1863): the departure is
            // already announced here — leaving the id in the
            // seen set made the next complete bulk announce
            // the same remove a second time.
            this.seenCommunityIds.delete(communityId);
        }
        this.emitEvent('group-participants.update', { id: communityId, action: 'remove' }, epochAtSend);
    }
    async communityUpdateSubject(jid, subject) {
        this.assertLive();
        const epochAtSend = this.lifecycleEpoch;
        assertNonBlankId(jid, 'communityUpdateSubject jid');
        assertNonEmptyString(subject, 'communityUpdateSubject subject');
        const id = normalizeId(jid);
        await this.mutate(id, () => this.communityQuery(id, 'set', [{ tag: 'subject', attrs: {}, content: new TextEncoder().encode(subject) }]));
        this.emitCommunityUpdate({ id, subject }, epochAtSend);
    }
    async communityRequestParticipantsList(jid) {
        this.assertLive();
        assertNonBlankId(jid, 'communityRequestParticipantsList jid');
        const result = await this.communityQuery(jid, 'get', [{ tag: 'membership_approval_requests', attrs: {} }]);
        // HB-609 addendum 63: the first
        // <membership_approval_requests> container used to
        // decide the verdict — an empty first container
        // shadowed the records behind it. Candidates are
        // tried in order until one yields records (the
        // addendum 61 shape); a candidate that refuses
        // structurally is skipped while a later one may
        // still answer, and its refusal stands only when
        // no candidate parses at all. A response with no
        // container keeps the invalid-response refusal.
        let records = [];
        // HB-795 addendum 85 (mirrors groups): the
        // cross-container merge completes per attribute
        // under the folded hosted-class key — a sparse
        // record in the first container no longer
        // swallows the rich copy in the second.
        const seenRecords = new Map();
        let sawRequests = false;
        let sawCleanParse = false;
        let firstError;
        let candidatesExamined = 0;
        // HB-982 addendum 111: one examined budget spans
        // the scan and every container's records.
        const examinedBudget = { remaining: MAX_PARTICIPANT_EXAMINE };
        for (const { tag: candidateTag, node } of (0, iq_js_1.iterateChildren)(result)) {
            // HB-982 addendum 108: every child examined
            // spends the budget, whatever its tag.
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
                // HB-609 addendum 70: candidates merge —
                // a partial first container used to shadow
                // the records behind it. The cross-
                // container dedupe mirrors the parser's
                // own: by folded jid key when stated, else
                // by the whole record; first stated per
                // attribute wins (addendum 85).
                for (const record of (0, groups_js_1.parseApprovalRequestRecords)(node, examinedBudget, 'communities/invalid-response')) {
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
                    if (records.length >= groups_js_1.MAX_APPROVAL_REQUESTS) {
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
            throw new errors_js_1.KernelError('communities/invalid-response', 'approval requests response carried no membership_approval_requests node', {});
        }
        if (!sawCleanParse && firstError !== undefined) {
            throw firstError;
        }
        return records;
    }
    async communityRequestParticipantsUpdate(jid, participants, action) {
        this.assertLive();
        const epochAtSend = this.lifecycleEpoch;
        assertNonBlankId(jid, 'communityRequestParticipantsUpdate jid');
        const participantList = assertParticipants(participants, 'communityRequestParticipantsUpdate');
        if (action !== 'approve' && action !== 'reject') {
            throw new errors_js_1.KernelError('service/invalid-request', "communityRequestParticipantsUpdate action must be 'approve' or 'reject'", {});
        }
        const id = normalizeId(jid);
        let outcomes;
        try {
            const result = await this.communityQuery(jid, 'set', [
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
            // HB-609 addendum 63: the first
            // <membership_requests_action> container (and
            // its first action child) used to decide the
            // verdict — an empty first container shadowed
            // the outcomes behind it and the call resolved
            // as if nobody had been processed. Candidates
            // are tried in order until one yields outcomes
            // (the addendum 61 shape); a response with no
            // action node at all keeps the
            // invalid-response refusal.
            outcomes = [];
            let sawActionNode = false;
            let candidatesExamined = 0;
            // HB-982 addendum 111: one examined budget spans
            // the wrapper scan, the action scan, and every
            // outcome parse.
            const examinedBudget = { remaining: MAX_PARTICIPANT_EXAMINE };
            for (const { tag: wrapperTag, node: wrapper } of (0, iq_js_1.iterateChildren)(result)) {
                // HB-982 addendum 108: every child examined
                // spends the shared budget, whatever its tag.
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
                    // HB-609 addendum 70: candidates merge
                    // (first outcome per jid wins) — a
                    // partial first container used to shadow
                    // the fuller answer behind it and the
                    // missing-fill reported unstated
                    // failures. The scan stops once every
                    // requested participant is answered.
                    for (const outcome of (0, groups_js_1.parseParticipantOutcomes)(actionNode, 'communityRequestParticipantsUpdate', participantList, 'communities/invalid-response', examinedBudget)) {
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
                outcomes = (0, groups_js_1.parseParticipantOutcomes)(undefined, 'communityRequestParticipantsUpdate', participantList, 'communities/invalid-response');
            }
            outcomes = (0, groups_js_1.fillMissingOutcomes)(outcomes, participantList);
        }
        catch (error) {
            // HB-865 add. 4: the write may already be applied on
            // the server (response lost after apply) — invalidate
            // the cached metadata before the error propagates.
            this.emitCacheInvalidation(id, epochAtSend);
            throw error;
        }
        // HB-865 add. 3: an approved request changes the roster the
        // group cache serves; announce the applied subset.
        // HB-1081 addendum 1: a 200 on a reject means the
        // rejection applied, not that the roster changed —
        // only an approve earns the roster event (mirrors
        // the group request update).
        const applied = outcomes.filter((entry) => entry.status === '200');
        if (action === 'approve' && applied.length > 0) {
            // HB-795 addendum 92: the roster write moves
            // the sequence and retires the fresh copy
            // whose roster it changed. HB-795 addendum
            // 121 (fix1690): both effects take the epoch
            // gate, like the leave above.
            if (!this.disposedFlag && epochAtSend === this.lifecycleEpoch) {
                this.bumpCommunityWriteSeq(id);
                this.communityFreshRecords.delete(id);
            }
            this.emitEvent('group-participants.update', {
                id,
                participants: applied.map((entry) => entry.jid),
                action
            }, epochAtSend);
        }
        return outcomes;
    }
    async communityParticipantsUpdate(jid, participants, action) {
        this.assertLive();
        const epochAtSend = this.lifecycleEpoch;
        assertNonBlankId(jid, 'communityParticipantsUpdate jid');
        const participantList = assertParticipants(participants, 'communityParticipantsUpdate');
        if (action !== 'add' && action !== 'remove' && action !== 'promote' && action !== 'demote') {
            throw new errors_js_1.KernelError('service/invalid-request', "communityParticipantsUpdate action must be 'add', 'remove', 'promote' or 'demote'", {});
        }
        const id = normalizeId(jid);
        let outcomes;
        try {
            const result = await this.communityQuery(jid, 'set', [
                {
                    tag: action,
                    attrs: {},
                    content: participantList.map((participant) => ({ tag: 'participant', attrs: { jid: participant } }))
                }
            ]);
            // HB-609 addendum 63: the first action container
            // used to decide the verdict — an empty first
            // <add> shadowed the outcomes behind it and the
            // call resolved as if nobody had been
            // processed. Candidates are tried in order
            // until one yields outcomes (the addendum 61
            // shape); a response with no action node at
            // all keeps the invalid-response refusal.
            outcomes = [];
            let sawActionNode = false;
            let candidatesExamined = 0;
            // HB-982 addendum 111: one examined budget spans
            // the action scan and every outcome parse.
            const examinedBudget = { remaining: MAX_PARTICIPANT_EXAMINE };
            for (const { tag: candidateTag, node: actionNode } of (0, iq_js_1.iterateChildren)(result)) {
                // HB-982 addendum 108: every child examined
                // spends the budget, whatever its tag.
                candidatesExamined += 1;
                examinedBudget.remaining -= 1;
                if (candidatesExamined > MAX_PARTICIPANT_EXAMINE || examinedBudget.remaining < 0) {
                    break;
                }
                if (candidateTag !== action) {
                    continue;
                }
                sawActionNode = true;
                // HB-609 addendum 70: candidates merge
                // (first outcome per jid wins), stopping
                // once every requested participant is
                // answered — a partial first container
                // used to shadow the fuller answer
                // behind it.
                for (const outcome of (0, groups_js_1.parseParticipantOutcomes)(actionNode, 'communityParticipantsUpdate', participantList, 'communities/invalid-response', examinedBudget)) {
                    if (!outcomes.some((entry) => entry.jid === outcome.jid)) {
                        outcomes.push(outcome);
                    }
                }
                if (outcomes.length >= participantList.length) {
                    break;
                }
            }
            if (!sawActionNode) {
                outcomes = (0, groups_js_1.parseParticipantOutcomes)(undefined, 'communityParticipantsUpdate', participantList, 'communities/invalid-response');
            }
            outcomes = (0, groups_js_1.fillMissingOutcomes)(outcomes, participantList);
        }
        catch (error) {
            // HB-865 add. 4: the write may already be applied on
            // the server (response lost after apply) — invalidate
            // the cached metadata before the error propagates.
            this.emitCacheInvalidation(id, epochAtSend);
            throw error;
        }
        // HB-865 add. 3: announce the applied subset on the same
        // event the group mutator uses, so the cached roster is
        // dropped instead of serving the pre-write participants.
        const applied = outcomes.filter((entry) => entry.status === '200');
        if (applied.length > 0) {
            // HB-795 addendum 92: the roster write moves
            // the sequence and retires the fresh copy
            // whose roster it changed. HB-795 addendum
            // 121 (fix1690): both effects take the epoch
            // gate, like the leave above.
            if (!this.disposedFlag && epochAtSend === this.lifecycleEpoch) {
                this.bumpCommunityWriteSeq(id);
                this.communityFreshRecords.delete(id);
            }
            this.emitEvent('group-participants.update', {
                id,
                participants: applied.map((entry) => entry.jid),
                action
            }, epochAtSend);
        }
        return outcomes;
    }
    async communityUpdateDescription(jid, description) {
        this.assertLive();
        let epochAtSend = this.lifecycleEpoch;
        assertNonBlankId(jid, 'communityUpdateDescription jid');
        // HB-1018 addendum 79: the length cap stood alone —
        // a lone-surrogate description encoded to U+FFFD on
        // the wire and emitted ill-formed (the group mirror
        // refuses it).
        // HB-851 addendum 4: a whitespace-only description names
        // nothing (the group mirror refuses it) — it departed as
        // a whitespace body and was emitted as fact. The empty
        // string stays the recorded delete form.
        if (description !== undefined &&
            (typeof description !== 'string' ||
                description.length > MAX_DISPLAY_TEXT_LENGTH ||
                (description.length > 0 && description.trim().length === 0) ||
                (0, safe_render_js_1.hasLoneSurrogate)(description) ||
                DISPLAY_TEXT_FORBIDDEN.test(description))) {
            throw new errors_js_1.KernelError('service/invalid-request', 'communityUpdateDescription description must be a string within the length cap when present', {});
        }
        // The write carries the current description id as `prev`
        // when the server issued one, so it is read first.
        // HB-972: `prev` is optional on the wire — a failed read
        // degrades to a prev-less write instead of failing the
        // whole call before the write is ever tried (mirrors the
        // group updateDescription degrade).
        let prev;
        try {
            const current = await this.communityMetadata(jid);
            prev = current.descriptionId;
        }
        catch {
            prev = undefined;
        }
        const communityId = normalizeId(jid);
        const id = newDescriptionId();
        // HB-631 addendum 24: re-pin immediately before
        // the write — a dispose -> start cycle landing
        // during the metadata read moved the head pin,
        // so the write departed into the new lifecycle
        // while its emit stayed gated on the old epoch
        // and the landed write published nothing there
        // (mirrors the group updateDescription).
        epochAtSend = this.lifecycleEpoch;
        try {
            if (description) {
                await this.communityQuery(jid, 'set', [
                    {
                        tag: 'description',
                        attrs: { id, ...(prev ? { prev } : {}) },
                        content: [{ tag: 'body', attrs: {}, content: new TextEncoder().encode(description) }]
                    }
                ]);
            }
            else {
                // The delete form carries no body child at all — an
                // empty body would read as setting an empty description.
                await this.communityQuery(jid, 'set', [
                    { tag: 'description', attrs: { id, delete: 'true', ...(prev ? { prev } : {}) } }
                ]);
            }
        }
        catch (error) {
            // HB-865 add. 4: the write may already be applied on
            // the server (response lost after apply) — invalidate
            // the cached metadata before the error propagates.
            this.emitCacheInvalidation(communityId, epochAtSend);
            throw error;
        }
        // HB-851 addendum 4: the delete forms (undefined and the
        // empty string) state no description in the emit —
        // carrying description:'' read as "set to empty", not
        // "deleted", against the wire delete just sent.
        // HB-912 addendum 9: the delete states description:
        // null explicitly — an id-only emit merged as a
        // version bump and kept the deleted body paired with
        // the deletion id in the group cache.
        this.emitCommunityUpdate({ id: communityId, description: description ? description : null, descriptionId: id }, epochAtSend);
        return id;
    }
    async communityInviteCode(jid) {
        this.assertLive();
        assertNonBlankId(jid, 'communityInviteCode jid');
        const result = await this.communityQuery(jid, 'get', [{ tag: 'invite', attrs: {} }]);
        const code = inviteCodeOf(result);
        if (!code) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'invite response carried no code', {});
        }
        return code;
    }
    async communityRevokeInvite(jid) {
        this.assertLive();
        assertNonBlankId(jid, 'communityRevokeInvite jid');
        // HB-661 addendum 1: the community mirror of the
        // group revoke — the server-side rotation used to
        // emit nothing, so a host holding the old code
        // kept a revoked code forever. Announce it on
        // the invite notification's shape; a failed
        // write states the staleness and drops the
        // cached entry (the HB-865 addendum 4 shape).
        const communityId = normalizeId(jid);
        const epochAtSend = this.lifecycleEpoch;
        let code;
        try {
            const result = await this.communityQuery(jid, 'set', [{ tag: 'invite', attrs: {} }]);
            code = inviteCodeOf(result);
        }
        catch (error) {
            this.emitCacheInvalidation(communityId, epochAtSend);
            this.emitCommunityUpdate({ id: communityId, inviteCode: null }, epochAtSend);
            throw error;
        }
        if (!code) {
            this.emitCacheInvalidation(communityId, epochAtSend);
            this.emitCommunityUpdate({ id: communityId, inviteCode: null }, epochAtSend);
            throw new errors_js_1.KernelError('communities/invalid-response', 'revoke invite response carried no code', {});
        }
        this.emitCommunityUpdate({ id: communityId, inviteCode: code }, epochAtSend);
        return code;
    }
    async communityAcceptInvite(code) {
        this.assertLive();
        assertInviteCode(code, 'communityAcceptInvite code');
        const result = await this.communityServerQuery('set', [{ tag: 'invite', attrs: { code } }]);
        // HB-609 addendum 63: the first <community> child
        // used to decide the verdict — a jid-less first
        // child shadowed the joined community behind it
        // and the consumed invite took the recovery error
        // (mirrors the group acceptInvite). Candidates
        // are tried in order until one names a community.
        // HB-1007 addendum 6: the joined identity is bound like
        // every other community id — a newsletter, user or bare
        // server address in the result used to resolve as the
        // joined community. A bare id keys as its @g.us jid; a
        // wrong-domain value takes the HB-979 recovery error
        // below (the invite is already spent).
        let joined;
        let candidatesExamined = 0;
        for (const { tag: candidateTag, node: candidate } of (0, iq_js_1.iterateChildren)(result)) {
            // HB-982 addendum 108: every child examined
            // spends the budget, whatever its tag.
            candidatesExamined += 1;
            if (candidatesExamined > MAX_PARTICIPANT_EXAMINE) {
                break;
            }
            if (candidateTag !== 'community') {
                continue;
            }
            // fix2396 (HB-851 addendum 10): a candidate
            // carrying a definitive refusal field stated
            // no join landed — it is skipped like an
            // unrecorded candidate, and the recovery
            // error below answers when none remains.
            if (hasDefinitiveFields(candidate)) {
                continue;
            }
            const joinedRaw = nonBlankId((0, iq_js_1.attrOf)(candidate, 'jid'));
            if (joinedRaw === undefined) {
                continue;
            }
            try {
                joined = normalizeId(joinedRaw, 'communities/invalid-response');
                break;
            }
            catch {
                joined = undefined;
            }
        }
        if (!joined) {
            // HB-979: the invite was already consumed by the query
            // above, so on the server this account has joined — a
            // bare parse error would leave the host unable to name
            // the community it now belongs to. The error carries
            // the spent invite code and the recovery route instead
            // of empty context (mirrors the group acceptInvite).
            throw new errors_js_1.KernelError('communities/invalid-response', 'accept invite response carried no community jid; the join may already have taken effect on the server', { inviteCode: code, recovery: 'communityFetchAllParticipating' });
        }
        return joined;
    }
    async communityRevokeInviteV4(communityJid, invitedJid) {
        this.assertLive();
        assertNonBlankId(communityJid, 'communityRevokeInviteV4 communityJid');
        assertNonBlankId(invitedJid, 'communityRevokeInviteV4 invitedJid');
        // HB-795 addendum 32: the invited jid departed
        // verbatim — a leading-zero or device spelling
        // revoked nobody the canonical roster names.
        const invited = canonicalOutboundUser(invitedJid, 'communityRevokeInviteV4 invitedJid');
        await this.communityQuery(communityJid, 'set', [
            { tag: 'revoke', attrs: {}, content: [{ tag: 'participant', attrs: { jid: invited } }] }
        ]);
        return true;
    }
    async communityAcceptInviteV4(key, inviteMessage) {
        this.assertLive();
        if (!isRecordValue(key)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'communityAcceptInviteV4 requires an invite message key', {});
        }
        if (!isRecordValue(inviteMessage)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'communityAcceptInviteV4 requires an invite message', {});
        }
        // HB-729 addendum 21: an unrecognised key (a
        // typo'd 'inviteExpiraton') was dropped while the
        // recognised fields applied and the accept
        // departed without the expiration the host
        // believed it sent. Refuse keys outside the
        // recorded sets up front, before any query.
        rejectUnknownKeys(key, COMMUNITY_INVITE_KEY_KEYS, 'communityAcceptInviteV4 key');
        rejectUnknownKeys(inviteMessage, COMMUNITY_INVITE_MESSAGE_KEYS, 'communityAcceptInviteV4 inviteMessage');
        // HB-1004 add. 16: snapshot every field exactly once.
        // Validation and the wire attributes used to re-read the
        // caller's objects, so a getter flipping after validation
        // retargeted the accept to another group with an empty
        // code and a bogus expiration.
        // HB-1004 addendum 123: a throwing key/invite getter is
        // the structured invalid-request verdict, never raw.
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
            throw new errors_js_1.KernelError('service/invalid-request', 'communityAcceptInviteV4 key/inviteMessage could not be read', {});
        }
        assertNonBlankId(admin, 'communityAcceptInviteV4 key.chat');
        // HB-795 addendum 32: the admin departed verbatim
        // with no domain binding — a group address rode
        // as the inviting admin and the accept resolved.
        // The admin is a user address in canonical
        // spelling.
        const adminJid = canonicalOutboundUser(admin, 'communityAcceptInviteV4 key.chat');
        assertNonBlankId(groupJid, 'communityAcceptInviteV4 inviteMessage.groupJid');
        assertInviteCode(inviteCode, 'communityAcceptInviteV4 inviteMessage.inviteCode');
        // HB-1005: the expiration was guarded only by Number.isFinite
        // and stringified verbatim, so a negative, fractional or
        // exponent-form value (-5, 1.5, 1e21) departed as the wire
        // attribute. Only a non-negative safe integer is a stamp.
        // HB-1005 addendum 2: the safe-integer gate carried no
        // epoch ceiling — 2^53-1 departed verbatim as an
        // expiration no peer can represent. The stamp takes
        // the tree's shared 2100 ceiling, like its epoch
        // siblings.
        if (inviteExpiration !== undefined &&
            (typeof inviteExpiration !== 'number' ||
                !Number.isSafeInteger(inviteExpiration) ||
                inviteExpiration < 0 ||
                inviteExpiration > MAX_EPOCH_SECONDS)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'communityAcceptInviteV4 inviteExpiration must be a non-negative safe integer within the epoch ceiling when present', {});
        }
        const result = await this.communityQuery(groupJid, 'set', [
            {
                tag: 'accept',
                attrs: {
                    code: inviteCode,
                    // HB-1005 addendum 1: a stated expiration of
                    // 0 is a valid stamp — the truthiness spread
                    // dropped it, sending the accept with no
                    // expiration attribute at all.
                    ...(inviteExpiration !== undefined ? { expiration: String(inviteExpiration) } : {}),
                    admin: adminJid
                }
            }
        ]);
        const from = nonBlankId((0, iq_js_1.attrOf)(result, 'from'));
        if (!from) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'accept invite response carried no sender jid', {});
        }
        // HB-1007 addendum 6: the answer's sender is the joined
        // community — it must normalize to the very group the
        // invite named. A different group's (or a newsletter's)
        // answer used to resolve as a successful join of the
        // invited community.
        let joinedFrom;
        try {
            joinedFrom = normalizeId(from, 'communities/invalid-response');
        }
        catch {
            joinedFrom = undefined;
        }
        if (joinedFrom === undefined || joinedFrom !== normalizeId(groupJid)) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'accept invite response sender does not name the invited community; the join may already have taken effect on the server', { inviteCode, recovery: 'communityFetchAllParticipating' });
        }
        return joinedFrom;
    }
    async communityGetInviteInfo(code) {
        this.assertLive();
        const epochAtSend = this.lifecycleEpoch;
        assertInviteCode(code, 'communityGetInviteInfo code');
        const result = await this.communityServerQuery('get', [{ tag: 'invite', attrs: { code } }]);
        const metadata = parseCommunityResponse(result);
        // HB-865 addendum 5: a fresh invite-info read is
        // newer than the group cache entry for the same
        // id — invalidate it like the metadata read does.
        this.emitCacheInvalidation(metadata.id, epochAtSend);
        return metadata;
    }
    async communityToggleEphemeral(jid, expiration) {
        this.assertLive();
        const epochAtSend = this.lifecycleEpoch;
        assertNonBlankId(jid, 'communityToggleEphemeral jid');
        // An invalid duration must not collapse to 0, which would
        // silently DISABLE disappearing messages; refuse it at the
        // boundary instead (mirrors the group guard).
        if (typeof expiration !== 'number' || !Number.isSafeInteger(expiration) || expiration < 0 || expiration > MAX_EPHEMERAL_DURATION_SECONDS) {
            throw new errors_js_1.KernelError('service/invalid-request', `communityToggleEphemeral expiration must be a safe integer between 0 and ${MAX_EPHEMERAL_DURATION_SECONDS}`, {});
        }
        const child = expiration > 0 ? { tag: 'ephemeral', attrs: { expiration: String(expiration) } } : { tag: 'not_ephemeral', attrs: {} };
        const id = normalizeId(jid);
        try {
            await this.communityQuery(jid, 'set', [child]);
        }
        catch (error) {
            // HB-865 add. 4: the write may already be applied on
            // the server (response lost after apply) — invalidate
            // the cached metadata before the error propagates.
            this.emitCacheInvalidation(id, epochAtSend);
            throw error;
        }
        this.emitCommunityUpdate({ id, ephemeralDuration: expiration }, epochAtSend);
    }
    async communitySettingUpdate(jid, setting) {
        this.assertLive();
        const epochAtSend = this.lifecycleEpoch;
        assertNonBlankId(jid, 'communitySettingUpdate jid');
        if (setting !== 'announcement' && setting !== 'not_announcement' && setting !== 'locked' && setting !== 'unlocked') {
            throw new errors_js_1.KernelError('service/invalid-request', "communitySettingUpdate setting must be 'announcement', 'not_announcement', 'locked' or 'unlocked'", {});
        }
        const id = normalizeId(jid);
        try {
            await this.communityQuery(jid, 'set', [{ tag: setting, attrs: {} }]);
        }
        catch (error) {
            // HB-865 add. 4: the write may already be applied on
            // the server (response lost after apply) — invalidate
            // the cached metadata before the error propagates.
            this.emitCacheInvalidation(id, epochAtSend);
            throw error;
        }
        this.emitCommunityUpdate({
            id,
            ...(setting === 'announcement' || setting === 'not_announcement'
                ? { announce: setting === 'announcement' }
                : { restrict: setting === 'locked' })
        }, epochAtSend);
    }
    async communityMemberAddMode(jid, mode) {
        this.assertLive();
        const epochAtSend = this.lifecycleEpoch;
        assertNonBlankId(jid, 'communityMemberAddMode jid');
        if (mode !== 'admin_add' && mode !== 'all_member_add') {
            throw new errors_js_1.KernelError('service/invalid-request', "communityMemberAddMode mode must be 'admin_add' or 'all_member_add'", {});
        }
        const id = normalizeId(jid);
        try {
            await this.communityQuery(jid, 'set', [{ tag: 'member_add_mode', attrs: {}, content: mode }]);
        }
        catch (error) {
            // HB-865 add. 4: the write may already be applied on
            // the server (response lost after apply) — invalidate
            // the cached metadata before the error propagates.
            this.emitCacheInvalidation(id, epochAtSend);
            throw error;
        }
        this.emitCommunityUpdate({ id, memberAddMode: mode === 'all_member_add' ? 'all_member' : 'admin' }, epochAtSend);
    }
    async communityJoinApprovalMode(jid, mode) {
        this.assertLive();
        const epochAtSend = this.lifecycleEpoch;
        assertNonBlankId(jid, 'communityJoinApprovalMode jid');
        if (mode !== 'on' && mode !== 'off') {
            throw new errors_js_1.KernelError('service/invalid-request', "communityJoinApprovalMode mode must be 'on' or 'off'", {});
        }
        const id = normalizeId(jid);
        try {
            await this.communityQuery(jid, 'set', [
                {
                    tag: 'membership_approval_mode',
                    attrs: {},
                    // The community form names its child community_join;
                    // the group form's group_join tag is not accepted here.
                    content: [{ tag: 'community_join', attrs: { state: mode } }]
                }
            ]);
        }
        catch (error) {
            // HB-865 add. 4: the write may already be applied on
            // the server (response lost after apply) — invalidate
            // the cached metadata before the error propagates.
            this.emitCacheInvalidation(id, epochAtSend);
            throw error;
        }
        this.emitCommunityUpdate({ id, joinApprovalMode: mode === 'on' }, epochAtSend);
    }
    async communityFetchAllParticipating() {
        this.assertLive();
        const epochAtSend = this.lifecycleEpoch;
        // HB-795 addendum 92: snapshot the write sequences
        // as the bulk query is sent (the group bulk pass's
        // add. 2/33 discipline) — a mutator or single read
        // landing while the answer is in flight moves its
        // id's sequence, and the apply below can then tell
        // its record is the older one.
        const snapshots = {
            seqAtSend: new Map(this.communityWriteSeq),
            prunedAtSend: new Map(this.communityWritePrunedSeq),
            seqEpochAtSend: this.communityWriteSeqEpoch
        };
        const result = await this.communityServerQuery('get', [
            {
                tag: 'participating',
                attrs: {},
                content: [
                    { tag: 'participants', attrs: {} },
                    { tag: 'description', attrs: {} }
                ]
            }
        ]);
        return this.applyCommunityParticipatingResult(result, epochAtSend, snapshots);
    }
    /**
     * HB-1035 addendum 36: apply one participating
     * communities result — the shared tail of the
     * explicit fetch above and of a core result the
     * communities dirty-mark answer fetched (subscribed
     * through SessionPort.onParticipatingSync).
     */
    applyCommunityParticipatingResult(result, epochAtSend, snapshots) {
        // fix2147/fix2180 (HB-520 addenda 4/5): the result
        // node (or its content array) carrying a definitive
        // refusal beside a lawful container is not a
        // participating answer on either ingest path
        // (mirrors groups).
        if (nodeOrContentHasDefinitiveFields(result)) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'participating response carried a definitive refusal beside its communities node', {});
        }
        // HB-795 addendum 92: a core result snapshots at
        // ingest (the group discipline) — only the
        // explicit fetch pins its snapshot to the send.
        const seqAtSend = snapshots?.seqAtSend ?? new Map(this.communityWriteSeq);
        const prunedAtSend = snapshots?.prunedAtSend ?? new Map(this.communityWritePrunedSeq);
        const seqEpochAtSend = snapshots?.seqEpochAtSend ?? this.communityWriteSeqEpoch;
        const staleIds = new Set();
        // HB-609 addendum 61: the first <communities>
        // container used to decide the verdict — an empty
        // first container shadowed the participating list
        // behind it and the call resolved with {}.
        // Candidates are tried in order until one yields a
        // parsed community (the addendum 58 shape, mirrors
        // the group bulk pass).
        let data = {};
        let sawCommunitiesNode = false;
        // HB-795 addendum 60: completeness of the bulk
        // scan — absence from a COMPLETE participating
        // answer proves the membership ended, so seen
        // ids it does not name are evicted below; a scan
        // any budget cut short proves nothing about the
        // communities behind the cut and evicts nothing
        // (the group addendum 54, mirrored).
        let bulkComplete = true;
        let bulkPresentIds = new Set();
        // HB-609 addendum 115: a truncated first container
        // won as soon as it parsed one community, discarding
        // the fuller container behind it. Candidates merge
        // with id dedupe until a complete container ends
        // the answer (mirrors the group bulk pass); the
        // dedupe set, parsed cap, and participant budget
        // span the candidate loop, and completeness is the
        // last scanned candidate's.
        const seenIds = new Set();
        // fix1325 (HB-897 addendum 15): records whose
        // roster any budget truncated stay in the return
        // value — the caller asked for the scan's best
        // answer — but are withheld from the bulk
        // groups.update emit, where a host replacing its
        // complete roster with the partial one (size
        // stated, participants cut) loses the roster
        // outright (mirrors the group bulk pass).
        const truncatedIds = new Set();
        const rosterTruncatedById = new Map();
        let participantBudget = MAX_TOTAL_PARTICIPANTS;
        let communitiesParsed = 0;
        // HB-982 addendum 216 (fix1859): the examined budget
        // spans every candidate container — it used to reset
        // per container, so N junk containers forced
        // N x (MAX_COMMUNITY_EXAMINE + 1) reads in one answer
        // while every other budget was already shared.
        let communitiesExamined = 0;
        // HB-795 addendum 72: whether any community element
        // was seen at all — the zero-parse verdict below
        // distinguishes an unreadable list from a lawful
        // empty one.
        let sawCommunityElement = false;
        let lastCandidateComplete = false;
        let candidateScanTruncated = false;
        // HB-982 addendum 108: the candidate scan counts
        // every child examined — junk children ahead of
        // the container used to walk without bound.
        let candidatesExamined = 0;
        for (const { tag: candidateTag, node: communitiesNode } of (0, iq_js_1.iterateChildren)(result)) {
            candidatesExamined += 1;
            if (candidatesExamined > MAX_PARTICIPANT_EXAMINE) {
                candidateScanTruncated = true;
                break;
            }
            if (candidateTag !== 'communities') {
                continue;
            }
            // fix2180 (HB-520 addendum 5): a container (or
            // its content array) carrying a definitive
            // refusal beside an empty listing read as a
            // complete empty answer — every seen
            // community evicted with a remove emitted. A
            // refused container is no container at all:
            // it does not mark the answer seen, a lawful
            // container behind it still wins, and with
            // none the invalid-response verdict below
            // speaks with the seen set untouched
            // (mirrors groups).
            if (nodeOrContentHasDefinitiveFields(communitiesNode)) {
                continue;
            }
            sawCommunitiesNode = true;
            // HB-795 add. 8: a duplicated id inside one bulk response
            // used to win later-wins — the second copy overwrote the
            // first in the return value and spent the shared
            // participant budget a second time. The first copy of an
            // id wins everywhere (mirrors groups add. 7); later
            // duplicates are skipped before they can touch either.
            // HB-982 addendum 10: one total participant budget for the
            // bulk pass.
            // HB-982 addendum 56: the cap counts successfully parsed
            // communities — capping the raw scan first let 2048
            // malformed entries shadow a valid community behind
            // them. A separate examined budget bounds the scan.
            let candidateComplete = true;
            for (const { tag: communityTag, node: communityNode } of (0, iq_js_1.iterateChildren)(communitiesNode)) {
                // HB-982 addendum 108: junk-tag children
                // spend the budget too.
                communitiesExamined += 1;
                if (communitiesExamined > MAX_COMMUNITY_EXAMINE) {
                    // HB-795 addendum 60: the scan stopped
                    // before the container ended — absence
                    // from this answer proves nothing.
                    candidateComplete = false;
                    break;
                }
                // HB-795 addendum 137 (fix1861): the parsed cap
                // no longer breaks the scan — it stops only
                // new ids (judged after the duplicate check
                // below), so a rich duplicate behind a full
                // listing still completes its sparse first
                // copy under the examined budget.
                if (communityTag !== 'community') {
                    continue;
                }
                sawCommunityElement = true;
                try {
                    const rawId = (0, iq_js_1.attrOf)(communityNode, 'id');
                    if (!rawId) {
                        continue;
                    }
                    // HB-1004 addendum 202: hand the pinned
                    // id to the parse — a flipping attrs.id
                    // getter must not key the record under
                    // a second id the pre-check never saw.
                    const { metadata, rosterTruncated } = parseCommunityNodeWithTruncation(communityNode, participantBudget, rawId);
                    // The dedup key must be the PARSED id — a
                    // getter-backed attrs.id answering one id to the
                    // pre-check and another to the parse would let a
                    // duplicate through under the second id.
                    // HB-795 addendum 68: a duplicate copy
                    // completes the fields the first copy left
                    // unstated (first stated per field wins),
                    // spending the shared budget only on
                    // roster it actually adds — a sparse first
                    // copy no longer shadows the rich copy
                    // (mirrors the group bulk pass).
                    if (seenIds.has(metadata.id)) {
                        const existing = data[metadata.id];
                        // HB-795 addendum 92: a stale first
                        // copy completes nothing — its record
                        // was already replaced by the fresher
                        // answer (mirrors groups).
                        if (existing !== undefined && !staleIds.has(metadata.id)) {
                            const completion = completeCommunityMetadataFrom(existing, metadata, {
                                targetTruncated: rosterTruncatedById.get(metadata.id) === true,
                                sourceTruncated: rosterTruncated
                            });
                            participantBudget -= completion.addedParticipants;
                            // fix1325: a duplicate copy that
                            // actually adds roster carries its
                            // own truncation verdict into the
                            // combined record (mirrors groups).
                            // HB-897 addendum 20 (fix1736): a
                            // whole duplicate roster recovers
                            // the combined verdict.
                            const combinedTruncated = (rosterTruncatedById.get(metadata.id) === true && !completion.rosterWhole) ||
                                (completion.addedParticipants > 0 && rosterTruncated);
                            rosterTruncatedById.set(metadata.id, combinedTruncated);
                            if (combinedTruncated) {
                                truncatedIds.add(metadata.id);
                                // HB-897 addendum 19 (fix1693): the
                                // first copy's fresh record must not
                                // keep answering as whole once the
                                // combined verdict is truncated.
                                this.communityFreshRecords.delete(metadata.id);
                            }
                            else {
                                truncatedIds.delete(metadata.id);
                                // HB-795 addendum 92: the
                                // completed record is the
                                // fresh copy now.
                                this.storeFreshCommunityRecord(existing);
                            }
                        }
                        continue;
                    }
                    if (communitiesParsed >= MAX_COMMUNITIES) {
                        // A new id past the cap: the listing is
                        // truncated (absence proves nothing),
                        // but the scan continues for duplicates.
                        candidateComplete = false;
                        continue;
                    }
                    seenIds.add(metadata.id);
                    rosterTruncatedById.set(metadata.id, rosterTruncated);
                    if (rosterTruncated) {
                        truncatedIds.add(metadata.id);
                    }
                    communitiesParsed += 1;
                    // HB-795 addendum 92: the bulk record is
                    // only as new as the query that produced
                    // it. When a mutator or single read moved
                    // this id's write sequence after the bulk
                    // query was sent, the record is older
                    // than the write already published: it
                    // leaves the emit, and the return
                    // carries the fresh copy that write
                    // stored — or no record when none is
                    // held — instead of regressing the host
                    // store to the pre-write snapshot.
                    // HB-795 addendum 120 (fix1687): the
                    // lifecycle epoch joins the stale guard —
                    // a bulk sent before a dispose -> start
                    // cycle carried records older than the
                    // lifecycle itself, yet the sequence
                    // snapshot alone still matched and its
                    // records stored as fresh copies the
                    // post-restart bulk then read as newer
                    // than its own answer.
                    if (epochAtSend !== this.lifecycleEpoch ||
                        this.communityWriteSeqEpoch !== seqEpochAtSend ||
                        this.communityWriteSeq.get(metadata.id) !== seqAtSend.get(metadata.id) ||
                        this.communityWritePrunedSeq.get(metadata.id) !== prunedAtSend.get(metadata.id)) {
                        staleIds.add(metadata.id);
                        const fresh = this.communityFreshRecords.get(metadata.id);
                        if (fresh !== undefined) {
                            data[metadata.id] = copyCommunityMetadata(fresh);
                        }
                        continue;
                    }
                    participantBudget -= metadata.participants.length;
                    data[metadata.id] = metadata;
                    // HB-795 addendum 92: the applied bulk
                    // record is itself the freshest write —
                    // store its copy (a truncated roster is
                    // never the fresh copy) and move the
                    // sequence, so an older bulk still in
                    // flight reads as stale beside it.
                    if (!rosterTruncated) {
                        this.storeFreshCommunityRecord(metadata);
                    }
                    this.bumpCommunityWriteSeq(metadata.id);
                }
                catch {
                    // One malformed community node must not kill the whole fetch.
                    continue;
                }
            }
            bulkPresentIds = seenIds;
            lastCandidateComplete = candidateComplete;
            if (candidateComplete && communitiesParsed > 0) {
                break;
            }
        }
        bulkComplete = !candidateScanTruncated && lastCandidateComplete;
        if (!sawCommunitiesNode) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'participating response carried no communities node', {});
        }
        // HB-795 addendum 72: community elements were seen
        // but not one record parsed — no participating list
        // is proven, so the empty success (and the absence
        // eviction it would drive over an empty present
        // set) is refused. A container with no community
        // elements stays the lawful empty answer (the
        // group bulk addendum 70, mirrored).
        if (sawCommunityElement && communitiesParsed === 0) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'participating response carried community records but none could be parsed', {});
        }
        // HB-1004 add. 49: emit copies so a listener cannot poison
        // the records this caller receives.
        // fix1325: roster-truncated records are withheld
        // from the emit (they stay in the return value);
        // the cache invalidation below still names them,
        // so the next single read refetches them whole.
        // HB-795 addendum 92: stale records are withheld
        // too — the write that superseded them already
        // published its own update.
        this.emitEvent('groups.update', { groups: Object.values(data).filter((meta) => !truncatedIds.has(meta.id) && !staleIds.has(meta.id)).map(copyCommunityMetadata) }, epochAtSend);
        // HB-865 addendum 5: the full records above never
        // merge into the group cache (a participants-
        // bearing update is owned by the cache-write
        // path), so without this the cache kept serving
        // pre-read entries for every community the bulk
        // just refreshed. Invalidate each refreshed id;
        // the next group read refetches it whole.
        for (const metadata of Object.values(data)) {
            this.emitCacheInvalidation(metadata.id, epochAtSend);
        }
        // HB-795 addendum 60: a complete bulk answer that
        // does not name a seen community proves this
        // account no longer participates in it — the
        // return value already says so, and the group
        // cache must not keep serving the pre-leave
        // metadata as a second, contradictory answer.
        // Invalidate every absent seen id (and stop
        // remembering it: it is no longer seen
        // participating), then remember the ids this
        // answer did name. A truncated scan evicts and
        // remembers nothing. The epoch guard keeps a
        // pre-dispose resolution from mutating the
        // restarted lifecycle's seen set.
        if (bulkComplete && !this.disposedFlag && epochAtSend === this.lifecycleEpoch) {
            for (const seenId of [...this.seenCommunityIds]) {
                if (bulkPresentIds.has(seenId)) {
                    continue;
                }
                this.seenCommunityIds.delete(seenId);
                // HB-795 addendum 92: the departure is a
                // write beside any older bulk in flight.
                this.bumpCommunityWriteSeq(seenId);
                this.communityFreshRecords.delete(seenId);
                // fix1350 (HB-795 addendum 75): the absence
                // eviction named only a cache invalidation,
                // so a bus-following host could not tell
                // "left the community" from "re-read the
                // roster" and kept the departed community
                // forever. Name the departure with the
                // recorded leave announcement, mirroring
                // the group bulk eviction (addendum 69);
                // the invalidation listener drops the
                // cached entry on the same event.
                this.emitEvent('group-participants.update', { id: seenId, action: 'remove' }, epochAtSend);
            }
            for (const presentId of bulkPresentIds) {
                this.noteSeenCommunity(presentId);
            }
        }
        return data;
    }
}
exports.CommunitiesService = CommunitiesService;
//# sourceMappingURL=communities.js.map