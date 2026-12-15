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
const MAX_PARTICIPANTS = 1024;
/** HB-982 addendum 41: roster entries examined per community parse (mirrors groups) — the participant cap counts valid unique participants. HB-982 addendum 108: the budget counts every child examined, whatever its tag, in the node parse and the response/outcome scans below. */
const MAX_PARTICIPANT_EXAMINE = 8192;
/** HB-982 addendum 56: entries examined per bulk community pass — the community cap counts entries that pass validation. */
const MAX_COMMUNITY_EXAMINE = 16_384;
/** HB-982 addendum 40: longest display text (subject/description) surfaced or sent (mirrors groups). */
const MAX_DISPLAY_TEXT_LENGTH = 4096;
/** HB-982 addendum 10: one total participant budget per bulk pass (mirrors groups). */
const MAX_TOTAL_PARTICIPANTS = 65_536;
/** Cap on communities taken from one participating result (invariant A: every collection is bounded). */
const MAX_COMMUNITIES = 2048;
/** Cap on membership-approval requests read from one response. */
const MAX_APPROVAL_REQUESTS = 1024;
/** HB-982 addendum 24: per-entry attribute budget on an approval request. */
const MAX_APPROVAL_ATTRS_PER_ENTRY = 64;
const MAX_APPROVAL_ATTR_VALUE_CHARS = 1024;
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
    if (!/^(?:0|[1-9][0-9]{0,31})(?:-(?:0|[1-9][0-9]{0,31}))?$/.test(userPart)) {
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
    const phoneCandidate = pnAddressOf(nonBlankId(rawPhoneNumber));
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
    if (typeof value !== 'string' || value.length > MAX_DISPLAY_TEXT_LENGTH || value.trim().length === 0 || (0, safe_render_js_1.hasLoneSurrogate)(value)) {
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
const assertNonBlankId = (value, what) => {
    if (!(0, iq_js_1.isCleanIdentifier)(value)) {
        throw new errors_js_1.KernelError('service/invalid-request', `${what} must be a non-empty string`, {});
    }
    return value;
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
            if (seenParticipants.has(participantId)) {
                continue;
            }
            if (participantList.length >= MAX_PARTICIPANTS) {
                throw new errors_js_1.KernelError('service/invalid-request', `${what} accepts at most ${MAX_PARTICIPANTS} participants per call, got more than ${MAX_PARTICIPANTS}`, { count: participantList.length + 1, max: MAX_PARTICIPANTS });
            }
            seenParticipants.add(participantId);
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
value !== undefined && value.length <= MAX_DISPLAY_TEXT_LENGTH && value.trim().length > 0 && !(0, safe_render_js_1.hasLoneSurrogate)(value) ? value : undefined;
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
 * HB-609 addendum 63: the first child of a tag used to win
 * unconditionally, so a blank or broken first candidate
 * shadowed the valid field behind it (mirrors the group
 * parser). Candidate children of one field node are
 * tried in order until one is usable; the scan of any
 * one candidate's children is bounded.
 */
const MAX_FIELD_CANDIDATE_CHILDREN = 1024;
/** The first usable (non-blank) body text a description candidate states, if any. */
const usableDescriptionBodyOf = (descNode) => {
    for (const body of (0, iq_js_1.childrenNamed)(descNode, 'body', MAX_FIELD_CANDIDATE_CHILDREN)) {
        const text = nonBlankText((0, iq_js_1.textOf)(body));
        if (text !== undefined) {
            return text;
        }
    }
    return undefined;
};
/** Parse one <community> node into metadata; throws a structured error when malformed. */
const parseCommunityNode = (community, participantBudget = MAX_PARTICIPANTS, pinnedId, 
// HB-982 addendum 111: a caller scanning several
// containers hands one examined budget through —
// each container used to restart its own.
examinedBudget) => {
    if (!community) {
        throw new errors_js_1.KernelError('communities/invalid-response', 'community response carried no community node', {});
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
    const participantCap = Math.max(0, Math.min(MAX_PARTICIPANTS, Math.trunc(participantBudget) || 0));
    const seenTags = new Set();
    let descriptionWinner;
    let descriptionIdFallback;
    let memberAddWinner;
    let memberAddSeen = false;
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
    const seenIdentities = new Map();
    let seenParticipantCount = 0;
    // HB-982 addendum 108: the examined budget counted only
    // participant children, so junk-tag children never spent
    // it — a node whose fields never settle (no parent, no
    // addressing mode) walked its whole content, however
    // long. Every child examined spends the budget now.
    let childrenExamined = 0;
    for (const { tag, node: entry } of (0, iq_js_1.iterateChildren)(community)) {
        childrenExamined += 1;
        if (childrenExamined > MAX_PARTICIPANT_EXAMINE) {
            break;
        }
        if (examinedBudget !== undefined) {
            examinedBudget.remaining -= 1;
            if (examinedBudget.remaining < 0) {
                break;
            }
        }
        if (tag !== 'participant') {
            seenTags.add(tag);
            if (tag === 'description') {
                const candidateId = nonBlankId((0, iq_js_1.attrOf)(entry, 'id'));
                if (descriptionIdFallback === undefined && candidateId !== undefined) {
                    descriptionIdFallback = candidateId;
                }
                if (descriptionWinner === undefined) {
                    const body = usableDescriptionBodyOf(entry);
                    if (body !== undefined) {
                        descriptionWinner = {
                            description: body,
                            ...(candidateId !== undefined ? { descriptionId: candidateId } : {})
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
            else if (tag === 'linked_parent') {
                if (linkedParentWinner === undefined) {
                    // HB-914 addendum 2: a linked parent is
                    // a community (group-domain) address —
                    // a user jid or bare name there is not
                    // surfaced as one.
                    const raw = nonBlankId((0, iq_js_1.attrOf)(entry, 'jid'));
                    if (raw !== undefined) {
                        try {
                            linkedParentWinner = normalizeId(raw, 'communities/invalid-response');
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
                const idIsLid = participantId.endsWith('@lid');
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
                const phoneNumber = phoneCandidate !== undefined && !idIsLid && phoneCandidate.split('@')[0] !== idUser ? undefined : phoneCandidate;
                const lidCandidate = lidAddressOf(nonBlankId((0, iq_js_1.attrOf)(entry, 'lid')));
                const lid = lidCandidate !== undefined && idIsLid && lidCandidate.split('@')[0] !== idUser ? undefined : lidCandidate;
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
                let matched = false;
                let existing;
                for (const identity of identities) {
                    if (seenIdentities.has(identity)) {
                        matched = true;
                        existing = seenIdentities.get(identity);
                        break;
                    }
                }
                if (matched) {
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
                    for (const identity of identities) {
                        seenIdentities.set(identity, existing);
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
                    for (const identity of identities) {
                        seenIdentities.set(identity, stored);
                    }
                }
            }
        }
        // HB-897 addendum 6 (mirrors groups): the walk no
        // longer stops at the storage cap — unique
        // participants past it still feed the size fallback,
        // so the scan runs until the examined budget is
        // spent and every field is settled.
        if (childrenExamined >= MAX_PARTICIPANT_EXAMINE && fieldsSettled()) {
            break;
        }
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
    const size = Math.max(strictGroupSize((0, iq_js_1.attrOf)(community, 'size')) ?? 0, seenParticipantCount);
    const metadata = {
        id,
        subject: nonBlankText((0, iq_js_1.attrOf)(community, 'subject')) ?? '',
        size,
        participants,
        announce: seenTags.has('announcement'),
        restrict: seenTags.has('locked'),
        joinApprovalMode: seenTags.has('membership_approval_mode'),
        // A community node is marked by its <parent> child; a node
        // that instead names a default sub-community or a linked
        // parent is the same kind of node seen from the other side.
        isCommunity: seenTags.has('parent') || seenTags.has('default_sub_community') || seenTags.has('linked_parent')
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
    }
    else if (descriptionIdFallback !== undefined) {
        metadata.descriptionId = descriptionIdFallback;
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
    return metadata;
};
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
 * HB-609 addendum 58: the first <community> child used to
 * decide the verdict — a broken or foreign first child
 * shadowed the valid community behind it, and the binding
 * check then refused an answer that was present. The first
 * child that parses (and, when a request names one, names
 * the requested community) wins; a parseable answer naming
 * another community keeps the binding refusal.
 */
const parseCommunityResponse = (result, requested) => {
    let firstParsed;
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
        if (tag !== 'community') {
            continue;
        }
        let metadata;
        try {
            metadata = (0, exports.parseCommunityNode)(node, MAX_PARTICIPANTS, undefined, examinedBudget);
        }
        catch (error) {
            firstError ??= error;
            continue;
        }
        firstParsed ??= metadata;
        if (requested === undefined || metadata.id === requested) {
            return metadata;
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
    return (0, exports.parseCommunityNode)(undefined);
};
/** HB-609 addendum 58: the group-node mirror of parseCommunityResponse. */
const parseGroupResponse = (result, requested) => {
    let firstParsed;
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
        if (tag !== 'group') {
            continue;
        }
        let metadata;
        try {
            metadata = (0, groups_js_1.parseGroupNode)(node, MAX_PARTICIPANTS, undefined, examinedBudget);
        }
        catch (error) {
            firstError ??= error;
            continue;
        }
        firstParsed ??= metadata;
        if (requested === undefined || metadata.id === requested) {
            return metadata;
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
    return (0, groups_js_1.parseGroupNode)(undefined);
};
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
        const code = nonBlankId((0, iq_js_1.attrOf)(node, 'code'));
        if (code !== undefined) {
            return code;
        }
    }
    return undefined;
};
/** Read the per-participant outcomes under one named response node. */
const parseParticipantOutcomes = (node, operation, participantList, 
// HB-982 addendum 111: the caller hands one examined
// budget across every action container in the
// response — the budget used to restart per call.
examinedBudget) => {
    if (!node) {
        throw new errors_js_1.KernelError('communities/invalid-response', `${operation} response carried no outcome node`, {});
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
    const requested = new Set(participantList);
    const requestedBare = new Set(participantList.filter((entry) => !entry.includes('@')));
    // HB-982: cap the response like every sibling parser — an
    // anomalous response must not grow the outcomes without bound.
    // HB-1007 addendum 2: bare answers count only on participant
    // domains (a '@newsletter' answer was accepted as applied),
    // and the first outcome per jid wins over conflicting
    // duplicates (mirrors the group filter).
    const seenOutcomeJids = new Set();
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
            const bareUser = identity.endsWith('@s.whatsapp.net') || identity.endsWith('@lid') ? identity.split('@')[0] : undefined;
            if (bareUser !== undefined && requestedBare.has(bareUser)) {
                matchedRequested = bareUser;
                break;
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
        const status = (0, groups_js_1.participantOutcomeStatus)(entry);
        if (status === undefined) {
            continue;
        }
        seenOutcomeJids.add(outcomeKey);
        outcomes.push({ jid: matchedRequested, status });
    }
    return outcomes;
};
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
    const answeredJids = new Set(outcomes.map((entry) => entry.jid));
    for (const participant of participantList) {
        if (!answeredJids.has(participant)) {
            outcomes.push({ jid: participant, status: 'missing' });
        }
    }
    return outcomes;
};
/**
 * Read the approval-request records under one named
 * response node. The request entries are plain attribute
 * records on the wire; copy only string attributes into a
 * fresh record so the caller never receives the response
 * node's own map.
 */
const parseApprovalRequestRecords = (node, examinedBudget) => {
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
    const seenRequests = new Set();
    let examinedRequests = 0;
    for (const { tag: requestTag, node: entry } of (0, iq_js_1.iterateChildren)(node)) {
        // HB-982 addendum 108: junk-tag children spend the
        // budget too, like the outcome scan above.
        examinedRequests++;
        if (examinedRequests > MAX_APPROVAL_REQUESTS * 8) {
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
                throw new errors_js_1.KernelError('communities/invalid-response', 'approval request entry attributes could not be read', {});
            }
            try {
                for (const name in attrsRecord) {
                    attrsExamined += 1;
                    if (attrsExamined > MAX_APPROVAL_ATTRS_PER_ENTRY * 8 || copied >= MAX_APPROVAL_ATTRS_PER_ENTRY) {
                        break;
                    }
                    if (!Object.prototype.hasOwnProperty.call(attrsRecord, name)) {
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
                    if (typeof value === 'string' &&
                        value.length <= MAX_APPROVAL_ATTR_VALUE_CHARS &&
                        !(0, safe_render_js_1.hasLoneSurrogate)(value) &&
                        value.trim().length > 0) {
                        record[name] = value;
                        copied += 1;
                    }
                }
            }
            catch {
                throw new errors_js_1.KernelError('communities/invalid-response', 'approval request entry attributes could not be read', {});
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
        if (record['jid'] !== undefined) {
            const boundJid = userAddressOf(canonicalParticipantSpelling(record['jid']));
            if (boundJid === undefined) {
                continue;
            }
            record['jid'] = boundJid;
        }
        const requestKey = record['jid'] ?? JSON.stringify(record);
        if (seenRequests.has(requestKey)) {
            continue;
        }
        seenRequests.add(requestKey);
        records.push(record);
        if (records.length >= MAX_APPROVAL_REQUESTS) {
            break;
        }
    }
    return records;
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
            try {
                this.busEmit = emitSlot.bind(bus);
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'CommunitiesService bus.emit could not be bound', {});
            }
        }
        this.iq = new iq_js_1.IqClient(port);
    }
    /**
     * HB-1004 addendum 204: forward one event through the
     * bound snapshot, isolated — a host emit that throws
     * synchronously (or returns a rejecting thenable)
     * loses this event only; it must never fail a call
     * whose write already landed, nor replace the
     * original error on a failure path.
     */
    emitEvent(event, payload) {
        // HB-631 addendum 4: no emit leaves a disposed service,
        // including a call still in flight when dispose() lands.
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
    start() {
        this.disposedFlag = false;
    }
    dispose() {
        this.disposedFlag = true;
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
    emitCommunityUpdate(update) {
        this.emitEvent('groups.update', { groups: [update] });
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
    emitCacheInvalidation(id) {
        this.emitEvent('group-participants.update', { id });
    }
    async mutate(id, run) {
        try {
            return await run();
        }
        catch (error) {
            this.emitCacheInvalidation(id);
            throw error;
        }
    }
    async communityMetadata(jid) {
        this.assertLive();
        assertNonBlankId(jid, 'communityMetadata jid');
        const result = await this.communityQuery(jid, 'get', [{ tag: 'query', attrs: { request: 'interactive' } }]);
        // HB-1007 add. 1: the response identity was never checked
        // against the request — metadata for a different community
        // was returned to this caller and emitted as an upsert
        // (mirrors the HB-1007 group check). HB-609 addendum
        // 58: the binding now selects among the community
        // children instead of letting the first one decide.
        const metadata = parseCommunityResponse(result, normalizeId(jid));
        // HB-1004 add. 49: emit a copy so a listener cannot poison
        // the object this caller receives.
        this.emitEvent('groups.upsert', { groups: [copyCommunityMetadata(metadata)] });
        return metadata;
    }
    async communityCreate(subject, body) {
        this.assertLive();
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
                (0, safe_render_js_1.hasLoneSurrogate)(body))) {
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
        try {
            metadata = parseGroupResponse(result);
        }
        catch (error) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'create community response carried no usable group node; the community may already exist on the server', {
                subject,
                recovery: 'fetchAllParticipating',
                parseError: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
        // HB-1004 add. 49: emit a copy so a listener cannot poison
        // the object this caller receives.
        this.emitEvent('groups.upsert', { groups: [(0, groups_js_1.copyGroupMetadata)(metadata)] });
        return metadata;
    }
    async communityCreateGroup(subject, participants, parentCommunityJid) {
        this.assertLive();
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
        try {
            metadata = parseGroupResponse(result);
        }
        catch (error) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'create community group response carried no usable group node; the group may already exist on the server', {
                subject,
                participants: [...participantList],
                recovery: 'fetchAllParticipating',
                parseError: (0, errors_js_1.safeErrorMessage)(error)
            });
        }
        // HB-1004 add. 49: emit a copy so a listener cannot poison
        // the object this caller receives.
        this.emitEvent('groups.upsert', { groups: [(0, groups_js_1.copyGroupMetadata)(metadata)] });
        return metadata;
    }
    async communityLinkGroup(groupJid, communityJid) {
        this.assertLive();
        assertNonBlankId(groupJid, 'communityLinkGroup groupJid');
        assertNonBlankId(communityJid, 'communityLinkGroup communityJid');
        const groupId = normalizeId(groupJid);
        const communityId = normalizeId(communityJid);
        try {
            await this.communityQuery(communityId, 'set', [
                { tag: 'links', attrs: {}, content: [{ tag: 'link', attrs: { link_type: 'sub_group', jid: groupId } }] }
            ]);
        }
        catch (error) {
            // HB-865 add. 4: the link may already be applied.
            this.emitCacheInvalidation(groupId);
            this.emitCacheInvalidation(communityId);
            throw error;
        }
        // HB-865 add. 4: linking rewrites the cached linkedParent /
        // isCommunity of both ids — success used to stay silent.
        this.emitCacheInvalidation(groupId);
        this.emitCacheInvalidation(communityId);
    }
    async communityUnlinkGroup(groupJid, communityJid) {
        this.assertLive();
        assertNonBlankId(groupJid, 'communityUnlinkGroup groupJid');
        assertNonBlankId(communityJid, 'communityUnlinkGroup communityJid');
        const groupId = normalizeId(groupJid);
        const communityId = normalizeId(communityJid);
        try {
            await this.communityQuery(communityId, 'set', [
                { tag: 'unlink', attrs: { unlink_type: 'sub_group', jid: groupId } }
            ]);
        }
        catch (error) {
            // HB-865 add. 4: the unlink may already be applied.
            this.emitCacheInvalidation(groupId);
            this.emitCacheInvalidation(communityId);
            throw error;
        }
        // HB-865 add. 4: same silent-success facet as link.
        this.emitCacheInvalidation(groupId);
        this.emitCacheInvalidation(communityId);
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
        const seenLinkedIds = new Set();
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
            sawSubGroups = true;
            // HB-982 addendum 56: the cap counts entries that pass id
            // validation — capping the raw scan first let 2048
            // invalid entries shadow a valid linked group behind
            // them. A separate examined budget bounds the scan.
            for (const { tag: groupTag, node: groupNode } of (0, iq_js_1.iterateChildren)(subGroupsNode)) {
                // HB-982 addendum 108: junk-tag children
                // spend the budget too.
                linkedExamined += 1;
                if (linkedExamined > MAX_COMMUNITY_EXAMINE || linkedGroups.length >= MAX_COMMUNITIES) {
                    break;
                }
                if (groupTag !== 'group') {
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
                if (seenLinkedIds.has(linkedId)) {
                    continue;
                }
                seenLinkedIds.add(linkedId);
                const entry = { id: linkedId, subject: nonBlankText((0, iq_js_1.attrOf)(groupNode, 'subject')) ?? '' };
                // HB-964: parse strictly like the metadata parsers —
                // Number() with only a NaN guard surfaced Infinity,
                // negatives, fractions, hex and rounded unsafe values
                // as stated creation/size facts. A value that does not
                // parse strictly is omitted, never fabricated.
                // HB-897 addendum 5: the range ceilings apply
                // here too — an out-of-range stamp or size is
                // omitted like a garbage one.
                const creation = strictEpochSeconds((0, iq_js_1.attrOf)(groupNode, 'creation'));
                if (creation !== undefined) {
                    entry.creation = creation;
                }
                const owner = userAddressOf(nonBlankId((0, iq_js_1.attrOf)(groupNode, 'creator')));
                if (owner !== undefined) {
                    entry.owner = owner;
                }
                const size = strictGroupSize((0, iq_js_1.attrOf)(groupNode, 'size'));
                if (size !== undefined) {
                    entry.size = size;
                }
                linkedGroups.push(entry);
            }
            if (linkedGroups.length >= MAX_COMMUNITIES) {
                break;
            }
        }
        if (!sawSubGroups) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'linked groups response carried no sub_groups node', {});
        }
        // HB-983: the group parser already answered whether the
        // caller's node is a community — use its answer instead
        // of deriving the opposite from the linked parent's
        // absence (a plain group has no linked parent either).
        return { communityJid, isCommunity: groupMetadata.isCommunity, linkedGroups };
    }
    async communityLeave(id) {
        this.assertLive();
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
        this.emitEvent('group-participants.update', { id: communityId, action: 'remove' });
    }
    async communityUpdateSubject(jid, subject) {
        this.assertLive();
        assertNonBlankId(jid, 'communityUpdateSubject jid');
        assertNonEmptyString(subject, 'communityUpdateSubject subject');
        const id = normalizeId(jid);
        await this.mutate(id, () => this.communityQuery(id, 'set', [{ tag: 'subject', attrs: {}, content: new TextEncoder().encode(subject) }]));
        this.emitCommunityUpdate({ id, subject });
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
        const seenRecordKeys = new Set();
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
                // own (HB-795 addendum 26): by jid when
                // stated, else by the whole record; first
                // copy wins.
                for (const record of parseApprovalRequestRecords(node, examinedBudget)) {
                    if (records.length >= MAX_APPROVAL_REQUESTS) {
                        break;
                    }
                    const recordKey = record['jid'] !== undefined ? `jid:${record['jid']}` : JSON.stringify(record);
                    if (!seenRecordKeys.has(recordKey)) {
                        seenRecordKeys.add(recordKey);
                        records.push(record);
                    }
                }
                sawCleanParse = true;
            }
            catch (error) {
                firstError ??= error;
                continue;
            }
            if (records.length >= MAX_APPROVAL_REQUESTS) {
                break;
            }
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
                    for (const outcome of parseParticipantOutcomes(actionNode, 'communityRequestParticipantsUpdate', participantList, examinedBudget)) {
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
                outcomes = parseParticipantOutcomes(undefined, 'communityRequestParticipantsUpdate', participantList);
            }
            outcomes = fillMissingOutcomes(outcomes, participantList);
        }
        catch (error) {
            // HB-865 add. 4: the write may already be applied on
            // the server (response lost after apply) — invalidate
            // the cached metadata before the error propagates.
            this.emitCacheInvalidation(id);
            throw error;
        }
        // HB-865 add. 3: an approved request changes the roster the
        // group cache serves; announce the applied subset.
        const applied = outcomes.filter((entry) => entry.status === '200');
        if (applied.length > 0) {
            this.emitEvent('group-participants.update', {
                id,
                participants: applied.map((entry) => entry.jid),
                action
            });
        }
        return outcomes;
    }
    async communityParticipantsUpdate(jid, participants, action) {
        this.assertLive();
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
                for (const outcome of parseParticipantOutcomes(actionNode, 'communityParticipantsUpdate', participantList, examinedBudget)) {
                    if (!outcomes.some((entry) => entry.jid === outcome.jid)) {
                        outcomes.push(outcome);
                    }
                }
                if (outcomes.length >= participantList.length) {
                    break;
                }
            }
            if (!sawActionNode) {
                outcomes = parseParticipantOutcomes(undefined, 'communityParticipantsUpdate', participantList);
            }
            outcomes = fillMissingOutcomes(outcomes, participantList);
        }
        catch (error) {
            // HB-865 add. 4: the write may already be applied on
            // the server (response lost after apply) — invalidate
            // the cached metadata before the error propagates.
            this.emitCacheInvalidation(id);
            throw error;
        }
        // HB-865 add. 3: announce the applied subset on the same
        // event the group mutator uses, so the cached roster is
        // dropped instead of serving the pre-write participants.
        const applied = outcomes.filter((entry) => entry.status === '200');
        if (applied.length > 0) {
            this.emitEvent('group-participants.update', {
                id,
                participants: applied.map((entry) => entry.jid),
                action
            });
        }
        return outcomes;
    }
    async communityUpdateDescription(jid, description) {
        this.assertLive();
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
                (0, safe_render_js_1.hasLoneSurrogate)(description))) {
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
            this.emitCacheInvalidation(communityId);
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
        this.emitCommunityUpdate({ id: communityId, description: description ? description : null, descriptionId: id });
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
        const result = await this.communityQuery(jid, 'set', [{ tag: 'invite', attrs: {} }]);
        const code = inviteCodeOf(result);
        if (!code) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'revoke invite response carried no code', {});
        }
        return code;
    }
    async communityAcceptInvite(code) {
        this.assertLive();
        assertNonBlankId(code, 'communityAcceptInvite code');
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
        assertNonBlankId(inviteCode, 'communityAcceptInviteV4 inviteMessage.inviteCode');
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
        assertNonBlankId(code, 'communityGetInviteInfo code');
        const result = await this.communityServerQuery('get', [{ tag: 'invite', attrs: { code } }]);
        return parseCommunityResponse(result);
    }
    async communityToggleEphemeral(jid, expiration) {
        this.assertLive();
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
            this.emitCacheInvalidation(id);
            throw error;
        }
        this.emitCommunityUpdate({ id, ephemeralDuration: expiration });
    }
    async communitySettingUpdate(jid, setting) {
        this.assertLive();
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
            this.emitCacheInvalidation(id);
            throw error;
        }
        this.emitCommunityUpdate({
            id,
            ...(setting === 'announcement' || setting === 'not_announcement'
                ? { announce: setting === 'announcement' }
                : { restrict: setting === 'locked' })
        });
    }
    async communityMemberAddMode(jid, mode) {
        this.assertLive();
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
            this.emitCacheInvalidation(id);
            throw error;
        }
        this.emitCommunityUpdate({ id, memberAddMode: mode === 'all_member_add' ? 'all_member' : 'admin' });
    }
    async communityJoinApprovalMode(jid, mode) {
        this.assertLive();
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
            this.emitCacheInvalidation(id);
            throw error;
        }
        this.emitCommunityUpdate({ id, joinApprovalMode: mode === 'on' });
    }
    async communityFetchAllParticipating() {
        this.assertLive();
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
        // HB-609 addendum 61: the first <communities>
        // container used to decide the verdict — an empty
        // first container shadowed the participating list
        // behind it and the call resolved with {}.
        // Candidates are tried in order until one yields a
        // parsed community (the addendum 58 shape, mirrors
        // the group bulk pass).
        let data = {};
        let sawCommunitiesNode = false;
        // HB-982 addendum 108: the candidate scan counts
        // every child examined — junk children ahead of
        // the container used to walk without bound.
        let candidatesExamined = 0;
        for (const { tag: candidateTag, node: communitiesNode } of (0, iq_js_1.iterateChildren)(result)) {
            candidatesExamined += 1;
            if (candidatesExamined > MAX_PARTICIPANT_EXAMINE) {
                break;
            }
            if (candidateTag !== 'communities') {
                continue;
            }
            sawCommunitiesNode = true;
            data = {};
            // HB-795 add. 8: a duplicated id inside one bulk response
            // used to win later-wins — the second copy overwrote the
            // first in the return value and spent the shared
            // participant budget a second time. The first copy of an
            // id wins everywhere (mirrors groups add. 7); later
            // duplicates are skipped before they can touch either.
            const seenIds = new Set();
            // HB-982 addendum 10: one total participant budget for the
            // bulk pass.
            let participantBudget = MAX_TOTAL_PARTICIPANTS;
            // HB-982 addendum 56: the cap counts successfully parsed
            // communities — capping the raw scan first let 2048
            // malformed entries shadow a valid community behind
            // them. A separate examined budget bounds the scan.
            let communitiesExamined = 0;
            let communitiesParsed = 0;
            for (const { tag: communityTag, node: communityNode } of (0, iq_js_1.iterateChildren)(communitiesNode)) {
                // HB-982 addendum 108: junk-tag children
                // spend the budget too.
                communitiesExamined += 1;
                if (communitiesExamined > MAX_COMMUNITY_EXAMINE || communitiesParsed >= MAX_COMMUNITIES) {
                    break;
                }
                if (communityTag !== 'community') {
                    continue;
                }
                try {
                    // A duplicate id is skipped before parsing, so it
                    // cannot spend the shared budget either.
                    const rawId = (0, iq_js_1.attrOf)(communityNode, 'id');
                    if (!rawId || seenIds.has(normalizeId(rawId, 'communities/invalid-response'))) {
                        continue;
                    }
                    // HB-1004 addendum 202: hand the pinned
                    // id to the parse — a flipping attrs.id
                    // getter must not key the record under
                    // a second id the pre-check never saw.
                    const metadata = (0, exports.parseCommunityNode)(communityNode, participantBudget, rawId);
                    // The dedup key must be the PARSED id — a
                    // getter-backed attrs.id answering one id to the
                    // pre-check and another to the parse would let a
                    // duplicate through under the second id.
                    if (seenIds.has(metadata.id)) {
                        continue;
                    }
                    seenIds.add(metadata.id);
                    participantBudget -= metadata.participants.length;
                    communitiesParsed += 1;
                    data[metadata.id] = metadata;
                }
                catch {
                    // One malformed community node must not kill the whole fetch.
                    continue;
                }
            }
            if (communitiesParsed > 0) {
                break;
            }
        }
        if (!sawCommunitiesNode) {
            throw new errors_js_1.KernelError('communities/invalid-response', 'participating response carried no communities node', {});
        }
        // HB-1004 add. 49: emit copies so a listener cannot poison
        // the records this caller receives.
        this.emitEvent('groups.update', { groups: Object.values(data).map(copyCommunityMetadata) });
        return data;
    }
}
exports.CommunitiesService = CommunitiesService;
//# sourceMappingURL=communities.js.map