"use strict";
// Newsletter (channel) domain service.
//
// Most channel operations ride the Mex transport with recorded query
// ids and data paths (wire facts); reactions and message fetches are
// plain stanzas in the 'newsletter' namespace. Metadata answers arrive
// in one of two shapes — the create shape (name/description nested
// under thread_metadata) or a flat shape — and both are normalised
// here; a payload matching neither is a structured error.
Object.defineProperty(exports, "__esModule", { value: true });
exports.NewsletterService = exports.parseNewsletterReactionSenders = exports.buildNewsletterPostRevokeNode = exports.buildNewsletterPostEditNode = exports.NEWSLETTER_POST_REVOKE_ATTR = exports.NEWSLETTER_POST_EDIT_ATTR = exports.parseNewsletterSubscribedList = exports.NEWSLETTER_BATCH_DEFAULT_DELAY_MS = exports.MAX_NEWSLETTER_BATCH = exports.parseNewsletterPendingInvites = exports.parseNewsletterInsights = exports.parseNewsletterMetadata = exports.decodeBinaryNewsletterMetadata = exports.buildForwardChannelContent = exports.normalizeForwardedNewsletterInfo = exports.extractNewsletterInviteCode = exports.MAX_NEWSLETTER_PICTURE_BYTES = void 0;
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const iq_js_1 = require("./iq.js");
const media_js_1 = require("./media.js");
const proto_js_1 = require("../kernel/session/proto.js");
const message_proto_js_1 = require("./message-proto.js");
/**
 * HB-1004 addendum 129: a foreign error's `code` read is guarded —
 * a throwing code getter inside a failure conversion used to
 * replace the structured error being built with that raw throw.
 */
const kernelCodeOf = (err) => {
    try {
        if (err instanceof errors_js_1.KernelError) {
            const code = err.code;
            return typeof code === 'string' ? code : 'unknown';
        }
    }
    catch {
        return 'unknown';
    }
    return 'unknown';
};
/** Recorded Mex query ids for the channel operations (wire facts). */
const QUERY_IDS = {
    create: '8823471724422422',
    updateMetadata: '24250201037901610',
    metadata: '6563316087068696',
    // HB-888 addendum 4: the subscribers binding that used
    // to sit here (id 9783111038412085, path
    // xwa2_newsletter_subscribers) is stale — in the
    // current Web bundle that id is the
    // pending-admin-invites query and the path does not
    // exist in its response. The followers query id
    // 27472091235714801 is recorded in spec
    // (content-catalog, HB-888 addendum 4) but its count
    // shape is not, so getSubscribers reads the count
    // through the metadata binding below instead of
    // guessing one from the followers response.
    follow: '24404358912487870',
    unfollow: '9767147403369991',
    mute: '29766401636284406',
    unmute: '9864994326891137',
    delete: '30062808666639665',
    /** D-1698-C: the subscribed-list query id, recorded from the donor. */
    subscribed: '6388546374527196',
    /** HB-795 addendum 88: the reaction-senders query id, recorded from the donor. */
    reactionSenders: '29575462448733991'
};
/**
 * Rotation of recorded Mex query ids for the metadata fetch
 * (O-1690-A): the primary id first, then the two further recorded
 * ids in order. A metadata fetch tries each id in turn and returns
 * the first answer that parses; an id whose shape is not a plain
 * digit string is never sent. Only the metadata fetch rotates —
 * the other operations have exactly one recorded id each.
 */
const METADATA_QUERY_ID_ROTATION = ['6563316087068696', '6620195908089573', '27456920720571478'];
const QUERY_ID_SHAPE = /^[0-9]+$/;
/** Recorded Mex data paths for the channel operations (wire facts). */
const DATA_PATHS = {
    create: 'xwa2_newsletter_create',
    update: 'xwa2_newsletter_update',
    metadata: 'xwa2_newsletter',
    follow: 'xwa2_newsletter_join_v2',
    unfollow: 'xwa2_newsletter_leave_v2',
    mute: 'xwa2_newsletter_mute_v2',
    unmute: 'xwa2_newsletter_unmute_v2',
    delete: 'xwa2_newsletter_delete_v2',
    /** Invite-keyed metadata answers live under their own data path (recorded fact, D-1504-A). */
    metadataByInvite: 'xwa2_newsletter_metadata',
    /** Pending-admin-invite answers live under the admin data path (recorded fact, D-0671-D1). */
    pendingInvites: 'xwa2_newsletter_admin',
    /** Insights answers follow the recorded newsletter data-path naming family (D-0671-D1; see the catalog entry for its status). */
    insights: 'xwa2_newsletter_insights',
    /** D-1698-C: the subscribed-list data path, recorded from the donor. */
    subscribed: 'xwa2_newsletter_subscribed',
    /** HB-795 addendum 88: the reaction-senders data path, recorded from the donor. */
    reactionSenders: 'xwa2_newsletters_reaction_sender_list'
};
/** Cap on message refs taken from one fetch result (invariant A: every collection is bounded). */
const MAX_FETCHED_MESSAGE_REFS = 1024;
/** HB-982 addendum 103: largest channel picture accepted, the sticker-class 5 MiB cap. */
exports.MAX_NEWSLETTER_PICTURE_BYTES = 5 * 1024 * 1024;
const INVITE_CODE_PATTERN = /^[A-Za-z0-9_-]+$/;
/**
 * The invite code of a channel link or bare code (D-1504-A): the
 * segment after the last '/', shape-guarded. Anything else is a
 * structured refusal, never a best-effort substring.
 */
const extractNewsletterInviteCode = (invite) => {
    if (typeof invite !== 'string') {
        throw new errors_js_1.KernelError('service/invalid-request', 'a newsletter invite must be a string', {});
    }
    // HB-982 addendum 17: cap before trim/split — a megabyte of
    // padding was trimmed and a megabyte code accepted.
    if (invite.length > 256) {
        throw new errors_js_1.KernelError('service/invalid-request', 'a newsletter invite carried no usable invite code', {});
    }
    const trimmed = invite.trim();
    const code = trimmed.slice(trimmed.lastIndexOf('/') + 1);
    if (code.length === 0 || !INVITE_CODE_PATTERN.test(code)) {
        throw new errors_js_1.KernelError('service/invalid-request', 'a newsletter invite carried no usable invite code', {});
    }
    return code;
};
exports.extractNewsletterInviteCode = extractNewsletterInviteCode;
/**
 * Strict parse of one forwarded-attribution count (HB-933): an
 * ABSENT value yields undefined so the caller applies the recorded
 * default, but a PRESENT value must be an exact non-negative safe
 * integer (a numeric string carrying one is accepted, mirroring
 * strictNonNegativeInt below) — garbage that is present ('abc',
 * NaN, Infinity, -5, 1.9) is refused, never collapsed onto the
 * default the caller never asked for.
 */
const strictForwardedCount = (value, field) => {
    if (value === undefined) {
        return undefined;
    }
    const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
    if (typeof parsed !== 'number' || !Number.isInteger(parsed) || parsed < 0 || parsed > Number.MAX_SAFE_INTEGER) {
        throw new errors_js_1.KernelError('service/invalid-request', `forwarded newsletter ${field} must be a non-negative integer when present`, { field });
    }
    return parsed;
};
/**
 * HB-1018 addendum 9: the length-only guards below let a
 * whitespace-only jid/name/messageId depart verbatim (a follow
 * query for channel ' ' resolved and emitted success). Identifiers
 * refuse whitespace anywhere; display text refuses only a
 * trim-empty value, so internal spaces in a channel name or a
 * metric/country label stay legal.
 */
const reqNonBlank = (value, message) => {
    // HB-1018 addenda 61/67: a lone surrogate is not display
    // text either — it departed verbatim and the wire mangled
    // it to U+FFFD while the emit kept the original.
    if (typeof value !== 'string' || value.trim().length === 0 || (0, safe_render_js_1.hasLoneSurrogate)(value)) {
        throw new errors_js_1.KernelError('service/invalid-request', message, {});
    }
    return value;
};
const reqNonBlankId = (value, message, context = {}) => {
    // HB-1018 addendum 24 / HB-982 addendum 17: control bytes and
    // overlong ids name nothing either (shared predicate).
    if (!(0, iq_js_1.isCleanIdentifier)(value)) {
        throw new errors_js_1.KernelError('service/invalid-request', message, context);
    }
    return value;
};
/** Canonical decimal userpart: no leading zeros, at most 32 digits (the HB-849 sender-binding shape). */
const CANONICAL_NEWSLETTER_USER = /^(?:0|[1-9][0-9]{0,31})$/;
/**
 * HB-849 addendum 14: one channel, several caller spellings — the
 * channel boundaries below checked only that an id was non-blank
 * (or classified as a newsletter), so '00123@newsletter' and
 * 'abc@newsletter' departed verbatim as ghost newsletter_id values
 * and resolved as success. A caller-supplied channel id now
 * canonicalises at the boundary: a bare digit id keys as its
 * channel address, leading zeros and a device suffix drop, and a
 * value naming no canonical channel (a non-digit userpart, more
 * than 32 digits, another domain) is refused. The wire, the emit
 * and the return all carry the canonical spelling.
 */
const canonicalNewsletterJid = (value, message) => {
    if (!(0, iq_js_1.isCleanIdentifier)(value)) {
        throw new errors_js_1.KernelError('service/invalid-request', message, {});
    }
    if (/^\d+$/.test(value)) {
        const user = value.replace(/^0+(?=\d)/, '');
        if (!CANONICAL_NEWSLETTER_USER.test(user)) {
            throw new errors_js_1.KernelError('service/invalid-request', message, {});
        }
        return `${user}@newsletter`;
    }
    if ((0, identity_js_1.classifyAddress)(value) !== 'newsletter') {
        throw new errors_js_1.KernelError('service/invalid-request', message, {});
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    const user = parsed !== undefined && /^\d+$/.test(parsed.user) ? parsed.user.replace(/^0+(?=\d)/, '') : '';
    if (!CANONICAL_NEWSLETTER_USER.test(user)) {
        throw new errors_js_1.KernelError('service/invalid-request', message, {});
    }
    return `${user}@newsletter`;
};
// A definitive refusal field on material that also
// carries lawful facts — acknowledged === false, a
// non-empty error, or a non-empty errors list — states
// the sender's own verdict that the material did not
// land, so the facts beside it state nothing (the
// chats/notifications judgement, fix2227 / fix2228).
// Only the definitive fields are judged; a throwing
// field getter leaves the material unreadable, which
// these parsers already refuse, so it fails closed.
const hasDefinitiveRefusalField = (value) => {
    if (typeof value !== 'object' || value === null) {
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
 * Validate and default a channel-forward attribution (D-1501-A):
 * the JID must classify as a channel address, the name must be a
 * non-empty string, and the numeric fields are parsed strictly at
 * the boundary (HB-933): a present-but-invalid count is refused,
 * an absent one takes its recorded default (serverMessageId 1,
 * forwardingScore 1).
 */
const normalizeForwardedNewsletterInfo = (info) => {
    // HB-1004 addendum 294: the bare Array.isArray probe threw
    // raw on a revoked info proxy — the guarded probe answers
    // false and the snapshot reads below take the structured
    // refusal instead.
    if (typeof info !== 'object' || info === null || isArrayValue(info)) {
        throw new errors_js_1.KernelError('service/invalid-request', 'forwarded newsletter info must be an object', {});
    }
    // fix2227 (HB-888 addendum 5): an info record
    // carrying a definitive refusal field stated the
    // forward did not land — it is no attribution,
    // however lawful the channel fields beside it.
    if (hasDefinitiveRefusalField(info)) {
        throw new errors_js_1.KernelError('service/invalid-request', 'forwarded newsletter info carried a definitive refusal field', {});
    }
    // HB-1004 add. 20: snapshot every field exactly once. The
    // classify/type guards used to read one value and the
    // assignment read the next, so a getter flipping between the
    // reads smuggled a non-channel JID or a non-string field past
    // the boundary into the normalised result.
    // HB-1004 addendum 129: the snapshot reads are guarded — a
    // throwing info getter escaped raw instead of the
    // structured invalid-request verdict.
    let newsletterJid;
    let newsletterName;
    let serverMessageId;
    let forwardingScore;
    let contentType;
    let accessibilityText;
    try {
        newsletterJid = info.newsletterJid;
        newsletterName = info.newsletterName;
        serverMessageId = info.serverMessageId;
        forwardingScore = info.forwardingScore;
        contentType = info.contentType;
        accessibilityText = info.accessibilityText;
    }
    catch {
        throw new errors_js_1.KernelError('service/invalid-request', 'forwarded newsletter info could not be read', {});
    }
    // HB-849 addendum 14: the attribution jid canonicalises like
    // every other channel boundary — a leading-zero spelling used
    // to ride into the normalised result as a ghost channel.
    const canonicalJid = canonicalNewsletterJid(newsletterJid, 'forwarded newsletter info needs a channel JID');
    reqDisplayText(newsletterName, 'forwarded newsletter info needs a non-empty channel name');
    const normalized = {
        newsletterJid: canonicalJid,
        newsletterName,
        serverMessageId: strictForwardedCount(serverMessageId, 'serverMessageId') ?? 1,
        forwardingScore: strictForwardedCount(forwardingScore, 'forwardingScore') ?? 1
    };
    if (contentType !== undefined) {
        reqNonBlank(contentType, 'forwarded newsletter contentType must be a non-empty string when present');
        normalized.contentType = contentType;
    }
    if (accessibilityText !== undefined) {
        reqDisplayText(accessibilityText, 'forwarded newsletter accessibilityText must be a non-empty string when present');
        normalized.accessibilityText = accessibilityText;
    }
    return normalized;
};
exports.normalizeForwardedNewsletterInfo = normalizeForwardedNewsletterInfo;
/**
 * Merge a channel-forward attribution into a content value's context
 * (D-1501-A): the returned content is a NEW object whose contextual
 * inner shape carries the normalised attribution under
 * `forwardedNewsletter`. Content shapes without a contextual inner
 * object cannot carry a context and are refused structurally.
 * The byte encoding of the attribution is PARTIAL (its context field
 * number is recorded nowhere — see spec/content-catalog.md D-1501-A);
 * this merge is the object-level surface.
 */
const buildForwardChannelContent = (content, info) => {
    const normalized = (0, exports.normalizeForwardedNewsletterInfo)(info);
    const kind = (0, message_proto_js_1.contentKindOf)(content);
    // fix2496 (HB-888 addendum 6): content carrying a
    // definitive refusal field is a content read stated
    // failed — the attribution does not merge into it.
    // Judged after the kind probe, so an error-only
    // content keeps its content/invalid-content verdict.
    if (hasDefinitiveRefusalField(content)) {
        throw new errors_js_1.KernelError('service/invalid-request', 'forwarded content carries a definitive refusal field', { kind });
    }
    // HB-1004 addendum 257: the inner read and the spread ran
    // unguarded — a throwing inner getter or ownKeys trap
    // escaped raw instead of the structured refusal the same
    // site gives a wrong-typed content. Both run guarded,
    // and the shape probe is the guarded isArrayValue below.
    let inner;
    try {
        inner = content[kind];
    }
    catch {
        throw new errors_js_1.KernelError('service/invalid-request', 'forwarded content could not be read (an accessor threw)', {});
    }
    if (typeof inner !== 'object' || inner === null || isArrayValue(inner)) {
        throw new errors_js_1.KernelError('service/invalid-request', `content kind "${kind}" carries no contextual object to forward with`, {
            kind
        });
    }
    // fix2496: the inner record is judged too — its
    // refusal used to be spread verbatim into the merged
    // result beside the attribution.
    if (hasDefinitiveRefusalField(inner)) {
        throw new errors_js_1.KernelError('service/invalid-request', 'forwarded content inner record carries a definitive refusal field', { kind });
    }
    let merged;
    try {
        merged = { ...inner, forwardedNewsletter: normalized };
    }
    catch {
        throw new errors_js_1.KernelError('service/invalid-request', 'forwarded content could not be read (an accessor threw)', {});
    }
    return { [kind]: merged };
};
exports.buildForwardChannelContent = buildForwardChannelContent;
// HB-1004 addendum 225: Array.isArray on a revoked proxy throws a
// raw TypeError; the guarded probe answers false so the site's
// structured refusal runs instead.
const isArrayValue = (value) => {
    try {
        return Array.isArray(value);
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 225: a revoked callable proxy throws on
// prototype-touching probes; check liveness guarded.
const isLiveFunction = (value) => {
    try {
        return typeof value === 'function' && Object.getPrototypeOf(value) !== undefined;
    }
    catch {
        return false;
    }
};
const isRecord = (value) => {
    // HB-1004 addenda 254/255: the probe runs guarded — a
    // revoked payload proxy takes the structured refusal
    // instead of a raw TypeError out of Array.isArray.
    try {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 254: catch-block KernelError classification
// guarded the same way (instanceof throws on a revoked
// caught value inside the catch that produces the verdict).
const isKernelErrorValue = (error) => {
    try {
        return error instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
// HB-1004 addendum 255: the picture gate's instanceof probe
// threw raw on a revoked imageBytes proxy.
const isByteArray = (value) => {
    try {
        return value instanceof Uint8Array;
    }
    catch {
        return false;
    }
};
/** HB-982 addendum 114: longest channel display text (name/description) surfaced — the group display cap (4096) the metadata text never took. */
const MAX_NEWSLETTER_TEXT_LENGTH = 4096;
/** HB-1004 addendum 362 (fix1555): total fragment text one binary metadata walk accumulates. */
const MAX_BINARY_METADATA_FRAGMENT_CHARS = 262_144;
/** HB-1018 addendum 96 display alphabet (see groups): C0/DEL/C1 controls and bidi embedding/override/isolate controls state no display text; tab/newline description formatting stays legal. */
const DISPLAY_TEXT_FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
/**
 * HB-982 addendum 140 / HB-1018 addendum 99 (newsletter slice):
 * outbound display text takes the same bound the metadata
 * parser applies inbound — the 4096 cap and the display
 * alphabet. A name is trim-nonempty display text; a
 * description may be the empty clear shape, so its bound is
 * the cap and alphabet alone.
 */
const reqDisplayText = (value, message) => {
    const text = reqNonBlank(value, message);
    if (text.length > MAX_NEWSLETTER_TEXT_LENGTH || DISPLAY_TEXT_FORBIDDEN.test(text)) {
        throw new errors_js_1.KernelError('service/invalid-request', message, {});
    }
    return text;
};
const assertDisplayTextBound = (value, message) => {
    if (value.length > MAX_NEWSLETTER_TEXT_LENGTH || DISPLAY_TEXT_FORBIDDEN.test(value)) {
        throw new errors_js_1.KernelError('service/invalid-request', message, {});
    }
};
/** HB-1018 addendum 98: longest country label the pending-invites request carries. */
const MAX_COUNTRY_LENGTH = 256;
/**
 * HB-1018 addendum 98: a caller-supplied user address binds
 * canonically at the boundary — user domains only (PN/LID),
 * canonical decimal userpart, device suffix dropped. A
 * group address or a bare digit string names no user and
 * is refused; the wire carries the canonical spelling.
 */
const canonicalUserJid = (value, message) => {
    if (typeof value !== 'string') {
        throw new errors_js_1.KernelError('service/invalid-request', message, {});
    }
    const kind = (0, identity_js_1.classifyAddress)(value);
    const parsed = kind === 'user-pn' || kind === 'user-lid' ? (0, jid_js_1.parseJid)(value) : undefined;
    if (parsed === undefined || !CANONICAL_NEWSLETTER_USER.test(parsed.user)) {
        throw new errors_js_1.KernelError('service/invalid-request', message, {});
    }
    return `${parsed.user}@${parsed.server}`;
};
/**
 * Strict non-negative integer parse for server-supplied values
 * that are surfaced to the host as facts (HB-888, mirroring the
 * HB-856/HB-859 helper in notifications.ts): unlike sanitizeInt,
 * which collapses garbage to its fallback, a value that is not a
 * finite non-negative number (or a non-empty string that parses
 * to one) is rejected as undefined, so the caller can refuse the
 * payload instead of surfacing a fabricated 0 the server never
 * sent.
 */
const strictNonNegativeInt = (value) => {
    // HB-888 add. 2: only a plain decimal integer states a count or a
    // stamp. Number() alone would also accept hex ('0x10'),
    // fractions ('1.5'), exponents ('1e3'), whitespace (' ' -> 0)
    // and unsafe integers (rounded), and truncating or clamping
    // those would fabricate a value the server never sent — the
    // same decimal-strict shape the group/community parsers use.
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
 * HB-974 addendum 44: an epoch-second field shares the tree's one
 * wire-epoch ceiling (2100-01-01) — a creation stamp past it
 * (MAX_SAFE included) is not a stated fact, the groups
 * strictEpochSeconds judgement mirrored here.
 */
const MAX_EPOCH_SECONDS = 4_102_444_800;
const strictEpochSeconds = (value) => {
    const parsed = strictNonNegativeInt(value);
    return parsed !== undefined && parsed <= MAX_EPOCH_SECONDS ? parsed : undefined;
};
// HB-1004 addendum 136: read one payload field, converting a
// throwing getter into the structured invalid-response refusal.
const hostRead = (read) => {
    try {
        return read();
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter payload could not be read (an accessor threw)', {});
    }
};
const stringField = (record, key) => {
    const value = hostRead(() => record[key]);
    // HB-1018 addendum 61: an inbound lone-surrogate text field
    // states nothing — it is omitted like an absent one.
    return typeof value === 'string' && value.length > 0 && !(0, safe_render_js_1.hasLoneSurrogate)(value) ? value : undefined;
};
/**
 * Channel identity from a Mex payload field (HB-888 addendum 3 /
 * HB-657 addendum 5): a bare digit id and the full channel JID
 * name the same channel; anything else — another domain, a
 * blank, a non-digit user part — names no channel at all.
 * Returns the canonical JID form.
 * HB-849 addendum 14: the digit check alone let a leading-zero
 * or overlong id surface verbatim as a ghost channel no
 * canonical lookup could match. The payload side binds
 * strictly, like the notification side: the userpart must
 * already be canonical decimal (a device suffix drops into the
 * canonical form, as the sender binding does).
 */
const channelJidField = (value) => {
    if (typeof value !== 'string') {
        return undefined;
    }
    if (/^\d+$/.test(value)) {
        return CANONICAL_NEWSLETTER_USER.test(value) ? `${value}@newsletter` : undefined;
    }
    if ((0, identity_js_1.classifyAddress)(value) !== 'newsletter') {
        return undefined;
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    return parsed !== undefined && CANONICAL_NEWSLETTER_USER.test(parsed.user) ? `${parsed.user}@newsletter` : undefined;
};
/** A user address from a Mex payload field: user domains with a digit user part only. */
const userJidField = (value) => {
    if (typeof value !== 'string') {
        return undefined;
    }
    const kind = (0, identity_js_1.classifyAddress)(value);
    if (kind !== 'user-pn' && kind !== 'user-lid') {
        return undefined;
    }
    // HB-849 addendum 29: the digit check alone surfaced the
    // value verbatim — a leading-zero, device-form or
    // >32-digit spelling surfaced as a ghost userId no
    // canonical lookup could match, and the pending-invite
    // dedupe split one person across spellings. The field
    // binds to the canonical decimal userpart (a device
    // suffix drops into the canonical form, like
    // channelJidField above); a non-canonical spelling is
    // omitted.
    const parsed = (0, jid_js_1.parseJid)(value);
    return parsed !== undefined && CANONICAL_NEWSLETTER_USER.test(parsed.user) ? `${parsed.user}@${parsed.server}` : undefined;
};
/** Viewer roles the metadata record carries (HB-888 addendum 3). */
const RECORDED_VIEWER_ROLES = new Set(['ADMIN', 'GUEST', 'OWNER', 'SUBSCRIBER']);
/** Mute states the metadata record carries (HB-888 addendum 3). */
const RECORDED_MUTE_STATES = new Set(['ON', 'OFF']);
/** Pending-invite states the record carries (HB-657 addendum 5). */
const RECORDED_INVITE_STATES = new Set(['pending']);
/** Message stanza types this tree records (the stanzaTypeFor set): a fetched ref's type outside it is omitted (HB-657 addendum 6). */
const RECORDED_MESSAGE_REF_TYPES = new Set(['text', 'media', 'reaction', 'poll', 'event']);
/**
 * HB-1084: decode a binary (non-JSON) newsletter
 * metadata payload — the WMex binary form a metadata
 * answer can arrive in. The binary node encoding
 * embeds its strings verbatim, so the decoder scans
 * the payload recursively (bounded) for the channel
 * identity: exactly one distinct 120363… channel id
 * must be stated (the donor's recoverNewsletterId
 * rule), a VERIFIED/UNVERIFIED token states the
 * verification when exactly one is present, and a
 * stated name attribute surfaces under the same
 * display bound as the JSON parser. Zero or several
 * channel ids refuse: guessing an identity would mint
 * metadata for a channel the payload never named.
 */
const decodeBinaryNewsletterMetadata = (raw) => {
    const fragments = [];
    const names = [];
    let examined = 0;
    // HB-1004 addendum 362 (fix1555): the walk's own
    // probes ran raw — `instanceof` and `Array.isArray`
    // on a revoked child, and `value.slice` on a
    // hostile array, escaped as raw TypeErrors, and
    // the fragments could accumulate ~4096 x 8192
    // chars with no total cap. Every probe takes the
    // guarded shape this file already uses, array
    // children read by bounded index, and the
    // accumulated fragment text caps in total.
    let fragmentChars = 0;
    const pushFragment = (fragment) => {
        if (fragmentChars >= MAX_BINARY_METADATA_FRAGMENT_CHARS) {
            return;
        }
        const kept = fragment.slice(0, MAX_BINARY_METADATA_FRAGMENT_CHARS - fragmentChars);
        fragmentChars += kept.length;
        fragments.push(kept);
    };
    const walk = (value, depth) => {
        examined += 1;
        if (examined > 4096 || depth > 16) {
            return;
        }
        if (typeof value === 'string') {
            pushFragment(value.slice(0, 8192));
            return;
        }
        if (isByteArray(value)) {
            try {
                pushFragment(new TextDecoder('utf-8', { fatal: false }).decode(value.subarray(0, 65536)));
            }
            catch {
                // An undecodable byte run states no identity.
            }
            return;
        }
        if (isArrayValue(value)) {
            let length;
            try {
                length = value.length;
            }
            catch {
                return;
            }
            const bounded = Number.isSafeInteger(length) && length > 0 ? Math.min(length, 256) : 0;
            for (let index = 0; index < bounded; index += 1) {
                let entry;
                try {
                    entry = value[index];
                }
                catch {
                    return;
                }
                walk(entry, depth + 1);
            }
            return;
        }
        if (isRecord(value)) {
            // HB-982 addendum 201 (fix1670): Object.entries
            // materialised every own-enumerable pair before
            // the slice — getters past the 64-key window ran
            // (host side effects the walk never asked for),
            // and one throwing discarded the identity the
            // first keys stated. Keys enumerate without
            // invoking getters; values read per key under
            // the array branch's guard, first 64 keys only,
            // and a throwing value read skips that entry
            // instead of the whole record.
            let keys;
            try {
                keys = Object.keys(value);
            }
            catch {
                return;
            }
            const bounded = Math.min(keys.length, 64);
            for (let index = 0; index < bounded; index += 1) {
                const key = keys[index];
                let entry;
                try {
                    entry = value[key];
                }
                catch {
                    continue;
                }
                if (key === 'name' && typeof entry === 'string' && names.length < 64) {
                    names.push(entry.slice(0, MAX_NEWSLETTER_TEXT_LENGTH + 1));
                }
                walk(entry, depth + 1);
            }
        }
    };
    walk(raw, 0);
    const channelIds = new Set();
    for (const fragment of fragments) {
        for (const match of fragment.matchAll(/120363\d{5,29}@newsletter/g)) {
            channelIds.add(match[0]);
        }
        for (const match of fragment.matchAll(/(?<!\d)120363\d{5,29}(?!\d|@)/g)) {
            channelIds.add(`${match[0]}@newsletter`);
        }
    }
    const [onlyId] = [...channelIds];
    if (channelIds.size !== 1 || onlyId === undefined) {
        throw new errors_js_1.KernelError('service/invalid-response', 'binary newsletter metadata payload did not state exactly one channel id', {
            candidates: channelIds.size
        });
    }
    const metadata = { id: onlyId };
    const verifications = new Set();
    for (const fragment of fragments) {
        for (const match of fragment.matchAll(/\b(VERIFIED|UNVERIFIED)\b/g)) {
            verifications.add(match[1]);
        }
    }
    if (verifications.size === 1) {
        metadata.verification = [...verifications][0];
    }
    const name = names.find((candidate) => candidate.trim().length > 0 && candidate.length <= MAX_NEWSLETTER_TEXT_LENGTH && !DISPLAY_TEXT_FORBIDDEN.test(candidate) && !(0, safe_render_js_1.hasLoneSurrogate)(candidate));
    if (name !== undefined) {
        metadata.name = name;
    }
    return metadata;
};
exports.decodeBinaryNewsletterMetadata = decodeBinaryNewsletterMetadata;
const parseNewsletterMetadata = (raw) => {
    // fix2227 (HB-888 addendum 5): a payload carrying a
    // definitive refusal field stated the channel
    // answer failed — no metadata mints from the
    // lawful fields beside the refusal, in either the
    // record or the binary shape.
    if (hasDefinitiveRefusalField(raw)) {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata payload carried a definitive refusal field', {});
    }
    // HB-1084: a binary payload (bytes, or a binary node)
    // takes the binary decoder instead of the JSON
    // record path.
    // HB-1004 addendum 361 (fix1554): the gate itself
    // read raw — `instanceof` on a revoked proxy and a
    // throwing tag getter escaped as raw TypeError/
    // Error before the guarded snapshot below ever
    // ran. The byte probe and the tag read take the
    // same guards as the snapshot, so an unreadable
    // payload takes the structured verdict.
    let rawTag;
    try {
        rawTag = isRecord(raw) ? raw.tag : undefined;
    }
    catch {
        rawTag = undefined;
    }
    if (isByteArray(raw) || typeof rawTag === 'string') {
        return (0, exports.decodeBinaryNewsletterMetadata)(raw);
    }
    if (!isRecord(raw)) {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata payload was not an object', {});
    }
    // HB-1004 addendum 67: snapshot every field exactly once. Raw,
    // thread and picture fields used to be re-read per branch, so a
    // flipping getter could drop a valid picture silently or
    // substitute a different id after the presence check.
    // HB-1004 addendum 129: the snapshot reads are guarded — a
    // throwing payload getter (id above all) escaped raw
    // instead of the structured invalid-response verdict.
    let threadRaw;
    let viewerRaw;
    let idRaw;
    try {
        threadRaw = raw.thread_metadata;
        viewerRaw = raw.viewer_metadata;
        idRaw = raw.id;
    }
    catch {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata payload could not be read', {});
    }
    const thread = isRecord(threadRaw) ? threadRaw : undefined;
    // fix2227 (HB-888 addendum 5): a thread record
    // carrying a definitive refusal field stated its
    // channel facts did not land — the answer refuses
    // whole, like a malformed payload, instead of
    // minting metadata from the refused thread or
    // falling back around the sender's verdict.
    if (thread !== undefined && hasDefinitiveRefusalField(thread)) {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata thread carried a definitive refusal field', {});
    }
    const viewer = isRecord(viewerRaw) ? viewerRaw : undefined;
    // HB-888 addendum 3: the id is the channel identity every
    // consumer trusts (subscribed list, create emit, invite
    // resolution) — a group or foreign-domain id, or a blank,
    // minted metadata for a channel that does not exist.
    const id = channelJidField(idRaw);
    if (!id) {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata payload carried no channel id', {});
    }
    let threadPictureRaw;
    let rawPictureRaw;
    let threadSubscribers;
    let rawSubscribers;
    let threadCreation;
    let rawCreation;
    let threadNameRaw;
    let rawNameRaw;
    let threadDescriptionRaw;
    let rawDescriptionRaw;
    let threadInviteRaw;
    let rawInviteRaw;
    let threadVerificationRaw;
    let rawVerificationRaw;
    let viewerMuteRaw;
    let rawMuteStateRaw;
    let viewerRoleRaw;
    try {
        threadPictureRaw = thread?.picture;
        rawPictureRaw = raw.picture;
        threadSubscribers = thread?.subscribers_count;
        rawSubscribers = raw.subscribers;
        threadCreation = thread?.creation_time;
        rawCreation = raw.creation_time;
        threadNameRaw = thread?.name;
        rawNameRaw = raw.name;
        threadDescriptionRaw = thread?.description;
        rawDescriptionRaw = raw.description;
        threadInviteRaw = thread?.invite;
        rawInviteRaw = raw.invite;
        threadVerificationRaw = thread?.verification;
        rawVerificationRaw = raw.verification;
        viewerMuteRaw = viewer?.mute;
        rawMuteStateRaw = raw.mute_state;
        viewerRoleRaw = viewer?.role;
    }
    catch {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata payload could not be read', {});
    }
    const textValue = (value) => {
        // fix2227 (HB-888 addendum 5): a text record
        // carrying a definitive refusal field stated
        // its text did not land — the payload refuses
        // whole rather than surfacing the refused
        // name/description or falling back around it.
        if (isRecord(value) && hasDefinitiveRefusalField(value)) {
            throw new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata text carried a definitive refusal field', {});
        }
        // HB-1004 addendum 129: a nested text getter that throws
        // reads as absent, never a raw escape.
        try {
            return isRecord(value) ? stringField(value, 'text') : typeof value === 'string' && !(0, safe_render_js_1.hasLoneSurrogate)(value) ? value : undefined;
        }
        catch {
            return undefined;
        }
    };
    const stringValue = (value) => typeof value === 'string' && value.length > 0 && !(0, safe_render_js_1.hasLoneSurrogate)(value) ? value : undefined;
    // HB-982 addendum 114: name/description surfaced whole at
    // any length (a 100.000-char name passed) while every
    // other display surface caps at 4096. Display text takes
    // the cap and the display alphabet; an overlong or
    // control-bearing value counts as absent, like every
    // other unbound field in this parser.
    const displayTextValue = (value) => {
        const text = textValue(value) ?? stringValue(value);
        // HB-1018 addendum 104: a trim-empty text states
        // nothing — a blank thread name used to win over the
        // flat name behind it and a blank description
        // surfaced as fact. Blank counts as absent, so the
        // per-field fallback answers.
        return text !== undefined && text.trim().length > 0 && text.length <= MAX_NEWSLETTER_TEXT_LENGTH && !DISPLAY_TEXT_FORBIDDEN.test(text)
            ? text
            : undefined;
    };
    // Each field resolves independently: a thread field that is present
    // wins, and one that is absent falls back to the flat field, so a
    // partial thread_metadata never discards flat data wholesale.
    // HB-609 addendum 118: the picture candidates stay a list —
    // the thread record used to win the whole slot by mere
    // presence, so a thread picture with an unbound path/id
    // discarded a valid flat picture wholesale. Each picture
    // field now resolves per candidate below, thread first.
    const pictureCandidates = [threadPictureRaw, rawPictureRaw].filter((candidate) => isRecord(candidate));
    const subscribersRaw = threadSubscribers ?? rawSubscribers;
    const creationRaw = threadCreation ?? rawCreation;
    const metadata = { id };
    // HB-896 addendum 2: name was always filled, with ''
    // when the payload stated no usable name — a consumer
    // could not tell a nameless channel from one the
    // server named empty. Like description/invite, an
    // absent or unbound name is omitted.
    const name = displayTextValue(threadNameRaw) ?? displayTextValue(rawNameRaw);
    if (name !== undefined) {
        metadata.name = name;
    }
    const description = displayTextValue(threadDescriptionRaw) ?? displayTextValue(rawDescriptionRaw);
    if (description !== undefined) {
        metadata.description = description;
    }
    // HB-982 addendum 114: the invite surfaced verbatim at
    // any length and shape. It binds to the invite shape
    // the resolver accepts (a code, or a link carrying one,
    // within the invite length cap); anything else names no
    // invite and is omitted.
    // HB-609 addendum 118: the invite resolves to the first
    // candidate that BINDS — presence alone used to win the
    // slot, so an unbound thread invite ('not a code!')
    // shadowed the valid flat invite behind it.
    let invite;
    for (const inviteCandidate of [stringValue(threadInviteRaw), stringValue(rawInviteRaw)]) {
        if (inviteCandidate === undefined) {
            continue;
        }
        try {
            (0, exports.extractNewsletterInviteCode)(inviteCandidate);
            invite = inviteCandidate;
            break;
        }
        catch {
            // Unbound candidate: the next one answers.
        }
    }
    if (invite !== undefined) {
        metadata.invite = invite;
    }
    if (creationRaw !== undefined) {
        // HB-888 add. 1: sanitizeInt collapsed a present-but-garbage
        // creation time ("abc", -5, null) to its 0 fallback,
        // fabricating "created at epoch". A value that is not a
        // finite non-negative integer refuses the payload instead,
        // like getSubscribers (HB-888) does for its count.
        // HB-974 addendum 44: a stamp past the shared epoch
        // ceiling is unusable the same way.
        const creation = strictEpochSeconds(creationRaw);
        if (creation === undefined) {
            throw new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata payload carried an unusable creation time', {});
        }
        metadata.creationTime = creation;
    }
    if (subscribersRaw !== undefined) {
        // HB-888 add. 1: same collapse as creationTime — a garbage
        // subscribers count used to surface as a fabricated 0.
        const subscribers = strictNonNegativeInt(subscribersRaw);
        if (subscribers === undefined) {
            throw new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata payload carried an unusable subscribers count', {});
        }
        metadata.subscribers = subscribers;
    }
    if (pictureCandidates.length > 0) {
        // HB-878 addendum 24: the picture locator surfaced
        // verbatim — a traversal path ('/v/../../etc/passwd')
        // and 100k locators reached the host with no
        // downloader gate. The direct path surfaces only
        // when the media predicate the downloader enforces
        // accepts it, and the picture id only as a clean
        // identifier; anything else is omitted like every
        // other unbound field in this parser. The reads are
        // guarded like the snapshot above. HB-609 addendum
        // 118: each field is judged per candidate (thread,
        // then flat), so an unbound thread path/id no longer
        // discards the valid flat one.
        // HB-878 addendum 32 (fix1672): the picture locator is
        // a server-issued direct_path — the plain predicate
        // refused its auth query and full-URL form, so the
        // picture vanished from metadata the downloader
        // could have fetched. The normalised form surfaces.
        let directPath;
        for (const candidate of pictureCandidates.flatMap((picture) => [
            stringValue(hostRead(() => picture.direct_path)),
            stringValue(hostRead(() => picture.directPath))
        ])) {
            if (candidate === undefined) {
                continue;
            }
            directPath = (0, media_js_1.normalizeServerIssuedDirectPath)(candidate);
            if (directPath !== undefined) {
                break;
            }
        }
        if (directPath !== undefined) {
            metadata.pictureDirectPath = directPath;
        }
        const pictureId = pictureCandidates
            .map((picture) => hostRead(() => picture.id))
            .find((candidate) => (0, iq_js_1.isCleanIdentifier)(candidate));
        if (pictureId !== undefined) {
            metadata.pictureId = pictureId;
        }
    }
    // HB-982 addendum 114: verification is a stated token,
    // not free text — it binds to the clean-identifier
    // shape (bounded, no whitespace/control bytes) like
    // every other token this parser surfaces.
    // HB-609 addendum 118: verification likewise resolves
    // to the first candidate that binds — an unbound thread
    // value shadowed a valid flat 'verified'.
    const verification = [stringValue(threadVerificationRaw), stringValue(rawVerificationRaw)].find((candidate) => (0, iq_js_1.isCleanIdentifier)(candidate));
    if (verification !== undefined) {
        metadata.verification = verification;
    }
    // HB-888 addendum 3: role and mute state are recorded
    // value sets, not free text — an unrecorded value is
    // omitted (the role gate downstream fails closed on a
    // missing role) instead of surfacing as fact.
    // HB-609 addendum 94: the presence of a viewer record
    // shadowed the flat mute_state wholesale — a viewer record
    // carrying only a role dropped a stated mute fact. Mute
    // resolves per-field like every other field here: a bound
    // viewer value wins, else the flat value answers.
    const viewerMute = stringValue(viewerMuteRaw);
    const flatMute = stringValue(rawMuteStateRaw);
    const muteState = viewerMute !== undefined && RECORDED_MUTE_STATES.has(viewerMute)
        ? viewerMute
        : flatMute !== undefined && RECORDED_MUTE_STATES.has(flatMute)
            ? flatMute
            : undefined;
    if (muteState !== undefined) {
        metadata.muteState = muteState;
    }
    const viewerRole = viewer ? stringValue(viewerRoleRaw) : undefined;
    if (viewerRole !== undefined && RECORDED_VIEWER_ROLES.has(viewerRole)) {
        metadata.viewerRole = viewerRole;
    }
    return metadata;
};
exports.parseNewsletterMetadata = parseNewsletterMetadata;
/** Cap on insight entries taken from one answer (invariant A: every collection is bounded). */
const MAX_INSIGHT_ENTRIES = 256;
/** Cap on pending invites taken from one answer (invariant A). */
const MAX_PENDING_INVITES = 1024;
/**
 * Normalise an insights answer (D-0671-D1): the payload is either an
 * array of `{ metric | metric_id | id, value }` entries or an object
 * carrying that array under `insights`. Anything else — and any
 * entry without a usable metric id or numeric value — is a
 * structured refusal, never a fabricated empty result.
 */
/**
 * HB-1018 addendum 108: one metric-label domain for the
 * request and the response — the request accepted
 * internal-space labels the response parser then
 * rejected whole. A metric label is trim-nonempty,
 * within the request cap, and free of control, C1,
 * bidi, zero-width, and lone-surrogate bytes; internal
 * spaces stay legal on both sides.
 * HB-896 addendum 2: the label is still an identifier
 * (addendum 1), so punctuation outside the identifier
 * set refuses — the addendum-108 domain let 'bad
 * metric!' surface as a metric name. A label is
 * letters/digits with internal spaces and the
 * identifier punctuation '_', '-' and '.', never
 * edged by a space.
 */
const isInsightMetricLabel = (value) => typeof value === 'string' &&
    value.trim().length > 0 &&
    value === value.trim() &&
    value.length <= 256 &&
    !(0, safe_render_js_1.hasLoneSurrogate)(value) &&
    /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(value);
const parseNewsletterInsights = (raw) => {
    // HB-1004 addendum 60: snapshot raw.insights once — the guard
    // and the value used to be two reads a getter could flip.
    const insightsRaw = hostRead(() => (isRecord(raw) ? raw.insights : undefined));
    const list = isArrayValue(insightsRaw) ? insightsRaw : raw;
    if (!isArrayValue(list)) {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter insights payload was not a list', {});
    }
    // fix2228 (HB-896 addendum 3): an envelope or list
    // carrying a definitive refusal field stated the
    // answer failed — no reading surfaces from beside
    // the refusal; the payload refuses whole, like a
    // malformed entry.
    if (hasDefinitiveRefusalField(raw) || hasDefinitiveRefusalField(list)) {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter insights payload carried a definitive refusal field', {});
    }
    // HB-982 addendum 68: the cap counts unique validated
    // metrics — slicing the raw list first let 256 copies of
    // one metric shadow the distinct tail behind them. A
    // separate examined budget bounds the scan; a malformed
    // entry still refuses the whole answer, as before.
    const insights = [];
    // HB-795 add. 19: one metric answered twice surfaced as
    // two readings (the later value riding as a second
    // fact). The first reading per metric wins.
    const seenMetrics = new Set();
    let examinedInsights = 0;
    // HB-1004 addendum 254: the walk itself ran outside
    // any guard — a throwing iterator/element getter
    // escaped raw instead of this parser's verdict.
    try {
        for (const entry of list) {
            examinedInsights++;
            if (examinedInsights > MAX_INSIGHT_ENTRIES * 64) {
                break;
            }
            if (!isRecord(entry)) {
                throw new errors_js_1.KernelError('service/invalid-response', 'newsletter insights entry was not an object', {});
            }
            // fix2228 (HB-896 addendum 3): an entry
            // carrying a definitive refusal field stated
            // its reading was never measured.
            if (hasDefinitiveRefusalField(entry)) {
                throw new errors_js_1.KernelError('service/invalid-response', 'newsletter insights entry carried a definitive refusal field', {});
            }
            // HB-1004 addendum 67: snapshot each entry field once —
            // metric used to be read for the type check and again by
            // stringField, so a flip changed the accepted metric.
            const metricField = hostRead(() => entry.metric);
            const metricIdField = hostRead(() => entry.metric_id);
            const idField = hostRead(() => entry.id);
            const metricRaw = metricField ?? metricIdField ?? idField;
            // HB-896 addendum 1: a metric id is an identifier —
            // a blank or control-bearing string (' ', 'a\x07b')
            // used to surface as a metric name beside the real
            // readings. The string form takes the clean-
            // identifier binding every other id in this module
            // carries; the numeric form already takes its
            // non-negative safe-integer domain below.
            const stringValue = (value) => (isInsightMetricLabel(value) ? value : undefined);
            // HB-974 addendum 11: a numeric metric id in the
            // answer takes the request-side domain — a negative
            // or fractional number is not an id, and stringifying
            // it fabricated one.
            const metric = typeof metricRaw === 'number' && Number.isSafeInteger(metricRaw) && metricRaw >= 0
                ? String(metricRaw)
                : stringValue(metricField) ?? stringValue(metricIdField) ?? stringValue(idField);
            const valueRaw = hostRead(() => entry.value);
            if (metric === undefined || metric.length === 0 || (typeof valueRaw !== 'number' && typeof valueRaw !== 'string')) {
                throw new errors_js_1.KernelError('service/invalid-response', 'newsletter insights entry carried no metric id or numeric value', {});
            }
            // HB-896: sanitizeInt collapsed a present-but-garbage value
            // ("abc", -5, null) to its 0 fallback, fabricating a "0"
            // reading for a metric that was never measured. A value that
            // is not a finite non-negative integer refuses the entry
            // instead, like getSubscribers (HB-888) does for its count.
            const value = strictNonNegativeInt(valueRaw);
            if (value === undefined) {
                throw new errors_js_1.KernelError('service/invalid-response', 'newsletter insights entry carried an unusable numeric value', {});
            }
            if (seenMetrics.has(metric)) {
                continue;
            }
            seenMetrics.add(metric);
            insights.push({ metric, value });
            if (insights.length >= MAX_INSIGHT_ENTRIES) {
                break;
            }
        }
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter insights payload could not be read (an accessor threw)', {});
    }
    return insights;
};
exports.parseNewsletterInsights = parseNewsletterInsights;
/**
 * Normalise a pending-invites answer (D-0671-D1): the payload is
 * either an array of invite entries or an object carrying that
 * array under `invites`. An entry that is not an object is a
 * structured refusal; string fields are taken only when present.
 */
const parseNewsletterPendingInvites = (raw) => {
    const invitesRaw = hostRead(() => (isRecord(raw) ? raw.invites : undefined));
    const list = isArrayValue(invitesRaw) ? invitesRaw : raw;
    if (!isArrayValue(list)) {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter pending invites payload was not a list', {});
    }
    // fix2228 (HB-896 addendum 3): an envelope or list
    // carrying a definitive refusal field stated the
    // answer failed — no invite surfaces from beside
    // the refusal.
    if (hasDefinitiveRefusalField(raw) || hasDefinitiveRefusalField(list)) {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter pending invites payload carried a definitive refusal field', {});
    }
    const invites = [];
    // HB-795 add. 19: the same invite listed twice surfaced
    // twice. Invites dedupe by their bound identity (jid,
    // else the bound-field tuple) — first copy wins.
    // HB-982 addendum 68: the cap counts invites that pass
    // the bound-field filter, deduplicated — slicing the
    // raw list first let 1024 unbound entries shadow the
    // one real invite behind them. A separate examined
    // budget bounds the scan.
    // HB-795 addendum 67: the dedupe key stopped at the
    // channel jid — two invites for one channel naming
    // DIFFERENT users are two invites, and a sparse {jid}
    // entry shadowed the rich {jid, user_id, state} copy
    // behind it. Identity is the bound tuple: entries
    // key by (jid, userId), a sparse entry completes from
    // a later rich copy of the same invite (first stated
    // per field wins, the addendum 66 discipline), and
    // distinct users stay distinct entries.
    const invitesByJidUser = new Map();
    const sparseInviteByJid = new Map();
    const inviteJidsPresent = new Set();
    const stateOnlyInvites = new Set();
    let examinedInvites = 0;
    // HB-1004 addendum 254: the walk itself ran outside
    // any guard — a throwing iterator/element getter
    // escaped raw instead of this parser's verdict.
    try {
        for (const entry of list) {
            examinedInvites++;
            if (examinedInvites > MAX_PENDING_INVITES * 64) {
                break;
            }
            if (!isRecord(entry)) {
                throw new errors_js_1.KernelError('service/invalid-response', 'newsletter pending invite entry was not an object', {});
            }
            // fix2228 (HB-896 addendum 3): an entry
            // carrying a definitive refusal field stated
            // its invite did not land.
            if (hasDefinitiveRefusalField(entry)) {
                throw new errors_js_1.KernelError('service/invalid-response', 'newsletter pending invite entry carried a definitive refusal field', {});
            }
            // HB-657 addendum 5: every field is bound to its
            // domain/value set — a group jid, a channel userId or
            // an unrecorded state forwarded verbatim made the
            // host act on an invite that names nobody. A field
            // that does not bind is omitted, and an entry left
            // with nothing bound is skipped, never forwarded as
            // an empty invite.
            const invite = {};
            const jid = channelJidField(hostRead(() => entry['jid'])) ?? channelJidField(hostRead(() => entry['newsletter_id'])) ?? channelJidField(hostRead(() => entry['id']));
            if (jid !== undefined) {
                invite.jid = jid;
            }
            const userId = userJidField(hostRead(() => entry['user_id'])) ?? userJidField(hostRead(() => entry['userId']));
            if (userId !== undefined) {
                invite.userId = userId;
            }
            const state = stringField(entry, 'state');
            if (state !== undefined && RECORDED_INVITE_STATES.has(state)) {
                invite.state = state;
            }
            if (invite.jid !== undefined || invite.userId !== undefined || invite.state !== undefined) {
                let pushed = false;
                if (invite.userId !== undefined) {
                    // HB-795 addendum 79: the invite key folds
                    // the userId's hosted class — one invite
                    // naming its user plain and hosted split
                    // into two records and the merge below
                    // never met. The first stated userId
                    // form stays on the record.
                    const inviteKey = `${invite.jid ?? ''}|${(0, identity_js_1.userIdentityKeyOf)(invite.userId)}`;
                    const existing = invitesByJidUser.get(inviteKey);
                    if (existing !== undefined) {
                        if (existing.jid === undefined && invite.jid !== undefined) {
                            existing.jid = invite.jid;
                            inviteJidsPresent.add(invite.jid);
                        }
                        if (existing.state === undefined && invite.state !== undefined) {
                            existing.state = invite.state;
                        }
                    }
                    else if (invite.jid !== undefined && sparseInviteByJid.has(invite.jid)) {
                        const sparse = sparseInviteByJid.get(invite.jid);
                        sparse.userId = invite.userId;
                        if (sparse.state === undefined && invite.state !== undefined) {
                            sparse.state = invite.state;
                        }
                        sparseInviteByJid.delete(invite.jid);
                        invitesByJidUser.set(inviteKey, sparse);
                    }
                    else {
                        invitesByJidUser.set(inviteKey, invite);
                        if (invite.jid !== undefined) {
                            inviteJidsPresent.add(invite.jid);
                        }
                        invites.push(invite);
                        pushed = true;
                    }
                }
                else if (invite.jid !== undefined) {
                    if (inviteJidsPresent.has(invite.jid)) {
                        const sparse = sparseInviteByJid.get(invite.jid);
                        if (sparse !== undefined && sparse.state === undefined && invite.state !== undefined) {
                            sparse.state = invite.state;
                        }
                    }
                    else {
                        inviteJidsPresent.add(invite.jid);
                        sparseInviteByJid.set(invite.jid, invite);
                        invites.push(invite);
                        pushed = true;
                    }
                }
                else if (invite.state !== undefined && !stateOnlyInvites.has(invite.state)) {
                    stateOnlyInvites.add(invite.state);
                    invites.push(invite);
                    pushed = true;
                }
                if (pushed && invites.length >= MAX_PENDING_INVITES) {
                    break;
                }
            }
        }
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter pending invites payload could not be read (an accessor threw)', {});
    }
    return invites;
};
exports.parseNewsletterPendingInvites = parseNewsletterPendingInvites;
/** The recorded batch actions (D-1698-C); any other caller-supplied value is refused at the boundary. */
const NEWSLETTER_BATCH_ACTIONS = ['follow', 'unfollow', 'mute', 'unmute', 'delete'];
/** Cap on channels in one batch action (recorded donor bound, D-1698-C). */
exports.MAX_NEWSLETTER_BATCH = 100;
/** Default delay between batch actions in ms (recorded donor default, D-1698-C). */
exports.NEWSLETTER_BATCH_DEFAULT_DELAY_MS = 550;
/** Cap on entries taken from one subscribed-list answer (invariant A). */
const MAX_SUBSCRIBED_ENTRIES = 1024;
/** 32-bit timer ceiling: a larger setTimeout delay overflows to ~1 ms (HB-963 add. 1). */
const MAX_TIMER_MS = 2_147_483_647;
/**
 * Normalise a subscribed-list answer (D-1698-C): the payload is
 * either an array of channel metadata entries or an object carrying
 * that array under `newsletters` / `subscribed`. Each entry is
 * normalised by the same metadata parser as every other channel
 * answer, so a malformed entry is a structured refusal.
 */
const parseNewsletterSubscribedList = (raw) => {
    const newslettersRaw = hostRead(() => (isRecord(raw) ? raw.newsletters : undefined));
    const subscribedRaw = hostRead(() => (isRecord(raw) ? raw.subscribed : undefined));
    const list = isArrayValue(newslettersRaw) ? newslettersRaw : isArrayValue(subscribedRaw) ? subscribedRaw : raw;
    if (!isArrayValue(list)) {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter subscribed payload was not a list', {});
    }
    // fix2228 (HB-896 addendum 3): an envelope or list
    // carrying a definitive refusal field stated the
    // answer failed — no channel surfaces from beside
    // the refusal. An entry carrying one refuses in
    // the metadata parser each entry already rides.
    if (hasDefinitiveRefusalField(raw) || hasDefinitiveRefusalField(list)) {
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter subscribed payload carried a definitive refusal field', {});
    }
    // HB-982 addendum 68: the cap counts unique parsed
    // channels — slicing the raw list first let 1024 copies
    // of one channel shadow the distinct tail behind them.
    // A separate examined budget bounds the scan; a
    // malformed entry still refuses the whole answer.
    const subscribed = [];
    // HB-795 add. 19: one channel listed twice surfaced
    // twice (the later name riding as a second fact). The
    // first entry per channel id wins.
    const seenChannels = new Set();
    let examinedSubscribed = 0;
    // HB-1004 addendum 254: the walk itself ran outside
    // any guard — a throwing iterator/element getter
    // escaped raw instead of this parser's verdict.
    try {
        for (const entry of list) {
            examinedSubscribed++;
            if (examinedSubscribed > MAX_SUBSCRIBED_ENTRIES * 64) {
                break;
            }
            const metadata = (0, exports.parseNewsletterMetadata)(entry);
            if (seenChannels.has(metadata.id)) {
                continue;
            }
            seenChannels.add(metadata.id);
            subscribed.push(metadata);
            if (subscribed.length >= MAX_SUBSCRIBED_ENTRIES) {
                break;
            }
        }
    }
    catch (error) {
        if (isKernelErrorValue(error)) {
            throw error;
        }
        throw new errors_js_1.KernelError('service/invalid-response', 'newsletter subscribed payload could not be read (an accessor threw)', {});
    }
    return subscribed;
};
exports.parseNewsletterSubscribedList = parseNewsletterSubscribedList;
/**
 * HB-1083: channel post mutation wire facts — the relay
 * stanza for a newsletter post edit carries edit="3"
 * and a revoke edit="8" (the reaction removal's "7" and
 * the ordinary edit's "1" are different operations);
 * the stanza is addressed under the ORIGINAL client
 * message id; an edit carries the replacement as a
 * protocol message (field 12: key 1, type 14, edited
 * message 14 — the same recorded layout the rich edit
 * builder writes); a revoke empties the plaintext.
 */
exports.NEWSLETTER_POST_EDIT_ATTR = '3';
exports.NEWSLETTER_POST_REVOKE_ATTR = '8';
const buildNewsletterEditProto = (channelJid, id, content) => {
    const key = new proto_js_1.ProtoWriter().stringField(1, channelJid).boolField(2, true).stringField(3, id);
    const protocol = new proto_js_1.ProtoWriter().bytesField(1, key.finish()).varintField(2, 14).bytesField(14, (0, message_proto_js_1.buildMessageProto)(content));
    return new proto_js_1.ProtoWriter().bytesField(12, protocol.finish()).finish();
};
/** Build the recorded channel post edit stanza (HB-1083): edit="3", addressed under the original post id, plaintext carrying the edited-message protocol payload. */
const buildNewsletterPostEditNode = (jid, id, content, type) => {
    const channelJid = canonicalNewsletterJid(jid, 'buildNewsletterPostEditNode requires a channel JID');
    const postId = reqNonBlankId(id, 'buildNewsletterPostEditNode requires a non-empty string post id');
    if (content === undefined || content === null) {
        throw new errors_js_1.KernelError('service/invalid-request', 'buildNewsletterPostEditNode requires replacement content', {});
    }
    let stanzaType;
    if (type !== undefined) {
        stanzaType = reqNonBlankId(type, 'buildNewsletterPostEditNode type must be a non-empty string when present');
    }
    else if ((0, message_proto_js_1.contentKindOf)(content) === 'text') {
        stanzaType = 'text';
    }
    else {
        throw new errors_js_1.KernelError('service/invalid-request', `buildNewsletterPostEditNode content of kind "${(0, message_proto_js_1.contentKindOf)(content)}" needs an explicit stanza type (no per-kind mapping is invented)`, { kind: (0, message_proto_js_1.contentKindOf)(content) });
    }
    return {
        tag: 'message',
        attrs: { to: channelJid, id: postId, type: stanzaType, edit: exports.NEWSLETTER_POST_EDIT_ATTR },
        content: [{ tag: 'plaintext', attrs: {}, content: buildNewsletterEditProto(channelJid, postId, content) }]
    };
};
exports.buildNewsletterPostEditNode = buildNewsletterPostEditNode;
/** Build the recorded channel post revoke stanza (HB-1083): edit="8", addressed under the original post id, plaintext emptied. */
const buildNewsletterPostRevokeNode = (jid, id) => {
    const channelJid = canonicalNewsletterJid(jid, 'buildNewsletterPostRevokeNode requires a channel JID');
    const postId = reqNonBlankId(id, 'buildNewsletterPostRevokeNode requires a non-empty string post id');
    return {
        tag: 'message',
        attrs: { to: channelJid, id: postId, edit: exports.NEWSLETTER_POST_REVOKE_ATTR },
        content: [{ tag: 'plaintext', attrs: {}, content: new Uint8Array(0) }]
    };
};
exports.buildNewsletterPostRevokeNode = buildNewsletterPostRevokeNode;
/** HB-795 addendum 88: the reaction-senders list is capped like the other channel lists. */
const MAX_REACTION_SENDERS = 1024;
/**
 * Parse one reaction-senders Mex payload (HB-795 addendum
 * 88). The recorded facts end at the query id, the data
 * path, and the input shape — the response entry naming is
 * not recorded, so this parse accepts only the shapes a
 * sender list can honestly take and fails closed on
 * anything else: a bare array of sender JIDs, or an object
 * carrying the list under a sender-named key, whose entries
 * are JID strings or records stating a string `jid`/`id`.
 * An entry that states neither is a malformed payload, not
 * a sender to guess at; duplicates keep first occurrence.
 */
const parseNewsletterReactionSenders = (payload) => {
    const invalid = () => new errors_js_1.KernelError('service/invalid-response', 'the reaction-senders payload carried no readable sender list', {});
    // HB-849 addendum 37 (fix1556): the shape probes
    // ran raw Array.isArray — a revoked payload or
    // entry escaped as a raw TypeError instead of the
    // structured verdict. The guarded probe answers
    // false and the verdict below speaks.
    let list = payload;
    if (list !== null && typeof list === 'object' && !isArrayValue(list)) {
        const record = list;
        list = undefined;
        for (const key of ['senders', 'sender_list', 'reaction_senders', 'users', 'list']) {
            let value;
            try {
                value = record[key];
            }
            catch {
                throw invalid();
            }
            if (isArrayValue(value)) {
                list = value;
                break;
            }
        }
    }
    if (!isArrayValue(list)) {
        throw invalid();
    }
    // fix2228 (HB-896 addendum 3): an envelope or list
    // carrying a definitive refusal field stated the
    // answer failed — no sender surfaces from beside
    // the refusal.
    if (hasDefinitiveRefusalField(payload) || hasDefinitiveRefusalField(list)) {
        throw invalid();
    }
    // HB-849 addendum 37 (fix1556): the sender binding
    // was length-and-surrogate only — 'not-a-jid' and
    // '123@newsletter' surfaced as reaction senders, a
    // ghost identity no canonical lookup can match,
    // and the examined loop ran unbounded behind the
    // unique-push cap (100,000 duplicates read whole
    // for one sender). A sender binds to a canonical
    // user address (the userJidField judgement, hosted
    // folded); the examined count caps like the
    // sibling lists, and entries read by guarded index.
    const entries = list;
    let entriesLength;
    try {
        entriesLength = entries.length;
    }
    catch {
        throw invalid();
    }
    if (!Number.isSafeInteger(entriesLength) || entriesLength < 0 || entriesLength > MAX_REACTION_SENDERS * 16) {
        throw new errors_js_1.KernelError('service/invalid-response', 'the reaction-senders payload exceeded the examined bound', {});
    }
    // HB-982 addendum 195 (fix1641): the examined bound was
    // judged from the claimed length — a 20000-entry list
    // claiming 3 passed it and surfaced truncated. The walk
    // counts examined entries itself and probes presence
    // past the claimed length, so a shadowed claim cannot
    // shrink the bound.
    const senders = [];
    const seen = new Set();
    let examinedSenders = 0;
    for (let index = 0;; index += 1) {
        if (index >= entriesLength) {
            let present;
            try {
                present = Object.hasOwn(entries, index);
            }
            catch {
                throw invalid();
            }
            if (!present) {
                break;
            }
        }
        examinedSenders += 1;
        if (examinedSenders > MAX_REACTION_SENDERS * 16) {
            throw new errors_js_1.KernelError('service/invalid-response', 'the reaction-senders payload exceeded the examined bound', {});
        }
        let entry;
        try {
            entry = entries[index];
        }
        catch {
            throw invalid();
        }
        // fix2228 (HB-896 addendum 3): an entry carrying
        // a definitive refusal field stated its sender
        // did not land.
        if (hasDefinitiveRefusalField(entry)) {
            throw invalid();
        }
        let sender;
        if (typeof entry === 'string') {
            sender = entry;
        }
        else if (entry !== null && typeof entry === 'object' && !isArrayValue(entry)) {
            const record = entry;
            try {
                sender = typeof record['jid'] === 'string' ? record['jid'] : record['id'];
            }
            catch {
                throw invalid();
            }
        }
        if (typeof sender !== 'string' || sender.length === 0 || sender.length > 256 || (0, safe_render_js_1.hasLoneSurrogate)(sender)) {
            throw invalid();
        }
        const bound = userJidField(sender);
        if (bound === undefined) {
            throw invalid();
        }
        const boundParsed = (0, jid_js_1.parseJid)(bound);
        const canonicalSender = boundParsed === undefined ? bound : `${boundParsed.user}@${(0, identity_js_1.foldedUserServer)(boundParsed.server)}`;
        if (!seen.has(canonicalSender)) {
            seen.add(canonicalSender);
            senders.push(canonicalSender);
            if (senders.length > MAX_REACTION_SENDERS) {
                throw new errors_js_1.KernelError('service/invalid-response', 'the reaction-senders payload exceeded the sender cap', {});
            }
        }
    }
    return senders;
};
exports.parseNewsletterReactionSenders = parseNewsletterReactionSenders;
class NewsletterService {
    port;
    bus;
    name = 'newsletter';
    iq;
    // HB-631 addendum 6 (newsletter slice): dispose() was a
    // no-op — a disposed service kept querying and emitting.
    // The latch refuses every public surface after dispose
    // and silences emits; start() clears it (the chats
    // shape).
    disposedFlag = false;
    /**
     * HB-631 addendum 16: the lifecycle epoch. The latch
     * refuses calls started after a dispose, but a
     * mutator in flight across a dispose -> start cycle
     * emitted into the new lifecycle (regressing the
     * host store), and a batch kept executing its
     * remaining items there. Mutators and the batch pin
     * the epoch at their head; dispose and a revive
     * start move it.
     */
    lifecycleEpoch = 0;
    /**
     * HB-975 addendum 66 (service side): the bus emit slot,
     * snapshotted and bound at construction — every emit site
     * read `this.bus?.emit` live, so a revoked or flipping
     * emit slot threw raw after the write had landed.
     */
    busEmit;
    /**
     * HB-1004 addendum 314: the port.query slot, snapshotted
     * and bound at construction for the direct message
     * sends (reaction, post edit/revoke) — the constructor
     * pinned the slot for the IqClient, but reactToMessage
     * read `this.port.query` live again, so a port whose
     * query slot flipped or was revoked after construction
     * turned the reaction verdict into a raw rejection.
     */
    portQuery;
    constructor(port, bus) {
        this.port = port;
        this.bus = bus;
        // HB-975 addendum 56: the required port slot was never
        // checked — a port {} constructed cleanly and the first
        // query died raw, and the bus emit read below sat outside
        // any guard, so a throwing emit getter escaped
        // construction raw. The slot reads are pinned under a
        // guard (the HB-975 addendum 54 shape), before the iq
        // client is built on them.
        if (typeof port !== 'object' || port === null || isArrayValue(port)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'NewsletterService requires a session port', {});
        }
        let querySlot;
        try {
            querySlot = port.query;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'NewsletterService port.query could not be read', {});
        }
        if (!isLiveFunction(querySlot)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'NewsletterService port.query must be a function', {});
        }
        // HB-1004 addendum 314: bind the pinned slot now (the
        // IqClient shape) — the direct message sends run on
        // this snapshot, never on a live re-read.
        try {
            this.portQuery = querySlot.bind(port);
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'NewsletterService port.query could not be bound', {});
        }
        // HB-975 addendum 25: an array bus with an emit property
        // is not an event bus.
        if (bus !== undefined) {
            if (typeof bus !== 'object' || bus === null || isArrayValue(bus)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'NewsletterService bus must be an event bus with an emit() method', {});
            }
            let emitSlot;
            try {
                emitSlot = bus.emit;
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'NewsletterService bus.emit could not be read', {});
            }
            if (!isLiveFunction(emitSlot)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'NewsletterService bus must be an event bus with an emit() method', {});
            }
            try {
                this.busEmit = emitSlot.bind(bus);
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'NewsletterService bus.emit could not be bound', {});
            }
        }
        this.iq = new iq_js_1.IqClient(port);
    }
    start() {
        // HB-631 addendum 16: only a revive moves the epoch.
        if (!this.disposedFlag) {
            return;
        }
        this.disposedFlag = false;
        this.lifecycleEpoch += 1;
    }
    dispose() {
        this.disposedFlag = true;
        this.lifecycleEpoch += 1;
    }
    epochCurrent(epochAtSend) {
        return this.lifecycleEpoch === epochAtSend;
    }
    assertLive() {
        if (this.disposedFlag) {
            throw new errors_js_1.KernelError('service/disposed', 'the newsletter service has been disposed', {});
        }
    }
    /**
     * HB-1015 addendum 74 (fix1921): one mutation Mex call
     * with its payload judged — a false/null payload is a
     * mutation that definitively did not land, yet the six
     * mutation callers discarded it and emitted success.
     * It refuses as an invalid response before any emit;
     * read callers keep queryMex directly, where a null
     * payload may be a lawful answer their parsers judge.
     */
    async queryMexMutation(variables, queryId, dataPath) {
        const payload = await this.iq.queryMex(variables, queryId, dataPath);
        // fix2047 (HB-1015 addendum 103): only a non-array record
        // payload proves the mutation landed — a primitive/array
        // payload (0/''/'ERR'/true/[]) is the same unproven
        // verdict as false/null and refuses before any emit.
        if (!isRecord(payload)) {
            throw new errors_js_1.KernelError('service/invalid-response', `mex mutation answered no payload at "${dataPath}"`, { dataPath });
        }
    }
    emitEvent(event, payload, epochAtSend) {
        // HB-631 addendum 6: no emit leaves a disposed
        // service — including an emit after an await whose
        // dispose landed mid-flight.
        // HB-631 addendum 16: nor does an emit from a dead
        // epoch publish into the lifecycle that replaced
        // it — the write already landed server-side and
        // stays its caller's result, but the host store
        // must not regress over the new lifecycle's facts.
        if (this.disposedFlag || !this.epochCurrent(epochAtSend) || this.busEmit === undefined) {
            return;
        }
        try {
            (0, thenable_js_1.settleThenable)(this.busEmit(event, payload));
        }
        catch {
            // A throwing host bus loses this event only.
        }
    }
    async getNewsletterMetadata(jid) {
        this.assertLive();
        // HB-961: an undefined/empty jid was dropped by
        // JSON.stringify inside queryMex, so the query departed
        // without a target and resolved with another channel's
        // answer. Refuse it at the boundary (the fetchInsights
        // shape below).
        // HB-849 addendum 14: the target canonicalises — a
        // leading-zero spelling queried a ghost channel.
        const channelJid = canonicalNewsletterJid(jid, 'getNewsletterMetadata requires a channel JID');
        const variables = {
            fetch_creation_time: true,
            fetch_full_image: true,
            fetch_viewer_metadata: true,
            input: { key: channelJid, type: 'JID' }
        };
        // Rotation fallback (O-1690-A): a query id the server no
        // longer honours fails the whole fetch under a single-id
        // shape, so each recorded id is tried in order and the first
        // answer that parses wins. When every id fails, the LAST
        // failure is the one reported — it is the freshest evidence.
        // HB-631 addendum 21: pin the lifecycle epoch — the
        // rotation used to send the next query after a
        // dispose landed mid-rotation.
        const epochAtSend = this.lifecycleEpoch;
        let lastError;
        for (const queryId of METADATA_QUERY_ID_ROTATION) {
            if (this.disposedFlag || !this.epochCurrent(epochAtSend)) {
                throw new errors_js_1.KernelError('service/disposed', 'the newsletter service has been disposed', {});
            }
            if (!QUERY_ID_SHAPE.test(queryId)) {
                continue;
            }
            try {
                const raw = await this.iq.queryMex(variables, queryId, DATA_PATHS.metadata);
                const metadata = (0, exports.parseNewsletterMetadata)(raw);
                // HB-1007 add. 1: the parsed identity was never
                // checked against the request, so another channel's
                // metadata was returned and the query-id rotation
                // stopped at that first parse. A mismatch is a
                // failed parse for this id — rotation continues.
                // Both sides are canonical channel addresses
                // now (HB-849 addendum 14), so they compare
                // directly.
                if (metadata.id !== channelJid) {
                    throw new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata response named a different channel than requested', { requested: channelJid, received: metadata.id });
                }
                return metadata;
            }
            catch (err) {
                lastError = err;
            }
        }
        let lastIsError = false;
        try {
            lastIsError = lastError instanceof Error;
        }
        catch {
            lastIsError = false;
        }
        throw lastIsError
            ? lastError
            : new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata fetch failed under every recorded query id', {});
    }
    /**
     * Fetch channel insight metrics (D-0671-D1, wire shape per the
     * latest recorded form): metric ids travel as STRINGS — a
     * numeric id is stringified at this boundary, never sent as a
     * number. No dedicated query id is recorded for this operation,
     * so the recorded metadata query id is used (the same documented
     * deviation as the invite resolve, D-1504-A).
     */
    async fetchInsights(jid, metrics) {
        this.assertLive();
        const channelJid = canonicalNewsletterJid(jid, 'fetchInsights requires a channel JID');
        if (!isArrayValue(metrics)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'fetchInsights requires at least one metric id', {});
        }
        // HB-1004 addendum 254: the length claim and the walk
        // below ran unguarded — a throwing length/iterator/
        // element getter escaped raw instead of this site's
        // invalid-request verdict.
        let metricsLength;
        try {
            metricsLength = metrics.length;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'fetchInsights metric ids could not be read (an accessor threw)', {});
        }
        if (!Number.isSafeInteger(metricsLength) || metricsLength < 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'fetchInsights metric ids could not be read (an accessor threw)', {});
        }
        if (metricsLength > MAX_INSIGHT_ENTRIES * 64) {
            throw new errors_js_1.KernelError('service/invalid-request', `fetchInsights accepts at most ${MAX_INSIGHT_ENTRIES} metric ids`, {
                count: metricsLength,
                max: MAX_INSIGHT_ENTRIES
            });
        }
        // HB-982 addendum 17: cap the metric count before mapping —
        // 100k metrics built a ~789KB Mex body in one query.
        // HB-982 addendum 62: normalisation and dedupe run during
        // the walk and the cap counts unique metric ids — capping
        // the raw length first refused 257 copies of one metric
        // although the query asks for one. A separate examined
        // budget keeps a lying iterator bounded.
        const metricIds = [];
        const seenMetricIds = new Set();
        let examinedMetrics = 0;
        try {
            for (const metric of metrics) {
                examinedMetrics++;
                if (examinedMetrics > MAX_INSIGHT_ENTRIES * 64) {
                    throw new errors_js_1.KernelError('service/invalid-request', `fetchInsights accepts at most ${MAX_INSIGHT_ENTRIES} metric ids`, {
                        count: examinedMetrics,
                        max: MAX_INSIGHT_ENTRIES
                    });
                }
                let metricId;
                if (typeof metric === 'number') {
                    // HB-974 addendum 11: a numeric metric id is a
                    // count-shaped identifier — a negative or
                    // fractional value used to be truncated into
                    // an id the caller never named ('-5', '1').
                    if (!Number.isSafeInteger(metric) || metric < 0) {
                        throw new errors_js_1.KernelError('service/invalid-request', 'fetchInsights metric ids must be non-negative safe integers or non-empty strings', {});
                    }
                    metricId = String(metric);
                }
                else if (
                // HB-1018 addendum 108: the request side takes
                // the same metric-label domain the response
                // parser binds (isInsightMetricLabel) —
                // internal spaces stay legal; forbidden
                // bytes refuse on both sides.
                isInsightMetricLabel(metric)) {
                    metricId = metric;
                }
                else {
                    throw new errors_js_1.KernelError('service/invalid-request', 'fetchInsights metric ids must be finite numbers or non-empty strings', {});
                }
                if (seenMetricIds.has(metricId)) {
                    continue;
                }
                if (metricIds.length >= MAX_INSIGHT_ENTRIES) {
                    throw new errors_js_1.KernelError('service/invalid-request', `fetchInsights accepts at most ${MAX_INSIGHT_ENTRIES} metric ids`, {
                        count: metricIds.length + 1,
                        max: MAX_INSIGHT_ENTRIES
                    });
                }
                seenMetricIds.add(metricId);
                metricIds.push(metricId);
            }
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'fetchInsights metric ids could not be read (an accessor threw)', {});
        }
        if (metricIds.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'fetchInsights requires at least one metric id', {});
        }
        // HB-795 add. 12: the same metric requested twice —
        // as 1, 1 and '1' — departed as three metric_ids.
        // Dedupe after stringification, first copy wins.
        const uniqueMetricIds = [...new Set(metricIds)];
        const raw = await this.iq.queryMex({ newsletter_id: channelJid, metric_ids: uniqueMetricIds }, QUERY_IDS.metadata, DATA_PATHS.insights);
        return (0, exports.parseNewsletterInsights)(raw);
    }
    /**
     * Fetch pending channel admin invites (D-0671-D1): the request
     * carries the user id plus the `country` and `limit` parameters;
     * the limit is sanitised at the boundary. Query-id status is the
     * same documented deviation as fetchInsights above.
     */
    async fetchPendingInvites(userId, country, limit) {
        this.assertLive();
        // HB-1018 addendum 98: the user id took only the
        // clean-identifier gate, so a group address or a bare
        // digit string departed as the invite target, and the
        // country label departed at any length with any
        // alphabet. The user binds canonically (device form
        // canonicalises); the country takes the label cap
        // and the display alphabet.
        const canonicalUser = canonicalUserJid(userId, 'fetchPendingInvites requires a user id');
        reqNonBlank(country, 'fetchPendingInvites requires a country parameter');
        if (country.length > MAX_COUNTRY_LENGTH || DISPLAY_TEXT_FORBIDDEN.test(country)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'fetchPendingInvites country must be a display label within the length cap', {});
        }
        const raw = await this.iq.queryMex({ user_id: canonicalUser, country, limit: (0, iq_js_1.sanitizeLimit)(limit, 25, 100) }, QUERY_IDS.metadata, DATA_PATHS.pendingInvites);
        return (0, exports.parseNewsletterPendingInvites)(raw);
    }
    async createNewsletter(name, description) {
        this.assertLive();
        // HB-631 addendum 16: pin the lifecycle epoch.
        const epochAtSend = this.lifecycleEpoch;
        // HB-961: an undefined name was dropped by JSON.stringify,
        // so the create departed with an input naming nothing; a
        // present-but-wrong-typed description rode the same hole.
        // An absent description stays the explicit null the wire
        // shape already records.
        // HB-982 addendum 140: the outbound name/description
        // took no cap and no display alphabet — a 100.000-char
        // name and a bidi-bearing description departed whole.
        // Both take the display bound the group gates apply.
        reqDisplayText(name, 'createNewsletter requires a non-empty string name');
        if (description !== undefined && (typeof description !== 'string' || (0, safe_render_js_1.hasLoneSurrogate)(description))) {
            throw new errors_js_1.KernelError('service/invalid-request', 'createNewsletter description must be a string when present', {});
        }
        if (description !== undefined) {
            assertDisplayTextBound(description, 'createNewsletter description must be display text within the length cap');
        }
        // HB-882 addendum 2 (fix1594): the ambiguous window
        // opens when the create frame leaves, not when its
        // answer arrives — a query timeout or transport
        // close after the send, or an answer too broken to
        // use, leaves the channel possibly created exactly
        // like the parse failure below. Those failures take
        // the same recovery context with the original
        // verdict preserved; a definitive server refusal
        // (iq/error, a pre-send invalid-request) does not.
        let raw;
        try {
            raw = await this.iq.queryMex({ input: { name, description: description ?? null } }, QUERY_IDS.create, DATA_PATHS.create);
        }
        catch (error) {
            const ambiguousCodes = new Set([
                'session/query-timeout',
                'session/transport-closed',
                'session/send-timeout',
                'session/client-closed',
                'service/invalid-response'
            ]);
            if (isKernelErrorValue(error) && ambiguousCodes.has(error.code)) {
                throw new errors_js_1.KernelError(error.code, `${error.message}; the channel may already exist`, {
                    ...(error.context ?? {}),
                    possiblyCreated: true,
                    recovery: 'fetchSubscribedNewsletters',
                    name,
                    cause: error.code
                });
            }
            if (!isKernelErrorValue(error)) {
                throw new errors_js_1.KernelError('service/invalid-response', 'newsletter create query failed without a definitive answer; the channel may already exist', {
                    possiblyCreated: true,
                    recovery: 'fetchSubscribedNewsletters',
                    name,
                    cause: 'unknown'
                });
            }
            throw error;
        }
        // HB-882 addendum 1: a parse failure after the create
        // landed carried no recovery context — the host could
        // not tell the channel may already exist and a blind
        // retry created a second one. The verdict carries
        // the possibly-created fact and the reconcile route.
        let metadata;
        try {
            metadata = (0, exports.parseNewsletterMetadata)(raw);
        }
        catch (error) {
            throw new errors_js_1.KernelError('service/invalid-response', 'newsletter create response could not be parsed; the channel may already exist', {
                possiblyCreated: true,
                recovery: 'fetchSubscribedNewsletters',
                name,
                cause: isKernelErrorValue(error) ? error.code : 'unknown'
            });
        }
        this.emitEvent('newsletter.status', { jid: metadata.id, status: 'created' }, epochAtSend);
        return metadata;
    }
    async deleteNewsletter(jid) {
        this.assertLive();
        // HB-631 addendum 16: pin the lifecycle epoch.
        const epochAtSend = this.lifecycleEpoch;
        // HB-961: same unguarded newsletter_id as followNewsletter below.
        const channelJid = canonicalNewsletterJid(jid, 'deleteNewsletter requires a channel JID');
        await this.queryMexMutation({ newsletter_id: channelJid }, QUERY_IDS.delete, DATA_PATHS.delete);
        this.emitEvent('newsletter.status', { jid: channelJid, status: 'deleted' }, epochAtSend);
    }
    /** D-1698-C: fetch every channel the account is subscribed to, via the recorded subscribed-list Mex query. */
    async fetchSubscribedNewsletters() {
        this.assertLive();
        const raw = await this.iq.queryMex({}, QUERY_IDS.subscribed, DATA_PATHS.subscribed);
        return (0, exports.parseNewsletterSubscribedList)(raw);
    }
    /**
     * D-1698-C: run one recorded single-channel action over a batch
     * of channels (at most MAX_NEWSLETTER_BATCH), sequentially with
     * the recorded inter-action delay. A per-channel failure is
     * reported in that channel's outcome and never aborts the batch.
     */
    async newsletterBatchAction(action, jids, options) {
        this.assertLive();
        // HB-631 addendum 16: pin the lifecycle epoch — the
        // batch stops at the lifecycle boundary below.
        const epochAtSend = this.lifecycleEpoch;
        // The action is caller-supplied and TypeScript cannot police a
        // plain-JS caller: an unrecorded value must be refused here,
        // because the dispatch below has no branch for it and would
        // otherwise report success for work that was never sent
        // (HB-729 addendum 5).
        if (!NEWSLETTER_BATCH_ACTIONS.includes(action)) {
            throw new errors_js_1.KernelError('service/invalid-request', `newsletterBatchAction received an unsupported action: "${(0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(action), 512)}"`, {});
        }
        // HB-1004 add. 30: snapshot the caller's array once, at the
        // head — validation used to walk the live array and the
        // batch loop read it again after each await, so an element
        // getter (or a mid-flight mutation) could retarget a follow
        // at a non-channel address the classify guard never saw.
        // HB-982 addendum 62: validation and dedupe run during
        // the snapshot walk and the cap counts unique validated
        // channels — capping the raw length first refused 101
        // copies of one channel although the batch holds one.
        // A separate examined budget keeps a lying iterator
        // bounded (HB-982 addendum 9: the walk still refuses
        // during iteration, never after a full copy).
        if (!isArrayValue(jids)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'newsletterBatchAction requires at least one channel JID', {});
        }
        // HB-1004 addendum 254: guarded length claim + walk,
        // the fetchInsights shape.
        let jidsLength;
        try {
            jidsLength = jids.length;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'newsletterBatchAction channel JIDs could not be read (an accessor threw)', {});
        }
        if (!Number.isSafeInteger(jidsLength) || jidsLength < 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'newsletterBatchAction channel JIDs could not be read (an accessor threw)', {});
        }
        if (jidsLength > exports.MAX_NEWSLETTER_BATCH * 64) {
            throw new errors_js_1.KernelError('service/invalid-request', `newsletterBatchAction accepts at most ${exports.MAX_NEWSLETTER_BATCH} channels, got ${jidsLength}`, {
                count: jidsLength,
                max: exports.MAX_NEWSLETTER_BATCH
            });
        }
        const jidList = [];
        const seenBatchJids = new Set();
        let examinedBatchJids = 0;
        try {
            for (const jid of jids) {
                examinedBatchJids++;
                if (examinedBatchJids > exports.MAX_NEWSLETTER_BATCH * 64) {
                    throw new errors_js_1.KernelError('service/invalid-request', `newsletterBatchAction accepts at most ${exports.MAX_NEWSLETTER_BATCH} channels, got ${examinedBatchJids}`, {
                        count: examinedBatchJids,
                        max: exports.MAX_NEWSLETTER_BATCH
                    });
                }
                // HB-849 addendum 14: entries canonicalise — a
                // leading-zero entry acted on a ghost channel, and
                // two spellings of one channel acted twice. The
                // dedupe and the cap count canonical channels.
                const channelJid = canonicalNewsletterJid(jid, 'newsletterBatchAction entries must be channel JIDs');
                if (seenBatchJids.has(channelJid)) {
                    continue;
                }
                if (jidList.length >= exports.MAX_NEWSLETTER_BATCH) {
                    throw new errors_js_1.KernelError('service/invalid-request', `newsletterBatchAction accepts at most ${exports.MAX_NEWSLETTER_BATCH} channels, got ${jidList.length + 1}`, {
                        count: jidList.length + 1,
                        max: exports.MAX_NEWSLETTER_BATCH
                    });
                }
                seenBatchJids.add(channelJid);
                jidList.push(channelJid);
            }
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'newsletterBatchAction channel JIDs could not be read (an accessor threw)', {});
        }
        if (jidList.length === 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'newsletterBatchAction requires at least one channel JID', {});
        }
        // HB-795 add. 12: a channel listed twice was acted on
        // twice (two queries, two outcomes). Dedupe
        // first-wins after validation.
        const uniqueJidList = [...new Set(jidList)];
        // HB-676 addendum 11: the injected sleep is validated like
        // every other boundary input in this method — a non-function
        // sleep used to pass this head and throw a raw TypeError out
        // of the batch loop, discarding every outcome collected.
        // HB-1004 add. 20: snapshot the options fields exactly
        // once — sleep was validated over two reads and assigned
        // from a third, delayMs read four times, so a flipping
        // getter handed the batch a non-function sleep or a
        // negative/Infinity delay the guards never saw.
        // HB-975 addenda 19/30: options must be a record, and a
        // present delayMs must be a finite non-negative number —
        // a string/NaN/negative delay silently became the default
        // pacing while the caller believed its own applied.
        if (options !== undefined && (typeof options !== 'object' || options === null || isArrayValue(options))) {
            throw new errors_js_1.KernelError('service/invalid-request', 'newsletterBatchAction options must be an object when supplied', {});
        }
        // HB-1004 addendum 129: a throwing options getter is the
        // structured invalid-request verdict, never raw.
        let sleepOption;
        let delayOption;
        try {
            // HB-729 addendum 21 (newsletter slice): a typo'd
            // option key (delayMS) fell silently to the
            // default pacing while the caller believed its
            // own applied. Unknown keys refuse up front.
            if (options !== undefined) {
                for (const key of Object.keys(options)) {
                    if (key !== 'delayMs' && key !== 'sleep') {
                        throw new errors_js_1.KernelError('service/invalid-request', `newsletterBatchAction received an unknown option: "${(0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(key), 512)}"`, {
                            key: (0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(key), 512)
                        });
                    }
                }
            }
            sleepOption = options?.sleep;
            delayOption = options?.delayMs;
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'newsletterBatchAction options could not be read', {});
        }
        // HB-1004 addendum 258: the typeof verdict accepted a
        // revoked sleep callable, so the batch ran and each
        // delayed item failed batch-sleep-failed where a
        // non-function sleep refuses the whole call. Liveness
        // is part of the verdict.
        if (sleepOption !== undefined && !isLiveFunction(sleepOption)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'newsletterBatchAction sleep must be a function when supplied', {});
        }
        if (delayOption !== undefined && (typeof delayOption !== 'number' || !Number.isFinite(delayOption) || delayOption < 0)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'newsletterBatchAction delayMs must be a finite non-negative number when supplied', {});
        }
        // HB-963 add. 1: clamp to the 32-bit timer ceiling — a
        // larger delay overflowed setTimeout to ~1 ms, silently
        // dropping the inter-action pacing the host asked for.
        const delayMs = delayOption === undefined ? exports.NEWSLETTER_BATCH_DEFAULT_DELAY_MS : Math.min(Math.trunc(delayOption), MAX_TIMER_MS);
        // HB-775 addendum 21 (fix1845): bind the host sleep to
        // the options it was read from — a method sleep keeping
        // pacing state on `this` ran with an undefined receiver
        // and failed one channel per batch.
        let boundSleep;
        try {
            boundSleep = sleepOption === undefined ? undefined : sleepOption.bind(options);
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'newsletterBatchAction sleep could not be bound to its options', {});
        }
        const sleep = boundSleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
        const runOne = async (jid) => {
            switch (action) {
                case 'follow':
                    return this.followNewsletter(jid);
                case 'unfollow':
                    return this.unfollowNewsletter(jid);
                case 'mute':
                    return this.muteNewsletter(jid);
                case 'unmute':
                    return this.unmuteNewsletter(jid);
                case 'delete':
                    return this.deleteNewsletter(jid);
                default:
                    // Unreachable while the boundary check above stands;
                    // kept so a future dispatch path can never fall
                    // through to a fabricated success (HB-729 add. 5).
                    throw new errors_js_1.KernelError('service/invalid-request', `newsletterBatchAction received an unsupported action: "${(0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(action), 512)}"`, {});
            }
        };
        // HB-1043 addendum 10: the injected sleep was awaited
        // bare — a sleep that never settles hung the batch
        // forever with every collected outcome stranded. The
        // sleep races a bound derived from the known delay
        // (the delay plus a bounded slack); the batch owns
        // the timer and clears it the moment the race settles.
        // A timeout is the channel's batch-sleep-failed
        // outcome, exactly like a rejecting sleep.
        const sleepBounded = async () => {
            // fix1307: the bound timer is clamped to the same
            // 32-bit ceiling as the delay — delayMs + slackMs
            // past MAX_TIMER_MS overflowed Node's timer to
            // 1 ms and failed a healthy sleep instantly.
            // (fix1326 / HB-963 addendum 3 is this same
            // clamp: the slack is capped by the headroom
            // MAX_TIMER_MS - delayMs, so the bound sum
            // never overflows.)
            const slackMs = Math.min(5000, Math.max(50, delayMs), MAX_TIMER_MS - delayMs);
            let timer;
            try {
                // fix2048 (HB-676 addendum 236): the sleep contract
                // is Promise<void> — only an undefined ack proves
                // the pacing wait happened; any non-void ack
                // (false/null included) takes the batch-sleep-failed
                // path exactly like a throwing sleep.
                const ack = await Promise.race([
                    (0, thenable_js_1.adoptThenable)(sleep(delayMs)),
                    new Promise((_resolve, reject) => {
                        timer = setTimeout(() => {
                            reject(new errors_js_1.KernelError('service/batch-sleep-failed', 'the batch sleep did not settle within its bound', {}));
                        }, delayMs + slackMs);
                    })
                ]);
                if (ack !== undefined) {
                    throw new errors_js_1.KernelError('service/batch-sleep-failed', 'the batch sleep answered a non-void ack', {});
                }
            }
            finally {
                if (timer !== undefined) {
                    clearTimeout(timer);
                }
            }
        };
        const outcomes = [];
        for (const [index, jid] of uniqueJidList.entries()) {
            if (index > 0 && delayMs > 0) {
                // HB-676 addendum 11: the inter-action delay sits
                // between channels, outside runOne's per-item guard —
                // a sleep port that throws or rejects must not abort
                // the batch or discard the outcomes already
                // collected. The channel whose delay failed carries
                // the failure as its own outcome and the batch
                // continues, per this method's contract.
                try {
                    await sleepBounded();
                }
                catch (error) {
                    // HB-1004 addendum 383 (fix1633): the code read
                    // runs through kernelCodeOf — a throwing code
                    // getter made this catch throw raw and discard
                    // every outcome collected.
                    outcomes.push({ jid, ok: false, errorCode: isKernelErrorValue(error) ? kernelCodeOf(error) : 'service/batch-sleep-failed' });
                    continue;
                }
            }
            // HB-631 addendum 16: the batch stops at the
            // lifecycle boundary — an item whose turn comes
            // after a dispose -> start cycle is not executed
            // in the new lifecycle; it carries the disposed
            // outcome the dispose-without-restart control
            // already produced.
            if (!this.epochCurrent(epochAtSend)) {
                outcomes.push({ jid, ok: false, errorCode: 'service/disposed' });
                continue;
            }
            try {
                await runOne(jid);
                outcomes.push({ jid, ok: true });
            }
            catch (error) {
                outcomes.push({ jid, ok: false, errorCode: isKernelErrorValue(error) ? kernelCodeOf(error) : 'service/batch-action-failed' });
            }
        }
        return outcomes;
    }
    async updateNewsletter(jid, updates) {
        this.assertLive();
        // HB-631 addendum 16: pin the lifecycle epoch.
        const epochAtSend = this.lifecycleEpoch;
        // HB-961: an undefined/empty jid was dropped by
        // JSON.stringify, so the update departed without a
        // newsletter_id; an undefined update value (a name or
        // description the caller never supplied) was dropped the
        // same way, leaving an empty updates object that still
        // resolved and emitted as a change. Every public wrapper
        // funnels through here, so the guard lives at this choke
        // point.
        const channelJid = canonicalNewsletterJid(jid, 'updateNewsletter requires a channel JID');
        for (const [field, value] of Object.entries(updates)) {
            if (value === undefined) {
                throw new errors_js_1.KernelError('service/invalid-request', `updateNewsletter requires a defined ${field} value`, {});
            }
            // HB-1018 addendum 9: a whitespace-only rename is the
            // createNewsletter name hole through the update choke
            // point. (An empty description/picture stays legal: both
            // are recorded clear/remove shapes.)
            if (field === 'name') {
                // HB-982 addendum 140: the rename takes the
                // display bound at the same choke point.
                reqDisplayText(value, 'updateNewsletter requires a non-empty string name');
            }
            // HB-1018 addendum 67: a lone-surrogate description
            // is the create hole through the update choke point
            // (an empty description stays the recorded clear).
            if (field === 'description' && typeof value === 'string' && (0, safe_render_js_1.hasLoneSurrogate)(value)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'updateNewsletter description must be well-formed text', {});
            }
            // HB-974 addendum 11: a present description must
            // be a string — a number (or an object whose
            // toJSON answers one) used to ride into the Mex
            // body verbatim, a description nobody wrote.
            if (field === 'description' && typeof value !== 'string') {
                throw new errors_js_1.KernelError('service/invalid-request', 'updateNewsletter description must be a string when present', {});
            }
            // HB-982 addendum 140: a present description takes
            // the display cap and alphabet (the empty clear
            // shape passes both).
            if (field === 'description' && typeof value === 'string') {
                assertDisplayTextBound(value, 'updateNewsletter description must be display text within the length cap');
            }
        }
        await this.queryMexMutation({ newsletter_id: channelJid, updates: { ...updates, settings: null } }, QUERY_IDS.updateMetadata, DATA_PATHS.update);
        // Picture updates carry base64 image bytes on the wire; the
        // event reports that the picture changed, never the bytes.
        const settings = { ...updates };
        if ('picture' in settings) {
            settings['picture'] = typeof settings['picture'] === 'string' && settings['picture'].length === 0 ? 'removed' : 'updated';
        }
        this.emitEvent('newsletter-settings.update', { jid: channelJid, settings }, epochAtSend);
    }
    async updateNewsletterName(jid, name) {
        this.assertLive();
        return this.updateNewsletter(jid, { name });
    }
    async updateNewsletterDescription(jid, description) {
        this.assertLive();
        return this.updateNewsletter(jid, { description });
    }
    /** Picture updates carry the image bytes base64-encoded (wire fact). */
    async updateNewsletterPicture(jid, imageBytes) {
        this.assertLive();
        // HB-1004 addendum 188: the gate read the plain .length,
        // so a 0-byte view with a shadowed length uploaded
        // fabricated bytes and a Proxy-wrapped view threw raw
        // out of the encode. The view is measured and copied
        // intrinsically, like the sticker surfaces.
        // HB-982 addendum 103: no cap stood before the base64
        // encode — 20 MiB departed as a 27.9 MB body. The
        // image takes the sticker-class 5 MiB cap.
        const byteLength = isByteArray(imageBytes) ? (0, safe_render_js_1.intrinsicByteLength)(imageBytes) : -1;
        if (byteLength <= 0) {
            throw new errors_js_1.KernelError('service/invalid-request', 'updateNewsletterPicture requires non-empty image bytes', {
                length: byteLength
            });
        }
        if (byteLength > exports.MAX_NEWSLETTER_PICTURE_BYTES) {
            throw new errors_js_1.KernelError('service/invalid-request', `updateNewsletterPicture image is capped at ${exports.MAX_NEWSLETTER_PICTURE_BYTES} bytes`, {
                length: byteLength,
                max: exports.MAX_NEWSLETTER_PICTURE_BYTES
            });
        }
        return this.updateNewsletter(jid, { picture: Buffer.from((0, safe_render_js_1.copyIntrinsicBytes)(imageBytes)).toString('base64') });
    }
    async removeNewsletterPicture(jid) {
        this.assertLive();
        return this.updateNewsletter(jid, { picture: '' });
    }
    async followNewsletter(jid) {
        this.assertLive();
        // HB-631 addendum 16: pin the lifecycle epoch.
        const epochAtSend = this.lifecycleEpoch;
        // HB-961: an undefined/empty jid was dropped by
        // JSON.stringify inside queryMex, so the query departed
        // without a target, resolved, and emitted a success event
        // for a channel that was never named.
        const channelJid = canonicalNewsletterJid(jid, 'followNewsletter requires a channel JID');
        await this.queryMexMutation({ newsletter_id: channelJid }, QUERY_IDS.follow, DATA_PATHS.follow);
        this.emitEvent('newsletter-participants.update', { jid: channelJid, action: 'follow' }, epochAtSend);
    }
    async unfollowNewsletter(jid) {
        this.assertLive();
        // HB-631 addendum 16: pin the lifecycle epoch.
        const epochAtSend = this.lifecycleEpoch;
        // HB-961: same unguarded newsletter_id as followNewsletter above.
        const channelJid = canonicalNewsletterJid(jid, 'unfollowNewsletter requires a channel JID');
        await this.queryMexMutation({ newsletter_id: channelJid }, QUERY_IDS.unfollow, DATA_PATHS.unfollow);
        this.emitEvent('newsletter-participants.update', { jid: channelJid, action: 'unfollow' }, epochAtSend);
    }
    async muteNewsletter(jid) {
        this.assertLive();
        // HB-631 addendum 16: pin the lifecycle epoch.
        const epochAtSend = this.lifecycleEpoch;
        // HB-961: same unguarded newsletter_id as followNewsletter above.
        const channelJid = canonicalNewsletterJid(jid, 'muteNewsletter requires a channel JID');
        await this.queryMexMutation({ newsletter_id: channelJid }, QUERY_IDS.mute, DATA_PATHS.mute);
        // HB-669: every other channel state mutation in this class
        // emits after the Mex call succeeds; mute must too, so stores
        // tracking muteState do not keep the stale value.
        this.emitEvent('newsletter-settings.update', { jid: channelJid, settings: { muteState: 'ON' } }, epochAtSend);
    }
    async unmuteNewsletter(jid) {
        this.assertLive();
        // HB-631 addendum 16: pin the lifecycle epoch.
        const epochAtSend = this.lifecycleEpoch;
        // HB-961: same unguarded newsletter_id as followNewsletter above.
        const channelJid = canonicalNewsletterJid(jid, 'unmuteNewsletter requires a channel JID');
        await this.queryMexMutation({ newsletter_id: channelJid }, QUERY_IDS.unmute, DATA_PATHS.unmute);
        this.emitEvent('newsletter-settings.update', { jid: channelJid, settings: { muteState: 'OFF' } }, epochAtSend);
    }
    async reactToMessage(jid, messageId, reaction) {
        this.assertLive();
        // HB-631 addendum 16: pin the lifecycle epoch.
        const epochAtSend = this.lifecycleEpoch;
        // Shape validation at the boundary (HB-765): an empty or
        // non-string messageId would be sent as a missing/empty
        // server_id attr (the encoder drops non-string attrs
        // silently) and reported as success, and a non-string
        // reaction rides the same hole — reject both structurally
        // before anything is sent or emitted.
        // HB-765 addendum 1: the jid rode the same hole — it went
        // into the stanza's `to` attr unvalidated, so a non-string
        // jid produced an untargeted reaction stanza that still
        // resolved and emitted as a success. It is validated with
        // the same guard, first.
        reqNonBlankId(jid, 'reactToMessage requires a non-empty string jid', {
            received: jid === null ? 'null' : typeof jid
        });
        // HB-765 addendum 4: a non-channel target (a user, a
        // group, a foreign domain) still drew a reaction stanza
        // and a success event — the same domain binding
        // fetchMessages already applies.
        // HB-849 addendum 14: the target canonicalises — a
        // ghost spelling reacted on a channel that does not
        // exist.
        const channelJid = canonicalNewsletterJid(jid, 'reactToMessage requires a channel JID');
        reqNonBlankId(messageId, 'reactToMessage requires a non-empty string messageId', {
            received: messageId === null ? 'null' : typeof messageId
        });
        if (reaction !== undefined && typeof reaction !== 'string') {
            throw new errors_js_1.KernelError('service/invalid-request', 'reactToMessage reaction must be a string when present', {
                received: reaction === null ? 'null' : typeof reaction
            });
        }
        // HB-765 addendum 3: an empty-string reaction is a string,
        // so it passed the check above — and the truthiness forks
        // below then treated it exactly as a removal (edit '7', no
        // reaction code, no reaction in the event), silently
        // deleting the caller's existing reaction. Removal is the
        // undefined case only; refuse '' at the boundary (the
        // sibling status-reaction builder's reqString does the
        // same).
        if (reaction === '') {
            throw new errors_js_1.KernelError('service/invalid-request', 'reactToMessage reaction must be a non-empty string when present', {});
        }
        // HB-1018 addendum 67: a lone surrogate is not a
        // reaction code — it rode into the stanza attr and
        // the emit verbatim.
        if (reaction !== undefined && (0, safe_render_js_1.hasLoneSurrogate)(reaction)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'reactToMessage reaction must be well-formed text when present', {});
        }
        // HB-1018 addendum 97: the reaction took no length cap
        // and no display alphabet — an overlong or
        // control/bidi-bearing code departed verbatim as the
        // reaction. It takes the display bound at the same
        // gate.
        // HB-1018 addendum 106: a whitespace-only reaction
        // passed the '' gate and departed as a blank set —
        // a present reaction is trim-nonempty (removal stays
        // the undefined case only).
        if (reaction !== undefined && (reaction.trim().length === 0 || reaction.length > MAX_NEWSLETTER_TEXT_LENGTH || DISPLAY_TEXT_FORBIDDEN.test(reaction))) {
            throw new errors_js_1.KernelError('service/invalid-request', 'reactToMessage reaction must be display text within the length cap when present', {});
        }
        const result = await this.queryMessage({
            tag: 'message',
            attrs: {
                to: channelJid,
                type: 'reaction',
                server_id: messageId,
                ...(reaction ? {} : { edit: '7' })
            },
            content: [{ tag: 'reaction', attrs: reaction ? { code: reaction } : {} }]
        });
        // The reaction is a <message> stanza, not an iq, so the iq
        // shape check does not apply — but the server's error reply
        // must not be mistaken for success. assertIqOk is the same
        // error validation without demanding an iq tag.
        (0, iq_js_1.assertIqOk)(result, 'newsletter:reaction');
        this.emitEvent('newsletter.reaction', {
            jid: channelJid,
            messageId,
            ...(reaction ? { reaction } : {})
        }, epochAtSend);
    }
    /**
     * HB-795 addendum 88: list the senders who reacted to
     * one channel post — the recorded Mex query (id
     * 29575462448733991, path
     * xwa2_newsletters_reaction_sender_list) keyed by the
     * channel JID and the post's server id, the reaction
     * counterpart of the poll-voters listing.
     */
    async newsletterReactionSenders(jid, serverId) {
        this.assertLive();
        const channelJid = canonicalNewsletterJid(jid, 'newsletterReactionSenders requires a channel JID');
        reqNonBlankId(serverId, 'newsletterReactionSenders requires a non-empty string serverId', {
            received: serverId === null ? 'null' : typeof serverId
        });
        const raw = await this.iq.queryMex({ input: { id: channelJid, server_id: serverId } }, QUERY_IDS.reactionSenders, DATA_PATHS.reactionSenders);
        return (0, exports.parseNewsletterReactionSenders)(raw);
    }
    /**
     * HB-1083: edit one channel post — the edit="3"
     * stanza under the original post id, ack-tracked
     * like the reaction send (the server's error reply
     * is not mistaken for success).
     */
    async editNewsletterPost(jid, id, content, type) {
        this.assertLive();
        const node = (0, exports.buildNewsletterPostEditNode)(jid, id, content, type);
        const result = await this.queryMessage(node);
        (0, iq_js_1.assertIqOk)(result, 'newsletter:post-edit');
    }
    /**
     * HB-1083: revoke (delete) one channel post — the
     * edit="8" stanza under the original post id with
     * the plaintext emptied, ack-tracked like the edit.
     */
    async deleteNewsletterPost(jid, id) {
        this.assertLive();
        const node = (0, exports.buildNewsletterPostRevokeNode)(jid, id);
        const result = await this.queryMessage(node);
        (0, iq_js_1.assertIqOk)(result, 'newsletter:post-revoke');
    }
    /**
     * HB-1004 addendum 314: run one direct message send on
     * the construction-bound query slot — a host query
     * throwing synchronously at call time takes the iq
     * query verdict (the IqClient runQuery shape); a
     * rejection of the returned promise is the query's own
     * failure and travels as-is.
     */
    async queryMessage(node) {
        let result;
        try {
            result = this.portQuery(node);
        }
        catch (error) {
            if (isKernelErrorValue(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('iq/query-failed', 'the session port threw when a newsletter message was sent', {});
        }
        const answer = await (0, thenable_js_1.adoptThenable)(result);
        // HB-676 addendum 167 (fix1844): a false/null (or any
        // non-node) answer is the port's definitive "not sent"
        // verdict — assertIqOk alone found no error child in
        // it and the react/edit/revoke resolved as landed.
        // Judge the shape like requireIqResult does for iq
        // answers, before the callers' error-child check.
        let tag;
        try {
            tag = answer !== null && typeof answer === 'object' ? answer.tag : undefined;
        }
        catch {
            tag = undefined;
        }
        if (answer === null || typeof answer !== 'object' || typeof tag !== 'string' || tag.length === 0) {
            throw new errors_js_1.KernelError('iq/invalid-response', 'newsletter message send received no usable response node', {});
        }
        return answer;
    }
    /** Parse the message refs of one message_updates answer (shared by fetchMessages and fetchUpdates). */
    parseMessageRefs(result) {
        const updates = (0, iq_js_1.childOf)(result, 'message_updates');
        if (!updates) {
            throw new errors_js_1.KernelError('service/invalid-response', 'newsletter fetch response carried no message_updates node', {});
        }
        // HB-982 addendum 68: the cap counts refs that state
        // an identity, deduplicated — capping the raw child
        // scan first let 1024 empty or duplicate refs shadow
        // the distinct tail behind them. A separate examined
        // budget bounds the scan.
        const refs = [];
        // HB-795 add. 19: the same message ref listed twice
        // surfaced twice. Refs dedupe by their stated
        // identity pair (HB-657 addendum 6); first copy wins.
        const seenRefs = new Set();
        let examinedRefs = 0;
        for (const { tag: refTag, node: entry } of (0, iq_js_1.iterateChildren)(updates)) {
            if (refTag !== 'message') {
                continue;
            }
            examinedRefs++;
            if (examinedRefs > MAX_FETCHED_MESSAGE_REFS * 8) {
                break;
            }
            const ref = {};
            const serverId = (0, iq_js_1.attrOf)(entry, 'server_id');
            if ((0, iq_js_1.isCleanIdentifier)(serverId)) {
                ref.serverId = serverId;
            }
            const id = (0, iq_js_1.attrOf)(entry, 'id');
            if ((0, iq_js_1.isCleanIdentifier)(id)) {
                ref.id = id;
            }
            const type = (0, iq_js_1.attrOf)(entry, 'type');
            if (type !== undefined && RECORDED_MESSAGE_REF_TYPES.has(type)) {
                ref.type = type;
            }
            if (ref.serverId === undefined && ref.id === undefined) {
                continue;
            }
            const refKey = JSON.stringify([ref.serverId ?? null, ref.id ?? null]);
            if (seenRefs.has(refKey)) {
                continue;
            }
            seenRefs.add(refKey);
            refs.push(ref);
            if (refs.length >= MAX_FETCHED_MESSAGE_REFS) {
                break;
            }
        }
        return refs;
    }
    async fetchMessages(jid, count) {
        this.assertLive();
        // HB-631 addendum 16: pin the lifecycle epoch.
        const epochAtSend = this.lifecycleEpoch;
        // HB-887: the jid went out verbatim as the query's `to` —
        // the encoder drops a non-string attribute and forwards an
        // empty string untouched, so a malformed address departed
        // as an iq with no target (or an empty one) instead of
        // failing at this boundary like the sibling channel
        // operations.
        const channelJid = canonicalNewsletterJid(jid, 'fetchMessages requires a channel JID');
        const result = await this.iq.queryIq({
            to: channelJid,
            xmlns: 'newsletter',
            type: 'get',
            child: { tag: 'message_updates', attrs: { count: String((0, iq_js_1.sanitizeLimit)(count, 50, 500)) } }
        });
        const refs = this.parseMessageRefs(result);
        this.emitEvent('newsletter.view', { jid: channelJid, count: refs.length }, epochAtSend);
        return refs;
    }
    /**
     * HB-1084: paged incremental channel updates — the
     * message_updates read with an `after` server-id
     * cursor and/or a `since` epoch-seconds floor, so a
     * host can page forward from the last ref it holds
     * instead of refetching the newest page. Refs parse
     * and dedupe exactly like fetchMessages; no view
     * event is emitted (this is a sync read, not a view).
     */
    async fetchUpdates(jid, options = {}) {
        this.assertLive();
        const channelJid = canonicalNewsletterJid(jid, 'fetchUpdates requires a channel JID');
        // HB-1004 addendum 380 (fix1630): the bare Array.isArray
        // threw raw on a revoked options proxy; the guarded
        // sibling helper answers instead.
        if (!options || typeof options !== 'object' || isArrayValue(options)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'fetchUpdates options must be an object when present', {});
        }
        let optionKeys;
        let countRaw;
        let afterRaw;
        let sinceRaw;
        try {
            optionKeys = Object.keys(options);
            countRaw = options.count;
            afterRaw = options.after;
            sinceRaw = options.since;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'fetchUpdates options could not be read (an accessor threw)', {});
        }
        for (const key of optionKeys) {
            if (key !== 'count' && key !== 'after' && key !== 'since') {
                throw new errors_js_1.KernelError('service/invalid-request', `fetchUpdates options received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`, {});
            }
        }
        const attrs = { count: String((0, iq_js_1.sanitizeLimit)(countRaw, 50, 500)) };
        if (afterRaw !== undefined) {
            attrs['after'] = reqNonBlankId(afterRaw, 'fetchUpdates after must be a non-empty string server id when present');
        }
        if (sinceRaw !== undefined) {
            if (typeof sinceRaw !== 'number' || !Number.isSafeInteger(sinceRaw) || sinceRaw < 0 || sinceRaw > 4_102_444_800) {
                throw new errors_js_1.KernelError('service/invalid-request', 'fetchUpdates since must be an epoch-seconds safe integer within the wire epoch domain when present', {});
            }
            attrs['since'] = String(sinceRaw);
        }
        const result = await this.iq.queryIq({
            to: channelJid,
            xmlns: 'newsletter',
            type: 'get',
            child: { tag: 'message_updates', attrs }
        });
        return this.parseMessageRefs(result);
    }
    /**
     * Resolve a channel invite (a `whatsapp.com/channel/...` link or a
     * bare code) to the channel's JID (D-1504-A): an invite-keyed Mex
     * metadata query — the recorded data path with key type INVITE,
     * under the tree's recorded newsletter-metadata query id (no
     * invite-specific query id is recorded; see the catalog entry).
     */
    async newsletterJidFromInvite(invite) {
        this.assertLive();
        const code = (0, exports.extractNewsletterInviteCode)(invite);
        const raw = await this.iq.queryMex({ input: { key: code, type: 'INVITE' } }, QUERY_IDS.metadata, DATA_PATHS.metadataByInvite);
        return (0, exports.parseNewsletterMetadata)(raw).id;
    }
    /**
     * Forward content into a channel with its channel attribution
     * attached (D-1501-A): the attribution is merged into the
     * content's context here, and the send itself is delegated to the
     * caller-supplied port — without a port the forward is refused
     * structurally instead of being silently dropped.
     */
    async sendForwardChannel(jid, content, info, sender) {
        this.assertLive();
        const channelJid = canonicalNewsletterJid(jid, 'sendForwardChannel requires a channel JID');
        // HB-902: the guard only refused an undefined sender, so a
        // null sender reached `sender.send` and surfaced as a raw
        // TypeError. Refuse a null sender the same way, before any
        // merge or port call.
        // HB-1004 addendum 114: pin the send method exactly once —
        // the typeof guard read it and the call re-read it, so a
        // changing getter was checked as one function and invoked
        // as another. A getter that throws on the pinned read is
        // the same no-transport verdict.
        let send;
        try {
            send = sender == null || Array.isArray(sender) ? undefined : sender.send;
        }
        catch {
            send = undefined;
        }
        // HB-1004 addendum 349: a revoked callable send passes
        // typeof yet throws on every call — it reported a send
        // failure where an absent port takes the no-transport
        // verdict. Judge liveness, not typeof alone.
        if (!isLiveFunction(send)) {
            throw new errors_js_1.KernelError('service/send-forward-no-transport', 'sendForwardChannel requires a send port', {});
        }
        const merged = (0, exports.buildForwardChannelContent)(content, info);
        try {
            return await (0, thenable_js_1.adoptThenable)(send.call(sender, channelJid, merged));
        }
        catch (err) {
            throw new errors_js_1.KernelError('service/send-forward-failed', 'the channel forward send port failed', {
                code: kernelCodeOf(err)
            });
        }
    }
    async getSubscribers(jid) {
        this.assertLive();
        // HB-961: same unguarded newsletter_id as followNewsletter above.
        const channelJid = canonicalNewsletterJid(jid, 'getSubscribers requires a channel JID');
        // HB-888 addendum 4: the dedicated subscribers
        // binding is stale (its query id now names the
        // pending-admin-invites query), so the count comes
        // from the recorded metadata query, whose
        // thread_metadata.subscribers_count the metadata
        // parser already judges. HB-888's discipline is
        // unchanged: a count the payload does not carry —
        // or carries unusably, which the parser refuses —
        // never surfaces as a fabricated zero.
        const metadata = await this.getNewsletterMetadata(channelJid);
        if (metadata.subscribers === undefined) {
            throw new errors_js_1.KernelError('service/invalid-response', 'newsletter metadata payload carried no subscribers count', {});
        }
        return { subscribers: metadata.subscribers };
    }
}
exports.NewsletterService = NewsletterService;
//# sourceMappingURL=newsletter.js.map