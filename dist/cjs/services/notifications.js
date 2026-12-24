"use strict";
// Inbound notification service.
//
// The server pushes state changes as <notification> stanzas: group
// membership and metadata changes, chat changes, and app-state dirty
// marks. Without a subscriber these stanzas fall through the session
// router unparsed. The ack is NOT this service's to send: the client
// core acks every notification stanza after the stanza handlers ran
// (HB-1035 addendum 1), whether or not a host constructs this
// service, so acking here as well would ack the same stanza twice.
// This service only parses and emits; a host wiring it over a port
// whose core does not ack notifications must ack them itself.
//
// Notifications are peer input: every attribute and child is guarded
// before use, malformed shapes skip only the part they corrupt, and
// nothing in the parse path may throw out of the handler.
Object.defineProperty(exports, "__esModule", { value: true });
exports.NotificationsService = exports.lowPreKeyCountFromNotification = void 0;
const identity_js_1 = require("../identity/identity.js");
const jid_js_1 = require("../kernel/codec/jid.js");
const tokens_js_1 = require("../kernel/codec/tokens.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const thenable_js_1 = require("../kernel/thenable.js");
const appstate_js_1 = require("./appstate.js");
const groups_js_1 = require("./groups.js");
const interop_js_1 = require("./interop.js");
const reachout_js_1 = require("./reachout.js");
const iq_js_1 = require("./iq.js");
/** Bounded fan-out: one stanza never produces unbounded work. */
const MAX_CHILDREN = 1024;
/**
 * HB-657 addendum 9: a dirty mark names one of the
 * recorded app-state collections — a ghost name
 * ('ghost_collection') reached the host callback,
 * burning its collection budget and refetching a
 * collection that does not exist. The name binds to
 * APP_STATE_COLLECTIONS at this boundary; anything
 * else states no dirty collection.
 */
const APP_STATE_COLLECTION_SET = new Set(appstate_js_1.APP_STATE_COLLECTIONS);
/** HB-982 addendum 24: ceiling on a Mex notification payload before JSON.parse. */
const MAX_MEX_NOTIFICATION_CHARS = 65_536;
/** HB-982 addendum 111: JSON.parse attempts one Mex stanza may spend. */
const MAX_MEX_PARSE_ATTEMPTS = 16;
// HB-676 addendum 77: the local one-level settle that lived here
// discarded whatever the settled then() returned, so a
// two/three-level thenable orphaned its deepest rejection. The
// kernel settleThenable (imported above) recurses to the end and
// covers both call sites below.
const MAX_PARTICIPANTS = 1024;
/** HB-982 addendum 41: participant/item entries examined per stanza branch — the caps count valid unique entries, so invalid/duplicate entries ahead of a valid one no longer spend them; this separate budget keeps each scan bounded. */
const MAX_ENTRY_EXAMINE = 8192;
const spendExamined = (budget) => {
    budget.remaining -= 1;
    return budget.remaining >= 0;
};
/**
 * HB-982 addendum 73: the stanza-level child cap counted raw
 * children before the tag filter, so 1024 junk children shadowed
 * a valid one at the tail (the addendum-41 pattern one level
 * up). Addendum 164 moved the cap behind dedupe in every
 * branch (it counts statements that survive dedupe), so the
 * branch tag sets that fed the old pre-dedupe cap are gone;
 * MAX_ENTRY_EXAMINE bounds the raw scan.
 */
const ACCOUNT_SYNC_CHILD_TAGS = new Set(['collection', 'disappearing_mode', 'blocklist']);
/**
 * HB-795 addendum 29: one user identity, several spellings
 * (device suffix, leading zeros) — dedupe keys and emitted ids
 * keyed on the verbatim string split one peer into ghosts. The
 * canonical spelling drops the device and the leading zeros.
 */
const canonicalUserPart = (value) => {
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        return undefined;
    }
    return /^\d+$/.test(parsed.user) ? parsed.user.replace(/^0+(?=\d)/, '') : parsed.user;
};
/** HB-982 addendum 40: longest display text (subject/reaction) surfaced from a stanza — overlong text counts as absent, like a blank one. */
const MAX_DISPLAY_TEXT_LENGTH = 4096;
/** HB-982 addendum 10: total participant/item ids one stanza may emit across all its children. */
const MAX_TOTAL_PARTICIPANTS = 65_536;
/** Remaining pre-key count below which the server asks for a top-up (recorded threshold). */
const MIN_PREKEY_COUNT = 5;
/** Longest disappearing-message duration the server offers (90 days). */
const MAX_EPHEMERAL_DURATION_SECONDS = 7_776_000;
/**
 * HB-859 addendum 1: ceiling for a stated epoch stamp — a t beyond
 * it is not a stated stamp. HB-974 addendum 44: the ceiling is the
 * tree's one wire-epoch bound (2100-01-01, the groups/messages
 * bound), not the contacts Date-domain bound — this branch
 * forwards raw seconds to the host callback, so a t in the year
 * 275760 stated nothing.
 */
const MAX_EPOCH_SECONDS = 4_102_444_800;
// HB-1004 addendum 216: Array.isArray itself throws on a revoked
// proxy; the shape probe is guarded so a revoked host value
// takes the site's structured refusal instead of a raw TypeError.
const isRecordValue = (value) => {
    try {
        return typeof value === 'object' && value !== null && !Array.isArray(value);
    }
    catch {
        return false;
    }
};
// A definitive refusal field on material that also
// carries lawful facts — acknowledged === false, a
// non-empty error, or a non-empty errors list — states
// the sender's own verdict that the material did not
// land, so the facts beside it state nothing (the
// chats/newsletter judgement, fix2179 / fix2184 /
// fix2226). Only the definitive fields are judged; a
// throwing field getter leaves the material unreadable,
// which this parser already treats as stating nothing,
// so it fails closed for that material alone. fix2279
// (batch 3.1.6) extends the same judgement to constructor
// material; a callable slot carrying the field is judged
// like any other material. fix2336–fix2339 extend it to
// the nested material under already-judged children: sync
// children and blocklist items, Mex update nodes, and
// group participant / device entries.
const hasDefinitiveRefusalField = (value) => {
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
/** HB-1004 addendum 211: a revoked-proxy error makes the catch-block instanceof throw raw; an unprobeable value is not a KernelError. */
const isKernelError = (value) => {
    try {
        return value instanceof errors_js_1.KernelError;
    }
    catch {
        return false;
    }
};
/**
 * HB-899 addendum 11: a typeof verdict accepts a revoked callable
 * as a live unsubscribe handle — every call then throws, so the
 * subscription can never be released. A live function answers
 * getPrototypeOf; a revoked one throws.
 */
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
 * HB-657: a group notification is only meaningful from the group it
 * describes (its state changes are addressed from the group JID, with
 * the acting member in the stanza's participant attribute) or from
 * the server. Any other sender is not authoritative for group state,
 * so its stanza is acked but never turned into events.
 */
/**
 * HB-657 addendum 2: a bare-domain sender ('@g.us', '@newsletter',
 * '@lid') carries no userpart and names nobody, yet the suffix-only
 * authority checks below accepted it as the group/channel/peer it
 * suffix-matched. Every authority branch requires a non-empty
 * userpart (the server address itself is the one exception).
 */
const hasUserpart = (jid) => jid.indexOf('@') > 0;
/**
 * HB-1018 addendum 13: a whitespace-only identifier names nobody,
 * yet the truthy guards below acked/emitted/called back for ' ' —
 * an ack to ' ' id ' ', a ghost blocklist/device jid, a dirty mark
 * for collection ' '. A blank inbound field counts as absent:
 * identifiers refuse whitespace anywhere (the chats/newsletter
 * shape); display text (a group subject, a reaction) refuses only
 * a trim-empty value.
 */
// HB-1018 addendum 24 / HB-982 addendum 17: control bytes and
// overlong ids name nobody either (shared predicate) — a stanza
// from/to a control-byte address is neither emitted nor acked.
const isNonBlankId = iq_js_1.isCleanIdentifier;
// HB-1018 addendum 96: peer display text carried C0
// controls and bidi overrides verbatim to the host (a
// U+202E subject spoofs its rendered name). The display
// alphabet refuses C0/DEL/C1 controls — tab/newline
// description formatting stays legal — and the bidi
// embedding/override and isolate controls.
const DISPLAY_TEXT_FORBIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const isNonBlankText = (value) => 
// HB-1018 addenda 67/74: a lone-surrogate subject,
// description or reaction states nothing — it is not
// emitted as a fact.
typeof value === 'string' && value.length <= MAX_DISPLAY_TEXT_LENGTH && value.trim().length > 0 && !(0, safe_render_js_1.hasLoneSurrogate)(value) && !DISPLAY_TEXT_FORBIDDEN.test(value);
/**
 * HB-609 addendum 63: the first usable (non-blank) text
 * among a node's named field children — a blank first
 * field used to shadow the stated value behind it.
 */
const firstUsableFieldText = (node, tag, budget) => {
    let examined = 0;
    for (const { tag: fieldTag, node: field } of (0, iq_js_1.iterateChildren)(node)) {
        // HB-982 addendum 111: every child examined spends
        // the budget — junk-tag children used to be free,
        // and the caller's stanza budget is shared.
        examined += 1;
        if (examined > MAX_ENTRY_EXAMINE || (budget !== undefined && !spendExamined(budget))) {
            break;
        }
        if (fieldTag !== tag) {
            continue;
        }
        const text = (0, iq_js_1.textOf)(field);
        if (isNonBlankText(text)) {
            return text;
        }
    }
    return undefined;
};
/** HB-657 addendum 4 / HB-926 addendum 1: a participant/author identity is bound to the user domains; any other domain names nobody in that slot. */
const isUserAddressId = (value) => isNonBlankId(value) && ((0, identity_js_1.classifyAddress)(value) === 'user-pn' || (0, identity_js_1.classifyAddress)(value) === 'user-lid');
/**
 * HB-849 addendum 9: a surfaced identity field carries a
 * decimal userpart in canonical spelling, device-stripped
 * — the domain binding alone let a leading-zero or
 * device-suffixed actor/user ride the event verbatim as a
 * ghost identity. A non-canonical value is omitted.
 */
const canonicalUserAddressOf = (value, kinds) => {
    if (!isNonBlankId(value) || !kinds.includes((0, identity_js_1.classifyAddress)(value))) {
        return undefined;
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined || !/^(?:0|[1-9][0-9]{0,31})$/.test(parsed.user)) {
        return undefined;
    }
    // HB-795 addendum 105 (fix1483): the canonical
    // identity kept the server verbatim, so one sender
    // stated hosted then plain emitted two chats.update
    // ids and two contacts.update ids — a host keying
    // on the emit id held two slots for one chat, and
    // the hosted id fed back into chatModify inherited
    // the addendum 102 split. Emit identity keys fold
    // hosted into its plain class (the HB-752 addendum
    // 6 / addendum 80 precedent for presence and
    // receipt emits); fields that publish the stanza's
    // own spelling do not pass through here.
    return `${parsed.user}@${(0, identity_js_1.foldedUserServer)(parsed.server)}`;
};
/**
 * HB-657 addendum 7: the sender binding was suffix-only — a
 * ghost group ('abc@g.us'), a leading-zero group, a foreign
 * domain on w:chat, a ghost channel and a ghost picture sender
 * were all emitted as facts keyed by an id no canonical lookup
 * could match. Each branch now binds its sender to the
 * canonical address of its domain before any emit (the
 * HB-849 addendum 9 shape: a canonical decimal userpart,
 * device-stripped; a non-canonical sender is acked by the
 * core without an event). Group segments cap at 32 digits
 * (HB-849 addendum 10).
 */
const CANONICAL_SENDER_SEGMENT = /^(?:0|[1-9][0-9]{0,31})$/;
const canonicalGroupAddressOf = (value) => {
    if (!isNonBlankId(value) || (0, identity_js_1.classifyAddress)(value) !== 'group') {
        return undefined;
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined) {
        return undefined;
    }
    const segments = parsed.user.split('-');
    // HB-849 addendum 34: a group segment of "0" names
    // no group — a w:gp2 stanza from 0@g.us passed this
    // authority gate and emitted updates for the ghost.
    if (segments.length > 2 || segments.some((segment) => !CANONICAL_SENDER_SEGMENT.test(segment) || segment === '0')) {
        return undefined;
    }
    return `${parsed.user}@g.us`;
};
const canonicalNewsletterAddressOf = (value) => {
    if (!isNonBlankId(value) || (0, identity_js_1.classifyAddress)(value) !== 'newsletter') {
        return undefined;
    }
    const parsed = (0, jid_js_1.parseJid)(value);
    if (parsed === undefined || !CANONICAL_SENDER_SEGMENT.test(parsed.user)) {
        return undefined;
    }
    return `${parsed.user}@newsletter`;
};
/** The canonical recorded chat address a w:chat sender names, or undefined. */
const canonicalChatAddressOf = (value) => {
    if (!isNonBlankId(value)) {
        return undefined;
    }
    const interop = (0, interop_js_1.parseInteropJid)(value);
    if (interop !== undefined) {
        return CANONICAL_SENDER_SEGMENT.test(interop.user) ? `${interop.integrator}-${interop.user}@${interop.server}` : undefined;
    }
    switch ((0, identity_js_1.classifyAddress)(value)) {
        case 'user-pn':
        case 'user-lid':
            return canonicalUserAddressOf(value, ['user-pn', 'user-lid']);
        case 'group':
            return canonicalGroupAddressOf(value);
        case 'newsletter':
            return canonicalNewsletterAddressOf(value);
        case 'broadcast': {
            const parsed = (0, jid_js_1.parseJid)(value);
            if (parsed === undefined) {
                return undefined;
            }
            return parsed.user === 'status' || CANONICAL_SENDER_SEGMENT.test(parsed.user) ? `${parsed.user}@broadcast` : undefined;
        }
        default:
            return undefined;
    }
};
/** A picture stanza describes its sender: a user, a group, or a channel. */
const canonicalPictureSenderOf = (value) => canonicalUserAddressOf(value, ['user-pn', 'user-lid']) ?? canonicalGroupAddressOf(value) ?? canonicalNewsletterAddressOf(value);
/**
 * HB-795 addendum 48: every identity form one participant entry
 * carries, primary first — the roster's cross-form dedupe
 * (addendum 44) mirrored for the notification participant lists.
 * The single participantIdOf key emitted one person twice when
 * the stanza named them once by LID (with their phone number
 * alongside) and once by phone number. An identity field in the
 * primary's own domain naming a different userpart names someone
 * else and is omitted (the roster's HB-849 addendum 16 guard),
 * so the dedupe never locks onto a ghost pairing.
 */
const participantIdentitiesOf = (entry) => {
    const primary = (0, iq_js_1.participantIdOf)(entry);
    if (primary === undefined) {
        return undefined;
    }
    const primaryUser = primary.split('@')[0];
    // HB-849 addendum 30: the primary's class comes from
    // classifyAddress, not the '@lid' suffix — a hosted-LID
    // primary read as PN dropped its legitimate PN pairing
    // (the person emitted twice) and accepted a foreign LID
    // pairing as its own.
    const primaryIsLid = (0, identity_js_1.classifyAddress)(primary) === 'user-lid';
    const phoneRaw = (0, iq_js_1.attrOf)(entry, 'phone_number');
    let phoneCandidate = canonicalUserAddressOf(phoneRaw, ['user-pn']);
    if (phoneCandidate === undefined && phoneRaw !== undefined && !phoneRaw.includes('@')) {
        // HB-849 addendum 25: a bare phone_number is the
        // same identity source participantIdOf accepts —
        // judged by the shared phone-format alphabet
        // (barePhonePnAddressOf, addendum 20), not by
        // mining every digit out of the text. The local
        // digit mine fabricated a PN from 'abc628111def'
        // and the cross-form dedupe then suppressed the
        // legitimate 628111 entry behind it.
        phoneCandidate = (0, iq_js_1.barePhonePnAddressOf)(phoneRaw);
    }
    const phoneNumber = phoneCandidate !== undefined && !primaryIsLid && phoneCandidate.split('@')[0] !== primaryUser ? undefined : phoneCandidate;
    const lidCandidate = canonicalUserAddressOf((0, iq_js_1.attrOf)(entry, 'lid'), ['user-lid']);
    const lid = lidCandidate !== undefined && primaryIsLid && lidCandidate.split('@')[0] !== primaryUser ? undefined : lidCandidate;
    const jidForm = canonicalUserAddressOf((0, iq_js_1.attrOf)(entry, 'jid'), ['user-pn', 'user-lid']);
    const identities = [];
    // HB-795 addendum 77: the identity forms dedupe by
    // the folded class+userpart key — the primary's
    // hosted twin stated as its own form is the same
    // identity, and the first stated form stays first.
    const seenIdentityKeys = new Set();
    for (const identity of [primary, phoneNumber, lid, jidForm]) {
        if (identity !== undefined && !seenIdentityKeys.has((0, identity_js_1.userIdentityKeyOf)(identity))) {
            seenIdentityKeys.add((0, identity_js_1.userIdentityKeyOf)(identity));
            identities.push(identity);
        }
    }
    return identities;
};
/** HB-657 addendum 4: the recorded newsletter participant actions (the participant-action vocabulary plus join). */
const NEWSLETTER_PARTICIPANT_ACTIONS = new Set(['add', 'remove', 'promote', 'demote', 'leave', 'join']);
/** HB-657 addendum 4: the recorded newsletter roles (newsletter viewer_metadata.role), matched case-insensitively — the wire also carries the lowercase spellings. */
const NEWSLETTER_ROLES = new Set(['admin', 'guest', 'owner', 'subscriber']);
const isGroupNotificationSender = (node, from) => {
    if ((0, iq_js_1.isServerJid)(from)) {
        return true;
    }
    // HB-657 addendum 7: the group sender binds canonically,
    // not by suffix. A present participant (the actor) binds
    // to the user domains: a group/channel actor is not
    // authoritative for group state. The actor's own
    // canonical spelling is the HB-849 addendum 9 field
    // binding downstream — a non-canonical actor is omitted
    // from the event, never emitted as a ghost fact, while
    // the group's own statement still stands.
    if (canonicalGroupAddressOf(from) === undefined) {
        return false;
    }
    const participant = (0, iq_js_1.attrOf)(node, 'participant');
    return (participant === undefined ||
        (hasUserpart(participant) && ((0, identity_js_1.classifyAddress)(participant) === 'user-pn' || (0, identity_js_1.classifyAddress)(participant) === 'user-lid')));
};
const PARTICIPANT_ACTIONS = ['add', 'remove', 'promote', 'demote', 'leave'];
/**
 * HB-875: the recorded device-change element tags of a devices
 * notification. The first child used to be trusted as the change
 * action whatever its tag, so a non-change child (an <error>, say)
 * that carried <device> elements fired the host callback with a
 * fabricated action.
 */
const DEVICE_CHANGE_TAGS = ['add', 'remove', 'update'];
/**
 * Strict non-negative integer parse for server-supplied values
 * that are surfaced to the host as facts (HB-856/HB-859): unlike
 * sanitizeInt, which collapses garbage to its fallback, a value
 * that is not a finite non-negative number (or a non-empty string
 * that parses to one) is rejected as undefined, so the caller can
 * skip the update entirely instead of surfacing a fabricated 0
 * the server never sent.
 */
const strictNonNegativeInt = (value) => {
    // HB-874 add. 1: only a plain decimal integer states a count or a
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
const isParticipantAction = (tag) => PARTICIPANT_ACTIONS.includes(tag);
/**
 * HB-904: read a low pre-key count out of an `encrypt` notification
 * stanza, or undefined when the stanza carries no usable low count.
 * The session layer (Client) reuses this directly on its notification
 * route: NotificationsService is never constructed in-tree, so its
 * onPreKeyCountLow callback has no consumer — without this shared
 * read, a mid-connection low-count report would never trigger a
 * top-up. The stanza must come from the server, and the count must
 * parse strictly (a garbage count collapsed to 0 used to fire a
 * spurious top-up request, HB-874).
 */
const lowPreKeyCountFromNotification = (node, from) => {
    if (!(0, iq_js_1.isServerJid)(from)) {
        return undefined;
    }
    // fix2226 (HB-672 addendum 11): the stanza node or
    // its content array carrying a definitive refusal
    // field stated no count, however lawful the count
    // child beside it reads.
    let nodeContent;
    try {
        nodeContent = node.content;
    }
    catch {
        return undefined;
    }
    if (hasDefinitiveRefusalField(node) || hasDefinitiveRefusalField(nodeContent)) {
        return undefined;
    }
    // HB-609 addendum 58: the first <count> child used to
    // decide — an unparseable first count shadowed a
    // usable second one. The first count that parses
    // strictly states the count; only a low one fires.
    // HB-982 addendum 111: the scan had no examined
    // budget — junk children ahead of the count were
    // walked without bound.
    let examined = 0;
    for (const { tag, node: countNode } of (0, iq_js_1.iterateChildren)(node)) {
        examined += 1;
        if (examined > MAX_ENTRY_EXAMINE) {
            break;
        }
        if (tag !== 'count') {
            continue;
        }
        // fix2226 (HB-672 addendum 11): a count child
        // carrying a definitive refusal field states no
        // count; the scan continues like it does past
        // an unparseable count.
        if (hasDefinitiveRefusalField(countNode)) {
            continue;
        }
        const count = strictNonNegativeInt((0, iq_js_1.attrOf)(countNode, 'value'));
        if (count !== undefined) {
            return count < MIN_PREKEY_COUNT ? count : undefined;
        }
    }
    return undefined;
};
exports.lowPreKeyCountFromNotification = lowPreKeyCountFromNotification;
class NotificationsService {
    port;
    bus;
    name = 'notifications';
    offs = [];
    /** Handles whose async release ack has not settled yet (fix1927). */
    pendingReleases = new Set();
    /**
     * HB-899 addendum 11: set by dispose() before any release is
     * attempted — a subscription whose unsubscribe cannot run
     * (a handle revoked after start) stays registered at the
     * port, and this flag is what keeps it inert. start()
     * clears it only on a fresh commit.
     */
    stopped = true;
    /**
     * HB-631 addendum 17: the parse generation. The
     * stopped latch silences a stanza's remaining emits
     * after a reentrant dispose (addendum 6), but a
     * reentrant dispose -> start clears the latch, so
     * the stanza's remaining children published into
     * the new lifecycle as fresh facts. handle() pins
     * the generation; dispose and start move it; every
     * parse emit/callback checks its pin.
     */
    generation = 0;
    options;
    /**
     * HB-1004 addendum 200: the bus emit slot, snapshotted
     * and bound at construction (the addendum 187 shape) —
     * every emit site read `this.bus?.emit` live, so an
     * emit getter turning hostile after construction threw
     * raw mid-stanza and dropped the children behind it.
     */
    busEmit;
    /**
     * HB-1004 addendum 211: the port.onNode slot,
     * snapshotted and bound at construction — start()
     * read it live off the port, so a getter flipping
     * after construction threw raw at subscribe time.
     */
    portOnNode;
    constructor(port, bus, options = {}) {
        this.port = port;
        this.bus = bus;
        // HB-786: a null port used to be stored verbatim and surface
        // as a raw TypeError on the first start() (port.onNode), so
        // refuse it at construction with a structured error instead
        // (mirrors HB-776 GroupsService).
        // HB-975 addendum 25: an array is not a port, a bus, or an
        // options record. HB-1004 addendum 216: the record probe
        // is guarded — a revoked proxy takes this same refusal.
        if (!isRecordValue(port)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'NotificationsService requires a session port', {});
        }
        // HB-975 addendum 54: the required port slot was
        // never checked — a port {} constructed cleanly
        // and start() died raw. HB-1004 addendum 158: the
        // slot reads are pinned under a guard, so a
        // throwing getter takes the same refusal.
        let onNodeSlot;
        try {
            onNodeSlot = port.onNode;
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'NotificationsService port.onNode could not be read', {});
        }
        if (!isLiveFunction(onNodeSlot)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'NotificationsService port.onNode must be a function', {});
        }
        // fix2279 (HB-775 addendum 38): constructor material
        // carrying a definitive refusal field beside its
        // lawful slots was never issued — the port, bus,
        // onNode/emit slots and each callback take the same
        // refusal as an error-only port, before any binding
        // or snapshot.
        if (hasDefinitiveRefusalField(port) || hasDefinitiveRefusalField(onNodeSlot)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'NotificationsService port carried a definitive refusal field', {});
        }
        try {
            this.portOnNode = onNodeSlot.bind(port);
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'NotificationsService port.onNode could not be bound', {});
        }
        if (bus !== undefined) {
            if (!isRecordValue(bus)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'NotificationsService bus must be an event bus with an emit() method', {});
            }
            let emitSlot;
            try {
                emitSlot = bus.emit;
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'NotificationsService bus.emit could not be read', {});
            }
            if (!isLiveFunction(emitSlot)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'NotificationsService bus must be an event bus with an emit() method', {});
            }
            // fix2279: the bus and its emit slot, as the port.
            if (hasDefinitiveRefusalField(bus) || hasDefinitiveRefusalField(emitSlot)) {
                throw new errors_js_1.KernelError('service/invalid-request', 'NotificationsService bus carried a definitive refusal field', {});
            }
            try {
                this.busEmit = emitSlot.bind(bus);
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', 'NotificationsService bus.emit could not be bound', {});
            }
        }
        // HB-775: a null options object used to be stored verbatim
        // (the default only covers undefined) and its first callback
        // deref threw a raw TypeError that handle() swallowed while
        // still acking the stanza — the host's callbacks vanished
        // silently. Refuse it at construction instead.
        if (!isRecordValue(options)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'NotificationsService options must be an object when provided', {});
        }
        // HB-775 add. 1 / HB-1004 add. 7: snapshot each callback
        // exactly once and validate it here. A non-function callback
        // used to be stored verbatim; its first deref threw a
        // TypeError that handle() swallowed, dropping every later
        // child of the stanza while still acking it — and a caller
        // mutating the options object after construction reached
        // the same hole with a callback that was valid at the gate.
        // HB-729 addendum 21: an unrecognised option key
        // (a typo'd 'onAppStateDiry') was dropped while
        // the recognised callbacks registered and the
        // service started — the host's dirty callback
        // never fired and app-state resync never
        // triggered from this path, with no signal.
        // Refuse keys outside the recorded set up front.
        let optionKeys;
        try {
            optionKeys = Object.keys(options);
        }
        catch {
            throw new errors_js_1.KernelError('service/invalid-request', 'NotificationsService options could not be read', {});
        }
        for (const key of optionKeys) {
            if (key !== 'onAppStateDirty' && key !== 'onDevicesUpdate' && key !== 'onPreKeyCountLow' && key !== 'onDisappearingMode') {
                throw new errors_js_1.KernelError('service/invalid-request', `NotificationsService options received an unrecognised key: ${(0, safe_render_js_1.sliceWellFormed)(key, 512)}`, { key: (0, safe_render_js_1.sliceWellFormed)(key, 512) });
            }
        }
        const snapshot = {};
        for (const field of ['onAppStateDirty', 'onDevicesUpdate', 'onPreKeyCountLow', 'onDisappearingMode']) {
            // HB-1004 addendum 123: a throwing callback getter is
            // the structured invalid-request verdict, never raw.
            let callback;
            try {
                callback = options[field];
            }
            catch {
                throw new errors_js_1.KernelError('service/invalid-request', `NotificationsService options.${field} could not be read`, { field });
            }
            if (callback !== undefined && !isLiveFunction(callback)) {
                throw new errors_js_1.KernelError('service/invalid-request', `NotificationsService options.${field} must be a function when provided`, { field });
            }
            // fix2279: each callback slot itself.
            if (callback !== undefined && hasDefinitiveRefusalField(callback)) {
                throw new errors_js_1.KernelError('service/invalid-request', `NotificationsService options.${field} carried a definitive refusal field`, { field });
            }
            if (callback !== undefined) {
                // HB-775 addendum 2 (fix1790): bind to the
                // options object — extracted unbound, a host
                // method using `this` received undefined,
                // threw, and the isolation catch swallowed
                // the callback entirely (mirrors the port/bus
                // binds above).
                try {
                    Object.assign(snapshot, { [field]: callback.bind(options) });
                }
                catch {
                    throw new errors_js_1.KernelError('service/invalid-request', `NotificationsService options.${field} could not be bound`, { field });
                }
            }
        }
        this.options = snapshot;
    }
    /**
     * HB-676 add. 27: host callbacks may be async (the option types
     * are `=> void`, which an async function satisfies), so a
     * rejecting callback used to escape as an unhandled rejection —
     * handle()'s try/catch only ever saw synchronous throws. Capture
     * the return value and swallow a thenable's rejection; a
     * synchronous throw is isolated the same way so one bad callback
     * cannot drop the stanza's remaining children.
     */
    /**
     * HB-1004 addendum 209: forward one event through
     * the bound snapshot, isolated per emit — a host
     * emit that throws synchronously (or returns a
     * rejecting thenable) loses this event only; it
     * must never abort the stanza's remaining children
     * or throw out of the parse path (the invokeCallback
     * isolation, applied to the bus side).
     */
    emitEvent(event, payload, generation) {
        // HB-631 addendum 6: a listener disposing the
        // service reentrantly on the first emit of a
        // stanza must silence the stanza's remaining
        // emits — the stopped latch is checked per emit,
        // not only at the subscription gate.
        // HB-631 addendum 17: the generation pin extends
        // that silence across a reentrant restart — the
        // latch is clear again in the new lifecycle, but
        // this stanza was received by the old one.
        if (this.stopped || generation !== this.generation || this.busEmit === undefined) {
            return;
        }
        try {
            (0, thenable_js_1.settleThenable)(this.busEmit(event, payload));
        }
        catch {
            // A throwing host bus loses this event only.
        }
    }
    invokeCallback(callback, generation, ...args) {
        // HB-631 addendum 6: a stopped service invokes no
        // host callback — a reentrant dispose on an
        // earlier emit of the same stanza silences the
        // callbacks behind it too.
        // HB-631 addendum 17: the generation pin silences
        // them across a reentrant restart as well.
        if (this.stopped || generation !== this.generation || callback === undefined) {
            return;
        }
        try {
            const result = callback(...args);
            // HB-676 addendum 128: settle the result
            // directly — the thenability pre-read here
            // consumed a flipping then getter's first
            // answer, so settleThenable's own single read
            // saw a non-function and the callback's async
            // failure vanished silently. settleThenable
            // guards the read itself and no-ops on a
            // non-thenable.
            (0, thenable_js_1.settleThenable)(result);
        }
        catch {
            // A host callback failure never costs the stanza its core ack
            // or its remaining children.
        }
    }
    start() {
        if (this.offs.length > 0 && !this.stopped) {
            return;
        }
        if (this.offs.length > 0) {
            // HB-899 addendum 11: a dispose() whose release
            // failed left its handle for this retry — release
            // it before subscribing again, or refuse rather
            // than stack a second live subscription.
            this.dispose();
            if (this.offs.length > 0) {
                throw new errors_js_1.KernelError('service/invalid-request', 'NotificationsService previous subscription could not be released', {});
            }
        }
        // HB-1004 addendum 211: subscribe through the
        // bound slot, wrapped — a host onNode throwing
        // synchronously escaped start() raw.
        // HB-631 addendum 17: this subscription speaks
        // for one generation — a dead handle left
        // registered at the port stays inert after a
        // restart moves the generation past it.
        this.generation += 1;
        const handlerGeneration = this.generation;
        let off;
        try {
            off = this.portOnNode('notification', (node) => {
                // HB-899 addendum 11: a subscription that was
                // refused at start or already disposed stays
                // inert even when its dead handle left it
                // registered at the port.
                if (this.stopped || this.offs.length === 0 || handlerGeneration !== this.generation) {
                    return;
                }
                void this.handle(node).catch(() => {
                    // handle() guards its whole body; this catch is the
                    // last line against an orphaned rejection escaping
                    // into the receive loop.
                });
            });
        }
        catch (error) {
            if (isKernelError(error)) {
                throw error;
            }
            throw new errors_js_1.KernelError('service/invalid-request', 'NotificationsService port onNode threw when subscribing', {});
        }
        // HB-899 addendum 8: a non-function handle pushed
        // verbatim made dispose() throw raw (or silently keep
        // the subscription) and the offs-length guard then read
        // the half-started service as started. Refuse it at
        // start, before the handle is committed. HB-899
        // addendum 11: a revoked callable takes the same
        // refusal — typeof alone accepted it as live.
        if (!isLiveFunction(off)) {
            throw new errors_js_1.KernelError('service/invalid-request', 'NotificationsService port onNode must return an unsubscribe function', {});
        }
        this.offs.push(off);
        this.stopped = false;
    }
    dispose() {
        // HB-899 addendum 11: stop processing first — a release
        // that cannot run must not leave a disposed service
        // emitting.
        this.stopped = true;
        // HB-631 addendum 17: move the parse generation so
        // a stanza mid-parse stops at this boundary even
        // if a start() follows reentrantly.
        this.generation += 1;
        // HB-899 addendum 4: do not splice-consume the handles up
        // front — an off() that throws synchronously (or a
        // non-function handle) used to lose its entry, so a retry
        // could never release that subscription. Each entry is
        // removed only after its off() succeeds; failures stay
        // for the next dispose() to retry, and every entry is
        // attempted in this pass regardless.
        for (const off of [...this.offs]) {
            // HB-899 addendum 21 (fix1639): a handle revoked
            // after start answered typeof 'function', threw on
            // every release attempt, and stayed retained —
            // bricking every restart. A handle that is not
            // live at release is treated as released (the
            // groups settleUnsubscribe discipline); the
            // generation guard keeps its handler inert.
            if (!isLiveFunction(off)) {
                this.offs.splice(this.offs.indexOf(off), 1);
                continue;
            }
            // HB-676 addendum 44: an unsubscribe may be async
            // (the `() => void` type admits an async function),
            // so its rejection must be isolated like a host
            // callback's — discarding the result left it as an
            // unhandled rejection out of dispose().
            if (this.pendingReleases.has(off)) {
                continue;
            }
            let returned;
            try {
                returned = off();
            }
            catch {
                // Teardown never surfaces an unsubscribe failure;
                // the entry stays so a later dispose() retries it.
                continue;
            }
            // HB-676 addendum 195 (fix1927): a false/null ack is
            // the port's definitive "not released" verdict —
            // discarding it dropped the entry and a restart
            // stacked a second handler over the leaked one.
            // It keeps the entry like a throw (start() then
            // refuses rather than stacking); a void ack stays
            // lawful. An async ack retains the entry until
            // settlement proves it is not false/null. The
            // HB-899 addendum 16 throwing-then-getter verdict
            // stands inside judgeAck: that release landed
            // when off() returned.
            const verdict = (0, thenable_js_1.judgeAck)(returned, (asyncVerdict) => {
                this.pendingReleases.delete(off);
                if (asyncVerdict === 'released') {
                    const at = this.offs.indexOf(off);
                    if (at >= 0) {
                        this.offs.splice(at, 1);
                    }
                }
            });
            if (verdict === 'pending') {
                this.pendingReleases.add(off);
            }
            else if (verdict === 'released') {
                this.offs.splice(this.offs.indexOf(off), 1);
            }
        }
    }
    async handle(node) {
        // HB-631 addendum 17: pin the generation this
        // stanza is parsed under.
        const generation = this.generation;
        const from = (0, iq_js_1.attrOf)(node, 'from');
        const id = (0, iq_js_1.attrOf)(node, 'id');
        try {
            // HB-947: a stanza with a sender but no id used to be
            // parsed and emitted yet could never be acked (an ack
            // names the stanza by id), so every redelivery re-emitted
            // the same events forever. An ack without an id is not a
            // recorded wire shape — the core ack cannot name such a
            // stanza either — so it is skipped entirely instead, like
            // a stanza with no sender. The ack itself is the client
            // core's (HB-1035 addendum 1); see the file header.
            if (isNonBlankId(from) && isNonBlankId(id)) {
                // fix2399 (HB-657 addendum 17): the stanza
                // itself, or the content array it carries,
                // bearing a definitive refusal field stated
                // the notification never landed, however
                // lawful its children read (fix2184/fix2338
                // judged those inner levels) — the stanza is
                // skipped with no emit or callback, while
                // the core ack that follows the handlers
                // still applies. An unreadable content
                // states nothing either way; the parsers
                // already read it as no children.
                let nodeContent;
                try {
                    nodeContent = node.content;
                }
                catch {
                    nodeContent = undefined;
                }
                if (!hasDefinitiveRefusalField(node) && !hasDefinitiveRefusalField(nodeContent)) {
                    this.parse(node, from, generation);
                }
            }
        }
        catch {
            // The parse helpers are defensive by construction; anything
            // that still slips through must not break the receive loop
            // or cost the stanza the core ack that follows the handlers.
        }
    }
    parse(node, from, generation) {
        // HB-657 addendum 2: no authority branch may fire for a
        // bare-domain sender with an empty userpart.
        if (!(0, iq_js_1.isServerJid)(from) && !hasUserpart(from)) {
            return;
        }
        const type = (0, iq_js_1.attrOf)(node, 'type');
        // The group notification type on the wire is 'w:gp2'. 'w:g2' is
        // the group iq namespace, not a verified notification type; it
        // stays accepted as an alias because the parse is identical, the
        // stanza is acked either way, and dropping it would silently
        // discard any peer that does send it.
        if (type === 'w:gp2' || type === 'w:g2') {
            if (isGroupNotificationSender(node, from)) {
                // HB-657 addendum 7: every group event below
                // keys on the canonical group id (the server
                // sender keeps its own form; only its create
                // branch names a group, from the embedded
                // node).
                this.parseGroupNotification(node, canonicalGroupAddressOf(from) ?? from, generation);
            }
        }
        else if (type === 'w:chat') {
            // No wire evidence for this type was found in the recorded
            // protocol facts; the branch is retained defensively because
            // it fabricates nothing (it echoes only the stanza sender)
            // and removing it would drop a previously handled shape.
            // HB-657 addendum 7: the echoed sender binds to a
            // recorded chat address — a foreign-domain or ghost
            // sender stated a chat fact for a chat that cannot
            // exist.
            const chatId = canonicalChatAddressOf(from);
            if (chatId !== undefined) {
                this.emitEvent('chats.update', { chats: [{ id: chatId }] }, generation);
            }
        }
        else if (type === 'account_sync') {
            // HB-657 add. 1: sender authority per type, like the
            // group branch above. Account/server sync marks and Mex
            // pushes are server statements; a newsletter stanza is
            // authoritative only from the channel it describes; a
            // devices stanza names a peer (user/LID address); a
            // picture stanza describes its sender, never the server
            // itself. Any other sender is acked but never turned
            // into events or host callbacks.
            if ((0, iq_js_1.isServerJid)(from)) {
                this.parseAccountSync(node, generation);
            }
        }
        else if (type === 'server_sync') {
            if ((0, iq_js_1.isServerJid)(from)) {
                this.parseServerSync(node, generation);
            }
        }
        else if (type === 'picture') {
            // HB-657 addendum 7: the picture sender binds to
            // the canonical user/group/channel address it
            // describes — 'not the server' alone let a ghost
            // sender surface as a contact/group fact.
            const pictureFrom = canonicalPictureSenderOf(from);
            if (pictureFrom !== undefined) {
                this.parsePicture(node, pictureFrom, generation);
            }
        }
        else if (type === 'newsletter') {
            // HB-657 addendum 7: only a canonical channel id
            // is authoritative for channel facts.
            const channelId = canonicalNewsletterAddressOf(from);
            if (channelId !== undefined) {
                this.parseNewsletterNotification(node, channelId, generation);
            }
        }
        else if (type === 'mex') {
            if ((0, iq_js_1.isServerJid)(from)) {
                this.parseMexNotification(node, generation);
            }
        }
        else if (type === 'devices') {
            // HB-657 addendum 10: the router gate was
            // suffix-only, so a hosted (@hosted /
            // @hosted.lid) peer's device change never reached
            // the parser that accepts those forms. The gate
            // judges the sender's address class.
            const senderKind = (0, identity_js_1.classifyAddress)(from);
            if (senderKind === 'user-pn' || senderKind === 'user-lid') {
                this.parseDevicesNotification(node, from, generation);
            }
        }
        else if (type === 'encrypt') {
            this.parseEncryptNotification(node, from, generation);
        }
        // Unknown types carry no event; the core ack still applies.
    }
    parseGroupNotification(node, from, generation) {
        // HB-926: the stanza's participant attribute names the ACTOR
        // (the admin who added/removed/changed something, or who
        // approved/rejected a join request). It used to be read only
        // by the sender guard and the ack echo, so once the stanza
        // was acked the actor was gone for good and hosts could not
        // attribute any group change. Every group event below now
        // carries it as `author` (plus the PN / username forms when
        // the stanza carries them), mirroring the newsletter
        // participants event's existing `author` field.
        // HB-1018 add. 14: a blank actor field names nobody — it
        // used to ride every group event as author ' '.
        const author = (0, iq_js_1.attrOf)(node, 'participant');
        const authorPn = (0, iq_js_1.attrOf)(node, 'participant_pn');
        const authorUsername = (0, iq_js_1.attrOf)(node, 'participant_username');
        // HB-926 addendum 1: the actor's alternate forms are
        // bound to their domains — authorPn is a phone-number
        // address, and a username carrying an '@' must name a
        // user domain; a channel/group address in either slot
        // used to ride the event as a ghost identity a host
        // LID<->PN mapper would then lock onto. The author
        // itself is bound the same way (the sender guard only
        // binds it on the group-sender path, not the server's).
        // HB-849 addendum 9: the domain binding above let
        // the spelling ride verbatim — a leading-zero or
        // device-suffixed actor surfaced as a ghost
        // identity. Each address form carries its
        // canonical spelling; a non-canonical userpart
        // omits the field. A bare username (no '@') is
        // not an address and keeps its text.
        const canonicalAuthor = canonicalUserAddressOf(author, ['user-pn', 'user-lid']);
        // HB-849 addendum 31: the domain binding above let a
        // PN form in the author's own PN class naming a
        // different userpart ride the event — a ghost
        // pairing naming someone else as the actor's phone
        // form, which the roster/attribution parsers omit.
        // A cross-class PN form is the legitimate LID
        // pairing and stands.
        const authorPnCandidate = canonicalUserAddressOf(authorPn, ['user-pn']);
        const canonicalAuthorPn = authorPnCandidate !== undefined &&
            canonicalAuthor !== undefined &&
            (0, identity_js_1.classifyAddress)(canonicalAuthor) === 'user-pn' &&
            authorPnCandidate.split('@')[0] !== canonicalAuthor.split('@')[0]
            ? undefined
            : authorPnCandidate;
        const canonicalAuthorUsername = isNonBlankId(authorUsername) && authorUsername.includes('@')
            ? canonicalUserAddressOf(authorUsername, ['user-pn', 'user-lid'])
            : isNonBlankId(authorUsername)
                ? authorUsername
                : undefined;
        const actorFields = {
            ...(canonicalAuthor !== undefined ? { author: canonicalAuthor } : {}),
            ...(canonicalAuthorPn !== undefined ? { authorPn: canonicalAuthorPn } : {}),
            ...(canonicalAuthorUsername !== undefined ? { authorUsername: canonicalAuthorUsername } : {})
        };
        // HB-982 addendum 10: nested caps multiplied — 1024 children
        // x 1024 participants emitted over a million ids from one
        // stanza. Participant ids (and create-roster entries) share
        // one total budget for the stanza.
        let participantBudget = MAX_TOTAL_PARTICIPANTS;
        // HB-795 addendum 51: dedupe ran inside one action
        // child only — two identical <add> children emitted
        // group-participants.update twice, two identical
        // <subject> children emitted groups.update twice.
        // Dedupe now spans the stanza's action children:
        // participant identities per action, and one emit
        // per distinct scalar statement (action + value).
        // HB-795 addendum 62: the stanza-wide seen-set
        // swallowed a toggle back — announce true>false>true
        // stopped at false, because the third statement
        // equalled the first. Dedupe now tracks the LAST
        // statement per slot: an exact repeat of the
        // immediately preceding statement for that slot is
        // the duplicate addenda 51/53 suppress, while a
        // statement that differs from the slot's last one
        // (including a return to an earlier value) emits.
        const lastParticipantAction = new Map();
        const lastGroupStatement = new Map();
        // HB-982 addendum 164: the child cap counts
        // statements that survive dedupe, not children
        // passing the tag filter — 1025 identical
        // children spent the cap on statements the
        // dedupe suppressed and shadowed a distinct
        // statement at the tail (the addendum 80
        // collection judgement, applied to this
        // branch). The examined budget still bounds
        // the raw scan.
        let childrenHandled = 0;
        let capExhausted = false;
        const spendStatementCap = () => {
            if (childrenHandled >= MAX_CHILDREN) {
                capExhausted = true;
                return false;
            }
            childrenHandled += 1;
            return true;
        };
        const statementOnce = (slot, value) => {
            if (lastGroupStatement.get(slot) === value) {
                return false;
            }
            if (!spendStatementCap()) {
                return false;
            }
            lastGroupStatement.set(slot, value);
            return true;
        };
        const budget = { remaining: MAX_ENTRY_EXAMINE };
        // HB-1004 addendum 97: iterateChildren reads each child's
        // tag exactly once; that pinned tag drives every branch
        // check and every emitted action below — re-reading the
        // tag let a flipping getter validate one action and
        // emit the opposite.
        for (const { tag: childTag, node: child } of (0, iq_js_1.iterateChildren)(node)) {
            if (!spendExamined(budget) || capExhausted) {
                break;
            }
            // fix2184 (HB-657 addendum 13): a child
            // carrying a definitive refusal field stated
            // its change did not land — it is skipped
            // like an unrecorded child, so no roster or
            // metadata statement rides on it.
            if (hasDefinitiveRefusalField(child)) {
                continue;
            }
            // HB-1007 addendum 5: a server-sent w:gp2 names no group
            // by its sender — only the create branch carries an
            // embedded group id. Every other branch used to emit
            // updates keyed by the server address itself (a ghost
            // group); skip them when the sender is the server.
            if ((0, iq_js_1.isServerJid)(from) && childTag !== 'create') {
                continue;
            }
            if (isParticipantAction(childTag)) {
                // HB-982 addendum 41: the cap counts valid UNIQUE
                // participants — capping the raw scan first let
                // 1024 invalid entries shadow a valid one, and
                // duplicates were emitted verbatim. A separate
                // examined budget bounds the scan.
                // HB-795 addendum 48: uniqueness is cross-form —
                // every identity form an entry carries keys the
                // same slot, so one person named by LID and by
                // phone number in one stanza emits once.
                const participants = [];
                for (const { tag: entryTag, node: entry } of (0, iq_js_1.iterateChildren)(child)) {
                    if (!spendExamined(budget) || participants.length >= Math.min(MAX_PARTICIPANTS, participantBudget)) {
                        break;
                    }
                    if (entryTag !== 'participant') {
                        continue;
                    }
                    // fix2338 (HB-657 addendum 15): a participant
                    // entry carrying a definitive refusal field
                    // stated its roster change did not land — it
                    // is skipped like a ghost entry, so no
                    // participant rides the emit on it.
                    if (hasDefinitiveRefusalField(entry)) {
                        continue;
                    }
                    const identities = participantIdentitiesOf(entry);
                    // HB-795 addendum 77: the dedupe keys fold
                    // the hosted class — the same person
                    // stated plain and hosted in one stanza
                    // emits once, under the first stated form.
                    if (identities !== undefined && !identities.some((identity) => lastParticipantAction.get((0, identity_js_1.userIdentityKeyOf)(identity)) === childTag)) {
                        for (const identity of identities) {
                            lastParticipantAction.set((0, identity_js_1.userIdentityKeyOf)(identity), childTag);
                        }
                        participants.push(identities[0]);
                    }
                }
                // HB-682 add. 1: an action naming no participant is not a
                // participant change — emitting an empty list would report
                // a change with nobody in it (same guard as HB-682).
                participantBudget -= participants.length;
                // HB-982 addendum 164: the cap spends
                // only when the dedupe above left a
                // statement to emit.
                if (participants.length > 0 && spendStatementCap()) {
                    this.emitEvent('group-participants.update', { id: from, participants, action: childTag, ...actorFields }, generation);
                }
            }
            else if (childTag === 'modify') {
                // A participant changed number: same payload shape as the
                // participant-action branch, with 'modify' as the action.
                // HB-982 addendum 41: same valid-unique cap as the
                // participant-action branch above.
                // HB-795 addendum 48: same cross-form dedupe.
                const participants = [];
                for (const { tag: entryTag, node: entry } of (0, iq_js_1.iterateChildren)(child)) {
                    if (!spendExamined(budget) || participants.length >= Math.min(MAX_PARTICIPANTS, participantBudget)) {
                        break;
                    }
                    if (entryTag !== 'participant') {
                        continue;
                    }
                    // fix2338: the modify branch's participant
                    // entries take the same definitive judgement
                    // as the participant-action branch above.
                    if (hasDefinitiveRefusalField(entry)) {
                        continue;
                    }
                    const identities = participantIdentitiesOf(entry);
                    if (identities !== undefined && !identities.some((identity) => lastParticipantAction.get((0, identity_js_1.userIdentityKeyOf)(identity)) === 'modify')) {
                        for (const identity of identities) {
                            lastParticipantAction.set((0, identity_js_1.userIdentityKeyOf)(identity), 'modify');
                        }
                        participants.push(identities[0]);
                    }
                }
                // HB-682 add. 1: same empty-participants guard as the
                // participant-action branch above.
                participantBudget -= participants.length;
                if (participants.length > 0 && spendStatementCap()) {
                    this.emitEvent('group-participants.update', { id: from, participants, action: 'modify', ...actorFields }, generation);
                }
            }
            else if (childTag === 'create') {
                // The <group> child carries the new group's metadata in
                // the same shape the group metadata parser reads. A
                // malformed node skips only this child — the stanza is
                // still acked and later children still parse.
                // HB-609 addendum 61: the first <group> child used
                // to decide the verdict — a broken first child
                // shadowed the valid group behind it and the
                // upsert was lost. Candidates are tried in order
                // until one parses and names the sender (the
                // addendum 58 shape); only the winning candidate
                // spends the participant budget.
                // HB-982 addendum 98: the candidate scan counts
                // every child examined — each group candidate
                // pays a full parse, so junk children ahead of
                // the valid group used to multiply that work
                // without the examined budget sibling branches
                // carry.
                for (const { tag: groupTag, node: groupNode } of (0, iq_js_1.iterateChildren)(child)) {
                    if (!spendExamined(budget)) {
                        break;
                    }
                    if (groupTag !== 'group') {
                        continue;
                    }
                    try {
                        const metadata = (0, groups_js_1.parseGroupNode)(groupNode, participantBudget, undefined, budget);
                        // HB-1007 addendum 2: the embedded <group> id
                        // was upserted unchecked — a create stanza
                        // from group A could plant group B's metadata
                        // and chat row. Only the server may announce
                        // a group other than the sender itself.
                        if (!(0, iq_js_1.isServerJid)(from) && metadata.id !== from) {
                            continue;
                        }
                        participantBudget -= metadata.participants.length;
                        // HB-1004 addendum 170: the chats.upsert
                        // fields are snapshotted before the first
                        // emit and the upsert carries a copy — a
                        // groups.upsert listener mutating the
                        // payload used to poison the chat row
                        // built from the same object right after
                        // (the createGroup copy judgement).
                        const chatId = metadata.id;
                        const chatName = metadata.subject;
                        const chatCreation = metadata.creation;
                        // HB-795 addendum 65: the dedupe keyed on
                        // the group id alone, so a second create
                        // in one stanza carrying different
                        // metadata was swallowed as a duplicate
                        // of the first. The statement is the
                        // metadata the upsert carries — an exact
                        // repeat still dedupes, a restated group
                        // emits its own upsert.
                        const createStatement = JSON.stringify(metadata, (_key, value) => value instanceof Uint8Array ? [...value] : value);
                        if (!statementOnce('create', createStatement)) {
                            break;
                        }
                        this.emitEvent('groups.upsert', { groups: [(0, groups_js_1.copyGroupMetadata)(metadata)] }, generation);
                        this.emitEvent('chats.upsert', {
                            chats: [
                                {
                                    id: chatId,
                                    name: chatName,
                                    ...(chatCreation !== undefined ? { conversationTimestamp: chatCreation } : {})
                                }
                            ]
                        }, generation);
                        break;
                    }
                    catch {
                        // parseGroupNode rejects a malformed node with a
                        // structured error; the notification path never throws.
                    }
                }
            }
            else if (childTag === 'subject') {
                const subject = (0, iq_js_1.attrOf)(child, 'subject');
                if (isNonBlankText(subject) && statementOnce('subject', subject)) {
                    this.emitEvent('groups.update', { groups: [{ id: from, subject, ...actorFields }] }, generation);
                }
            }
            else if (childTag === 'description') {
                // HB-609 addendum 63: the first <body> used to
                // decide through a nullish chain — a blank
                // first body is not nullish, so it shadowed
                // a valid second body and the desc attribute
                // behind it. The first usable text wins:
                // body candidates in order, then the node's
                // own text, then the desc attribute.
                let rawDescription;
                for (const { tag: bodyTag, node: body } of (0, iq_js_1.iterateChildren)(child)) {
                    if (!spendExamined(budget)) {
                        break;
                    }
                    if (bodyTag !== 'body') {
                        continue;
                    }
                    // fix2461 (HB-657 addendum 19): a body
                    // carrying a definitive refusal beside
                    // its lawful text states no description
                    // — it skips like an unrecorded inner
                    // node, so a lawful body (or the desc
                    // fallback) behind it still lands.
                    if (hasDefinitiveRefusalField(body)) {
                        continue;
                    }
                    const candidate = (0, iq_js_1.textOf)(body);
                    if (isNonBlankText(candidate)) {
                        rawDescription = candidate;
                        break;
                    }
                }
                if (rawDescription === undefined) {
                    const ownText = (0, iq_js_1.textOf)(child);
                    rawDescription = isNonBlankText(ownText) ? ownText : (0, iq_js_1.attrOf)(child, 'desc');
                }
                // HB-1018 add. 14: a whitespace-only description states
                // nothing — blank counts as absent, like a bare child.
                const description = isNonBlankText(rawDescription) ? rawDescription : undefined;
                // HB-672 addendum 3: a bare <description/> carries
                // no description at all — emitting a groups.update
                // naming only the id reports a change that did not
                // happen (hosts refetch / record a no-op update).
                // The sibling branches guard their emits the same
                // way; skip the emit when there is nothing to say.
                // HB-912 addendum 6: the description id rides the
                // update when the node states a clean one (the
                // metadata-parse judgement) — without it the cache
                // paired the new body with the superseded id, and
                // the next own edit chained from a stale prev.
                const descriptionId = (0, iq_js_1.attrOf)(child, 'id');
                // HB-912 addendum 11: a delete statement
                // (delete="true", the form this tree's own
                // encoders send) states the description is
                // gone — the branch read only bodies, so the
                // delete emitted nothing and the cache kept
                // the deleted body+id without bound, the
                // next edit chaining its prev from the
                // deleted id. The delete states
                // description: null, the merge's delete
                // form, and wins over any body beside it.
                // HB-912 addendum 13: the branch splits on the
                // delete ATTRIBUTE, not on statementOnce's
                // answer — a second identical delete statement
                // was deduped by statementOnce, the failed
                // condition fell through to the set branch, and
                // the set branch emitted the very body the
                // delete had just declared gone, resurrecting
                // it in the merge cache. A delete statement is
                // terminal for its child: deduped or not, it
                // never reads as a set.
                if ((0, iq_js_1.attrOf)(child, 'delete') === 'true') {
                    // fix1951 (HB-795 addendum 141): description is one
                    // scalar field, so one dedupe slot carries id+body —
                    // per-id slots swallowed a lawful toggle-back to an
                    // earlier id's statement.
                    if (statementOnce('description', JSON.stringify([isNonBlankId(descriptionId) ? descriptionId : '', 'delete']))) {
                        this.emitEvent('groups.update', {
                            groups: [
                                {
                                    id: from,
                                    description: null,
                                    ...(isNonBlankId(descriptionId) ? { descriptionId } : {}),
                                    ...actorFields
                                }
                            ]
                        }, generation);
                    }
                }
                else if (description !== undefined && statementOnce('description', JSON.stringify([isNonBlankId(descriptionId) ? descriptionId : '', 'set', description]))) {
                    this.emitEvent('groups.update', {
                        groups: [
                            {
                                id: from,
                                description,
                                ...(isNonBlankId(descriptionId) ? { descriptionId } : {}),
                                ...actorFields
                            }
                        ]
                    }, generation);
                }
            }
            else if (childTag === 'request' ||
                childTag === 'membership_approval_request' ||
                childTag === 'created_membership_requests' ||
                childTag === 'revoked_membership_requests') {
                // HB-682: a join request nobody can be attributed to is
                // not a request — emitting without a participant would
                // fabricate a request from no one.
                // HB-609 addendum 63: the first <participant>
                // child used to decide — a wrong-domain first
                // participant shadowed the valid requester
                // behind it and the join request vanished.
                // Candidates are tried in order until one
                // names a participant.
                let participant = (0, iq_js_1.participantIdOf)(child);
                if (participant === undefined) {
                    for (const { tag: participantTag, node: participantNode } of (0, iq_js_1.iterateChildren)(child)) {
                        if (!spendExamined(budget)) {
                            break;
                        }
                        if (participantTag !== 'participant') {
                            continue;
                        }
                        // fix2460 (HB-657 addendum 18): a
                        // join-request participant entry
                        // carrying a definitive refusal
                        // beside its lawful jid stated no
                        // request — it skips like a ghost
                        // entry (the fix2338 judgement).
                        if (hasDefinitiveRefusalField(participantNode)) {
                            continue;
                        }
                        participant = (0, iq_js_1.participantIdOf)(participantNode);
                        if (participant !== undefined) {
                            break;
                        }
                    }
                }
                // HB-795 addendum 108 (fix1503): the dedupe
                // slot and the emitted participant fold the
                // hosted class — the same requester stated
                // hosted then plain in one stanza emitted
                // twice for one fact, and a host keying on
                // the emitted id held two slots for one
                // person. Attribution fields (actorFields)
                // stay verbatim by design (addendum 105).
                const foldedParticipant = participant === undefined ? undefined : (0, identity_js_1.userIdentityKeyOf)(participant);
                if (participant && foldedParticipant !== undefined && statementOnce(`join-request:${foldedParticipant}`, childTag)) {
                    this.emitEvent('group.join-request', {
                        id: from,
                        participant: foldedParticipant,
                        action: childTag,
                        ...actorFields
                    }, generation);
                }
            }
            else if (childTag === 'invite') {
                // HB-661: the invite link changed (a fresh code) or was
                // revoked (no code attribute). The groups.update shape
                // gains the code so hosts holding a cached code learn
                // it is stale; a missing code reports inviteCode: null.
                // HB-914 addendum 5: a code attribute that is present
                // but malformed (whitespace, control bytes, overlong)
                // states no revocation — reading it as null made
                // hosts drop a live cached code. Present-but-
                // malformed is not absent: skip the emit.
                // HB-914 addendum 7: attrOf maps a present
                // code="" to absent, so the empty form slipped
                // the addendum 5 distinction and fabricated a
                // revocation — presence is read raw here, and
                // only a truly absent attribute revokes.
                let rawCode;
                let codeUnreadable = false;
                try {
                    rawCode = child.attrs?.['code'];
                }
                catch {
                    codeUnreadable = true;
                }
                // HB-939 addendum 1: a present code outside
                // the recorded invite charset ('a/b?x')
                // states no code a host may compose a URL
                // from — present-but-malformed skips the
                // emit, like the addendum 5 shapes above.
                const usableCode = isNonBlankId(rawCode) && /^[A-Za-z0-9_-]+$/.test(rawCode) ? rawCode : undefined;
                if (!codeUnreadable && (rawCode === undefined || usableCode !== undefined) && statementOnce('invite', usableCode ?? '')) {
                    this.emitEvent('groups.update', {
                        groups: [{ id: from, inviteCode: usableCode ?? null, ...actorFields }]
                    }, generation);
                }
            }
            else if (childTag === 'announcement' || childTag === 'not_announcement') {
                if (statementOnce('announce', childTag)) {
                    this.emitEvent('groups.update', { groups: [{ id: from, announce: childTag === 'announcement', ...actorFields }] }, generation);
                }
            }
            else if (childTag === 'locked' || childTag === 'unlocked') {
                if (statementOnce('restrict', childTag)) {
                    this.emitEvent('groups.update', { groups: [{ id: from, restrict: childTag === 'locked', ...actorFields }] }, generation);
                }
            }
            else if (childTag === 'ephemeral') {
                // Without an expiration attribute the stanza states no
                // duration; reporting 0 would fabricate "ephemeral off".
                // HB-874: a garbage expiration collapsed to the same
                // fabricated 0 through sanitizeInt — parse strictly
                // and skip the update when the value is not a real
                // non-negative duration.
                const expiration = (0, iq_js_1.attrOf)(child, 'expiration');
                if (expiration !== undefined) {
                    const duration = strictNonNegativeInt(expiration);
                    // HB-912 add. 3: above the 90-day server maximum is
                    // not a stated duration — the cache merge refuses
                    // it, so emitting it made event and cache disagree.
                    if (duration !== undefined && duration <= MAX_EPHEMERAL_DURATION_SECONDS && statementOnce('ephemeral', String(duration))) {
                        this.emitEvent('groups.update', { groups: [{ id: from, ephemeralDuration: duration, ...actorFields }] }, generation);
                    }
                }
            }
            else if (childTag === 'not_ephemeral') {
                if (statementOnce('ephemeral', 'off')) {
                    this.emitEvent('groups.update', { groups: [{ id: from, ephemeralDuration: 0, ...actorFields }] }, generation);
                }
            }
            else if (childTag === 'member_add_mode') {
                // HB-914: only the two recorded texts state a mode —
                // any other present text used to fall through to
                // 'admin', fabricating a setting change the server
                // never sent and merging it into the cached metadata.
                // An unrecorded text is skipped, like the ephemeral
                // branch above.
                const mode = (0, iq_js_1.textOf)(child);
                if ((mode === 'all_member_add' || mode === 'admin_add') && statementOnce('member_add_mode', mode)) {
                    this.emitEvent('groups.update', {
                        groups: [{ id: from, memberAddMode: mode === 'all_member_add' ? 'all_member' : 'admin', ...actorFields }]
                    }, generation);
                }
            }
            else if (childTag === 'membership_approval_mode') {
                // Without a group_join state the stanza states no mode;
                // defaulting to true would fabricate a setting change.
                // HB-914 add. 1: a PRESENT but unrecorded state is the
                // same fabrication in the other direction — it used to
                // collapse to false. Only 'on' / 'off' state a mode.
                // HB-609 addendum 63: the first <group_join>
                // used to decide — an unrecorded first state
                // shadowed the stated mode behind it. The
                // first recorded state wins.
                let state;
                for (const { tag: joinTag, node: joinNode } of (0, iq_js_1.iterateChildren)(child)) {
                    if (!spendExamined(budget)) {
                        break;
                    }
                    if (joinTag !== 'group_join') {
                        continue;
                    }
                    // fix2461 (HB-657 addendum 19): a
                    // group_join carrying a definitive
                    // refusal beside its lawful state
                    // states no mode — it skips like an
                    // unrecorded inner node, so a lawful
                    // state behind it still lands.
                    if (hasDefinitiveRefusalField(joinNode)) {
                        continue;
                    }
                    const candidate = (0, iq_js_1.attrOf)(joinNode, 'state');
                    if (candidate === 'on' || candidate === 'off') {
                        state = candidate;
                        break;
                    }
                }
                if ((state === 'on' || state === 'off') && statementOnce('joinApprovalMode', state)) {
                    this.emitEvent('groups.update', { groups: [{ id: from, joinApprovalMode: state === 'on', ...actorFields }] }, generation);
                }
            }
            else if (childTag === tokens_js_1.MEMBER_TAG_APPDATA_VALUE) {
                // HB-682: same guard as the join-request branch — a tag
                // update without a resolvable member names no one.
                // HB-609 addendum 63: the first <participant>
                // child used to decide (the join-request
                // mirror) — candidates are tried in order
                // until one names a participant.
                let participant;
                for (const { tag: participantTag, node: participantNode } of (0, iq_js_1.iterateChildren)(child)) {
                    if (!spendExamined(budget)) {
                        break;
                    }
                    if (participantTag !== 'participant') {
                        continue;
                    }
                    // fix2460 (HB-657 addendum 18): a
                    // member-tag participant entry carrying
                    // a definitive refusal beside its
                    // lawful jid stated no tag update — it
                    // skips like a ghost entry (the
                    // fix2338 judgement).
                    if (hasDefinitiveRefusalField(participantNode)) {
                        continue;
                    }
                    participant = (0, iq_js_1.participantIdOf)(participantNode);
                    if (participant !== undefined) {
                        break;
                    }
                }
                participant ??= (0, iq_js_1.participantIdOf)(child);
                // HB-795 addendum 108 (fix1503): slot and
                // emitted participant fold the hosted class,
                // like the join-request surface above.
                const foldedParticipant = participant === undefined ? undefined : (0, identity_js_1.userIdentityKeyOf)(participant);
                if (participant && foldedParticipant !== undefined && statementOnce(`member-tag:${foldedParticipant}`, 'tag')) {
                    this.emitEvent('group.member-tag.update', {
                        id: from,
                        participant: foldedParticipant
                    }, generation);
                }
            }
            // Any other child is ignored; the stanza is still acked.
        }
    }
    parseAccountSync(node, generation) {
        // HB-982 addendum 10: blocklist items share one total budget
        // across the stanza's children, like group participants.
        let itemBudget = MAX_TOTAL_PARTICIPANTS;
        // HB-795 add. 26: one stanza naming the same dirty
        // collection (or the same blocklist delta) twice
        // fired the callback/emit twice. Deltas dedupe
        // within the stanza — first copy wins.
        const seenDirty = new Set();
        // HB-795 addendum 53: the disappearing-mode statement
        // also dedupes within the stanza — the same stated
        // duration and time twice is one statement.
        // HB-795 addendum 62: last statement per slot, like the group branch.
        let lastDisappearingKey;
        const lastBlocklistAction = new Map();
        // HB-982 addendum 111: one examined budget for the
        // stanza — the outer scan and the blocklist item
        // scans spend it together.
        const budget = { remaining: MAX_ENTRY_EXAMINE };
        let childrenHandled = 0;
        // HB-982 addendum 164: like the collection
        // judgement below, the disappearing/blocklist
        // branches spend the cap only on a statement
        // that survives dedupe — 1025 identical
        // disappearing_mode children spent it before
        // the dedupe and shadowed a tail blocklist.
        let capExhausted = false;
        const spendStatementCap = () => {
            if (childrenHandled >= MAX_CHILDREN) {
                capExhausted = true;
                return false;
            }
            childrenHandled += 1;
            return true;
        };
        for (const { tag: childTag, node: child } of (0, iq_js_1.iterateChildren)(node)) {
            if (!spendExamined(budget) || capExhausted) {
                break;
            }
            // fix2336 (HB-657 addendum 14): a sync child
            // carrying a definitive refusal field stated its
            // collection, disappearing-mode or blocklist
            // change did not land — it is skipped like an
            // unrecorded child, with no callback or emit.
            if (hasDefinitiveRefusalField(child)) {
                continue;
            }
            // HB-982 addendum 80: the handled cap counted
            // every collection child before the dirty
            // filter and the dedupe, so 1024 duplicates
            // shadowed a distinct collection behind them.
            // A collection spends the cap only when it
            // names a new dirty collection; the examined
            // budget bounds the raw scan.
            if (childTag === 'collection') {
                if ((0, iq_js_1.attrOf)(child, 'type') !== 'dirty') {
                    continue;
                }
                const name = (0, iq_js_1.attrOf)(child, 'name');
                if (isNonBlankId(name) && APP_STATE_COLLECTION_SET.has(name) && !seenDirty.has(name)) {
                    if (childrenHandled >= MAX_CHILDREN) {
                        break;
                    }
                    childrenHandled += 1;
                    seenDirty.add(name);
                    this.invokeCallback(this.options.onAppStateDirty, generation, name);
                }
            }
            else if (childTag === 'disappearing_mode') {
                // HB-713: the account default disappearing mode changed.
                // The registered creds.update shape carries only which
                // fields changed; the values ride the dedicated callback.
                // HB-859: the values are surfaced as facts, so they are
                // parsed strictly — a malformed duration or t skips the
                // update entirely instead of fabricating (0, 0). An
                // absent t keeps the recorded default of 0.
                const duration = strictNonNegativeInt((0, iq_js_1.attrOf)(child, 'duration'));
                // HB-859 addendum 1: attrOf mapped a present
                // t="" to absent, so it took the 0 default
                // and announced epoch 0 as a stated fact —
                // present-but-empty is malformed, like
                // t="xyz", and skips the update. Only a
                // truly absent t keeps the 0 default. The
                // stated stamp also takes the epoch ceiling
                // the contacts status t carries.
                let tPresent = true;
                let tRaw;
                try {
                    tRaw = child.attrs?.['t'];
                    tPresent = tRaw !== undefined;
                }
                catch {
                    tRaw = undefined;
                }
                const t = !tPresent ? 0 : strictNonNegativeInt(tRaw);
                // HB-912 add. 3: same cap as the group ephemeral
                // branch — a duration past the server maximum is
                // not a stated default, so nothing is announced.
                if (duration !== undefined && duration <= MAX_EPHEMERAL_DURATION_SECONDS && t !== undefined && t <= MAX_EPOCH_SECONDS) {
                    // HB-795 addendum 53: the same stated
                    // (duration, t) twice in one stanza
                    // announced twice — the statement
                    // dedupes within the stanza, first
                    // copy wins.
                    const disappearingKey = `${duration}\u0000${t}`;
                    if (lastDisappearingKey === disappearingKey) {
                        continue;
                    }
                    if (!spendStatementCap()) {
                        break;
                    }
                    lastDisappearingKey = disappearingKey;
                    this.emitEvent('creds.update', { changed: ['defaultDisappearingMode'] }, generation);
                    this.invokeCallback(this.options.onDisappearingMode, generation, duration, t);
                }
            }
            else if (childTag === 'blocklist') {
                // HB-713: per-item blocklist deltas, mirroring the
                // outbound updateBlockStatus event shape.
                // HB-982 addendum 49: the item budget counts entries
                // that pass jid validation — capping the raw scan
                // first let blank entries spend the whole budget
                // ahead of a valid one. A separate examined
                // budget bounds the scan.
                let itemsEmitted = 0;
                // HB-982 addendum 164: the child cap
                // spends once per blocklist child that
                // states a new delta — a child whose
                // items all dedupe away spends nothing.
                let capSpentForChild = false;
                for (const { tag: itemTag, node: item } of (0, iq_js_1.iterateChildren)(child)) {
                    if (!spendExamined(budget) || itemBudget <= 0 || itemsEmitted >= MAX_PARTICIPANTS) {
                        break;
                    }
                    if (itemTag !== 'item') {
                        continue;
                    }
                    // fix2336: a blocklist item carrying a
                    // definitive refusal field stated its delta
                    // did not land — it is skipped like an
                    // unrecorded item, with no emit.
                    if (hasDefinitiveRefusalField(item)) {
                        continue;
                    }
                    const jid = (0, iq_js_1.attrOf)(item, 'jid');
                    // HB-657 addendum 3: a blocklist entry names a
                    // blocked USER — a group/newsletter jid here
                    // emitted as a blocked contact. Only user
                    // addresses are blocklist entries.
                    // HB-849 addendum 12: the domain binding
                    // alone let a non-digit userpart and a
                    // 200-digit userpart emit as blocked
                    // contacts — ghost identities no canonical
                    // lookup could name. The entry binds to
                    // the canonical capped user address, like
                    // every surfaced identity field.
                    const canonicalJid = canonicalUserAddressOf(jid, ['user-pn', 'user-lid']);
                    if (canonicalJid === undefined) {
                        continue;
                    }
                    // HB-657 addendum 3: the action is the recorded
                    // block/unblock pair (the outbound
                    // updateBlockStatus closed set) — any other
                    // text is not surfaced as an action.
                    // HB-672 addendum 6: an entry whose action is
                    // outside that pair states no direction —
                    // emitting blocklist.update without an action
                    // announced a change nobody could apply. Skip
                    // the entry entirely, like the bare-emit guards
                    // of the sibling branches; it also spends no
                    // dedupe slot or item budget.
                    const action = (0, iq_js_1.attrOf)(item, 'action');
                    if (action !== 'block' && action !== 'unblock') {
                        continue;
                    }
                    // HB-795 addendum 29: the same blocked
                    // user in a device-suffixed spelling is
                    // the same delta — key and emit carry
                    // the canonical spelling the binding
                    // above produced. Addendum 108
                    // (fix1503): the hosted class folds
                    // the same way — one user stated
                    // hosted then plain is one delta under
                    // one emitted id.
                    const foldedJid = (0, identity_js_1.userIdentityKeyOf)(canonicalJid);
                    if (lastBlocklistAction.get(foldedJid) === action) {
                        continue;
                    }
                    if (!capSpentForChild) {
                        if (!spendStatementCap()) {
                            break;
                        }
                        capSpentForChild = true;
                    }
                    lastBlocklistAction.set(foldedJid, action);
                    itemBudget -= 1;
                    itemsEmitted += 1;
                    this.emitEvent('blocklist.update', {
                        blocklist: [foldedJid],
                        action
                    }, generation);
                }
            }
        }
    }
    /** HB-667/HB-713: the server asks for one app-state collection to be refetched — the same dirty route account_sync uses. */
    parseServerSync(node, generation) {
        // HB-795 add. 26: the same collection named twice in
        // one stanza fired the dirty callback twice.
        // HB-982 addendum 80: the child cap counted raw
        // collection children before the dedupe, so 1024
        // duplicates shadowed a distinct collection behind
        // them. The cap counts distinct dirty collections;
        // a separate examined budget bounds the scan.
        const seenDirty = new Set();
        let collectionsExamined = 0;
        for (const { tag: collectionTag, node: collection } of (0, iq_js_1.iterateChildren)(node)) {
            // HB-982 addendum 111: every child examined
            // spends the budget — junk-tag children used
            // to be free.
            collectionsExamined += 1;
            if (collectionsExamined > MAX_ENTRY_EXAMINE || seenDirty.size >= MAX_CHILDREN) {
                break;
            }
            if (collectionTag !== 'collection') {
                continue;
            }
            // fix2336: a server_sync collection carrying a
            // definitive refusal field stated no dirty mark
            // landed — it is skipped like an unrecorded
            // child, with no callback.
            if (hasDefinitiveRefusalField(collection)) {
                continue;
            }
            const name = (0, iq_js_1.attrOf)(collection, 'name');
            if (isNonBlankId(name) && APP_STATE_COLLECTION_SET.has(name) && !seenDirty.has(name)) {
                seenDirty.add(name);
                this.invokeCallback(this.options.onAppStateDirty, generation, name);
            }
        }
    }
    /** HB-666/HB-713: a contact photo or group icon was set or deleted. */
    parsePicture(node, from, generation) {
        // HB-609 addendum 63: the first <set> used to
        // decide — an id-less first set shadowed the
        // picture id behind it, so the group picture
        // change never surfaced. The first set carrying
        // a clean id states the picture; any set at all
        // states the change itself.
        // HB-672 addendum 7: set/delete used to collapse into
        // booleans, so [set id=pic1, delete] still reported
        // 'changed' with pic1 — a picture the stanza itself
        // declared deleted. The last statement wins: a delete
        // cancels any picture id stated before it, and the
        // first clean id stated after it names the new picture.
        let lastAction;
        let pictureId;
        let childrenExamined = 0;
        for (const { tag: childTag, node: child } of (0, iq_js_1.iterateChildren)(node)) {
            childrenExamined += 1;
            if (childrenExamined > MAX_ENTRY_EXAMINE) {
                break;
            }
            // fix2226 (HB-672 addendum 11): a set/delete
            // child carrying a definitive refusal field
            // stated no picture change; it neither states
            // nor cancels a picture.
            if (hasDefinitiveRefusalField(child)) {
                continue;
            }
            if (childTag === 'set') {
                lastAction = 'set';
                // HB-672 addendum 8: the first set's id used to
                // stick — [set pic1, set pic2] reported pic1,
                // the picture pic2 already replaced. The last
                // set states the picture: its clean id wins,
                // and an id-less set states a change whose id
                // is unknown (no stale id rides along).
                const candidate = (0, iq_js_1.attrOf)(child, 'id');
                pictureId = isNonBlankId(candidate) ? candidate : undefined;
            }
            else if (childTag === 'delete') {
                lastAction = 'delete';
                pictureId = undefined;
            }
        }
        if (lastAction === undefined) {
            return;
        }
        this.emitEvent('contacts.update', { contacts: [{ id: from, imgUrl: lastAction === 'set' ? 'changed' : 'removed' }] }, generation);
        if (from.endsWith('@g.us')) {
            // HB-672 add. 5: a picture delete (or a set carrying no
            // id) has no group field to report — emitting a bare
            // { id } groups.update reports a change with nothing in
            // it and still bumps the metadata cache sequence. The
            // contacts.update above already carries the removal.
            if (pictureId !== undefined) {
                this.emitEvent('groups.update', { groups: [{ id: from, pictureId }] }, generation);
            }
        }
    }
    /** HB-672/HB-713: channel activity pushed by the server, mapped onto the registered newsletter events. */
    parseNewsletterNotification(node, from, generation) {
        // HB-982 addendum 111: one examined budget for the
        // stanza — the outer scan, the reaction/settings
        // scans, and the field reads spend it together.
        const budget = { remaining: MAX_ENTRY_EXAMINE };
        // HB-795 addendum 53: duplicate newsletter children in
        // one stanza emitted their statement twice — the
        // group branch dedupes per statement, this branch
        // did not. Each distinct stated fact emits once,
        // first copy wins.
        // HB-795 addendum 62: last statement per slot, like
        // the group branch — a toggle back emits.
        const lastNewsletterStatement = new Map();
        // HB-982 addendum 164: the child cap counts
        // statements that survive dedupe — 1025
        // identical views spent it on suppressed
        // statements and shadowed a tail reaction.
        let childrenHandled = 0;
        let capExhausted = false;
        const statementOnce = (slot, value) => {
            if (lastNewsletterStatement.get(slot) === value) {
                return false;
            }
            if (childrenHandled >= MAX_CHILDREN) {
                capExhausted = true;
                return false;
            }
            childrenHandled += 1;
            lastNewsletterStatement.set(slot, value);
            return true;
        };
        for (const { tag: childTag, node: child } of (0, iq_js_1.iterateChildren)(node)) {
            if (!spendExamined(budget) || capExhausted) {
                break;
            }
            // fix2226 (HB-672 addendum 11): a child
            // carrying a definitive refusal field stated
            // no channel fact — a view count beside the
            // refusal included — so it is skipped like
            // an unrecorded child.
            if (hasDefinitiveRefusalField(child)) {
                continue;
            }
            if (childTag === 'reaction') {
                // HB-609 addendum 63: the first inner
                // <reaction> used to decide — an empty first
                // child shadowed the stated code behind it
                // and the emit carried no reaction at all.
                // Candidates are tried in order until one
                // states a usable code (its code attribute,
                // else its text).
                let code;
                for (const { tag: reactionTag, node: reactionNode } of (0, iq_js_1.iterateChildren)(child)) {
                    if (!spendExamined(budget)) {
                        break;
                    }
                    if (reactionTag !== 'reaction') {
                        continue;
                    }
                    const attrCode = (0, iq_js_1.attrOf)(reactionNode, 'code');
                    const candidate = isNonBlankText(attrCode) ? attrCode : (0, iq_js_1.textOf)(reactionNode);
                    if (isNonBlankText(candidate)) {
                        code = candidate;
                        break;
                    }
                }
                const rawMessageId = (0, iq_js_1.attrOf)(child, 'message_id');
                const messageId = isNonBlankId(rawMessageId) ? rawMessageId : undefined;
                // HB-672 add. 4: a bare <reaction/> names no message and
                // no reaction — emitting { jid } alone reports a reaction
                // that did not happen (same guard as the description
                // branch in parseGroupNotification and the HB-672 add. 2
                // settings guard below).
                if (!messageId && !code) {
                    continue;
                }
                if (!statementOnce(`reaction:${messageId ?? ''}`, code ?? '')) {
                    continue;
                }
                this.emitEvent('newsletter.reaction', {
                    jid: from,
                    ...(messageId ? { messageId } : {}),
                    ...(code ? { reaction: code } : {})
                }, generation);
            }
            else if (childTag === 'view') {
                // HB-874: a garbage view count collapsed to a
                // fabricated 0 through sanitizeInt — parse strictly
                // and report the view without a count when the text
                // is not a real non-negative number.
                const countText = (0, iq_js_1.textOf)(child);
                const count = countText !== undefined ? strictNonNegativeInt(countText) : undefined;
                if (!statementOnce('view', String(count ?? ''))) {
                    continue;
                }
                this.emitEvent('newsletter.view', {
                    jid: from,
                    ...(count !== undefined ? { count } : {})
                }, generation);
            }
            else if (childTag === 'participant') {
                // HB-672 add. 1: carry WHO changed (the child's jid),
                // their new role, and the stanza's author — emitting
                // only { jid, action } lost the participant's identity
                // permanently once the stanza was acked.
                // HB-1018 add. 14: blank fields count as absent —
                // ' ' used to emit as the participant/author/role.
                // HB-657 addendum 4: the payload is bound to its
                // domains and recorded values — user/author are
                // user addresses, action/role are the recorded
                // sets; a field that does not fit is omitted
                // instead of emitted as a ghost fact.
                const rawAction = (0, iq_js_1.attrOf)(child, 'action');
                const action = isNonBlankId(rawAction) && NEWSLETTER_PARTICIPANT_ACTIONS.has(rawAction) ? rawAction : undefined;
                const rawUser = (0, iq_js_1.attrOf)(child, 'jid');
                // HB-849 addendum 9: canonical spelling, like
                // the group actor fields — a leading-zero or
                // device-suffixed user/author is omitted.
                const user = canonicalUserAddressOf(rawUser, ['user-pn', 'user-lid']);
                const rawRole = (0, iq_js_1.attrOf)(child, 'role');
                // HB-849 addendum 24: the role was judged
                // case-insensitively but emitted verbatim —
                // 'ADMIN' reached hosts matching the
                // canonical lowercase set as an unknown
                // role, and the change was lost. The emit
                // carries the canonical form the set names.
                const role = isNonBlankId(rawRole) && NEWSLETTER_ROLES.has(rawRole.toLowerCase()) ? rawRole.toLowerCase() : undefined;
                const rawAuthor = (0, iq_js_1.attrOf)(node, 'participant');
                const author = canonicalUserAddressOf(rawAuthor, ['user-pn', 'user-lid']);
                // HB-672 add. 4: a bare <participant/> names no action,
                // no user, no role, and no author — emitting { jid }
                // alone reports a participant change that did not
                // happen (same guard as the reaction branch above).
                // HB-672 addendum 9: the author alone is not a
                // subject — it rides nearly every newsletter
                // stanza as the actor, so a bare <participant/>
                // plus the stanza actor emitted a change naming
                // neither who changed nor what happened. The emit
                // requires a subject field (action, user, or
                // role); the author still rides as attribution.
                if (!action && !user && !role) {
                    continue;
                }
                // HB-795 addendum 108 (fix1503): the slot
                // and the emitted user fold the hosted
                // class — the same participant stated
                // hosted then plain emitted twice for one
                // change. The author attribution stays
                // verbatim (addendum 105), in the statement
                // value and the emit alike.
                const foldedUser = user === undefined ? undefined : (0, identity_js_1.userIdentityKeyOf)(user);
                if (!statementOnce(`participant:${foldedUser ?? ''}`, JSON.stringify([action ?? '', role ?? '', author ?? '']))) {
                    continue;
                }
                this.emitEvent('newsletter-participants.update', {
                    jid: from,
                    ...(action ? { action } : {}),
                    ...(foldedUser ? { user: foldedUser } : {}),
                    ...(role ? { new_role: role } : {}),
                    ...(author ? { author } : {})
                }, generation);
            }
            else if (childTag === 'update') {
                // HB-609 addendum 63: the first <settings>
                // (and the first <name>/<description>
                // inside it) used to decide — an empty
                // first container or a blank first field
                // shadowed the stated settings behind it.
                // Each field takes the first usable text
                // inside its own container.
                // HB-609 addendum 116: the first-usable fill
                // ran across containers, pairing the first
                // container's name with the second's
                // description — a statement the server never
                // made — and losing the second name. Two
                // <settings> in one update are two sequential
                // statements; each container emits its own
                // fields, and only an exact repeat of the
                // preceding statement dedupes.
                for (const { tag: settingsTag, node: settingsNode } of (0, iq_js_1.iterateChildren)(child)) {
                    if (!spendExamined(budget)) {
                        break;
                    }
                    if (settingsTag !== 'settings') {
                        continue;
                    }
                    const settings = {};
                    // HB-1018 add. 14: blank settings text states
                    // nothing — it used to be stored as the name /
                    // description fact ' '.
                    const name = firstUsableFieldText(settingsNode, 'name', budget);
                    if (name !== undefined) {
                        settings['name'] = name;
                    }
                    const description = firstUsableFieldText(settingsNode, 'description', budget);
                    if (description !== undefined) {
                        settings['description'] = description;
                    }
                    // HB-672 add. 2: a <settings/> that parsed
                    // no fields is not a settings change —
                    // emitting an empty settings object would
                    // report a change that never happened.
                    if (Object.keys(settings).length > 0 &&
                        statementOnce('settings', JSON.stringify([settings['name'] ?? '', settings['description'] ?? '']))) {
                        this.emitEvent('newsletter-settings.update', { jid: from, settings }, generation);
                    }
                }
            }
            // A <message> child carries proto-encoded channel content:
            // decoding it belongs to the message pipeline, which this
            // service does not own, so it is acked without an event
            // rather than surfaced undecoded.
        }
    }
    /** HB-713: a Mex push; only the message-capping operation has a registered event in this layer. */
    parseMexNotification(node, generation) {
        // HB-609 addendum 58: the first <update> child used
        // to decide — an unrelated or unparseable first
        // update shadowed the capping update behind it.
        // The first update that passes the operation
        // binding and the payload parse wins.
        // HB-982 addendum 98: the scan counts every child
        // examined, like the sibling stanza branches.
        let updatesExamined = 0;
        // HB-982 addendum 111: every matching update paid
        // a full JSON.parse of up to 65536 chars, and the
        // examined budget bounded children, not parses —
        // 8192 padded candidates cost 8192 parses. The
        // parse attempts themselves are capped; a valid
        // capping update behind a bounded run of
        // unparseable candidates still wins.
        // fix1349 (HB-856 addendum 3): reachout and capping
        // are two distinct facts sharing one envelope, not
        // candidates for one fact — first-wins and the parse
        // budget apply per operation. A stanza carrying both
        // updates emits both, and one operation's junk run
        // cannot spend the other operation's parse budget.
        let reachoutParseAttempts = 0;
        let cappingParseAttempts = 0;
        let reachoutEmitted = false;
        let cappingEmitted = false;
        // fix1952 (HB-856 addendum 5): sequential distinct
        // statements in one stanza each emit; only an exact
        // repeat of the immediately preceding statement of the
        // same operation dedupes (the addendum 62 shape).
        let lastReachoutStatement;
        let lastCappingStatement;
        // HB-856 addendum 4 (fix1825): a reachout payload
        // stating no is_active fact must not end the scan
        // while a stated update may still follow — its
        // inactive emit stands only as the fallback.
        let sawFactLessReachout = false;
        // HB-856 addendum 2: a quota-less candidate
        // states no cap fact, so it must not end the
        // scan while a quota-bearing candidate may
        // still follow — its recorded empty emit
        // stands only when the scan finds no stated
        // quota at all.
        let sawQuotaLessCandidate = false;
        for (const { tag, node: update } of (0, iq_js_1.iterateChildren)(node)) {
            updatesExamined += 1;
            if (updatesExamined > MAX_ENTRY_EXAMINE) {
                break;
            }
            if (tag !== 'update') {
                continue;
            }
            // fix2337 (HB-856 addendum 7): an update node
            // carrying a definitive refusal field stated its
            // capping/reachout push did not land — it states
            // nothing, not even the quota-less/fact-less
            // fallback emit, and the scan continues past it.
            if (hasDefinitiveRefusalField(update)) {
                continue;
            }
            // HB-1088 allocation: the reachout-timelock push
            // shares the Mex notification envelope; its
            // payload parses through the reachout parser
            // and emits the same event the fetch emits.
            if ((0, iq_js_1.attrOf)(update, 'op_name') === reachout_js_1.REACHOUT_TIMELOCK_NOTIFY_OPERATION) {
                reachoutParseAttempts += 1;
                if (reachoutParseAttempts > MAX_MEX_PARSE_ATTEMPTS) {
                    continue;
                }
                const verdict = this.parseMexReachoutUpdate(update);
                if (verdict?.kind === 'stated') {
                    const statement = JSON.stringify(verdict.state);
                    if (statement !== lastReachoutStatement) {
                        lastReachoutStatement = statement;
                        this.emitEvent('reachout-timelock.update', verdict.state, generation);
                    }
                    reachoutEmitted = true;
                }
                if (verdict?.kind === 'fact-less') {
                    sawFactLessReachout = true;
                }
                continue;
            }
            if ((0, iq_js_1.attrOf)(update, 'op_name') !== 'MessageCappingInfoNotification') {
                continue;
            }
            cappingParseAttempts += 1;
            if (cappingParseAttempts > MAX_MEX_PARSE_ATTEMPTS) {
                continue;
            }
            const verdict = this.parseMexCappingUpdate(update);
            if (verdict?.kind === 'quota') {
                const statement = String(verdict.cap);
                if (statement !== lastCappingStatement) {
                    lastCappingStatement = statement;
                    this.emitEvent('message-capping.update', { cap: verdict.cap }, generation);
                }
                cappingEmitted = true;
            }
            if (verdict?.kind === 'quota-less') {
                sawQuotaLessCandidate = true;
            }
        }
        if (sawQuotaLessCandidate && !cappingEmitted) {
            this.emitEvent('message-capping.update', {}, generation);
        }
        if (sawFactLessReachout && !reachoutEmitted) {
            this.emitEvent('reachout-timelock.update', { isActive: false, enforcementType: 'DEFAULT' }, generation);
        }
    }
    /**
     * One capping update attempt: 'quota' when it emitted
     * a stated cap, 'quota-less' when it parsed as a
     * capping update stating no quota (the caller emits
     * the recorded empty update only if no quota wins),
     * undefined when the candidate is unusable.
     */
    /**
     * One reachout-timelock push attempt: 'stated' when it
     * emitted a payload carrying an is_active fact,
     * 'fact-less' when the payload parsed but stated no
     * is_active boolean (the caller emits the inactive
     * fallback only if no stated update wins, HB-856
     * addendum 4), undefined when unusable. The payload
     * sits under data[REACHOUT_TIMELOCK_NOTIFY_PATH] in the
     * same envelope the capping push uses.
     */
    parseMexReachoutUpdate(update) {
        const raw = (0, iq_js_1.textOf)(update);
        if (!raw || raw.length > MAX_MEX_NOTIFICATION_CHARS) {
            return undefined;
        }
        let parsed;
        try {
            parsed = JSON.parse(raw);
        }
        catch {
            return undefined;
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            return undefined;
        }
        const data = parsed['data'];
        if (typeof data !== 'object' || data === null || Array.isArray(data)) {
            return undefined;
        }
        // fix2179 (HB-856 addendum 6): an envelope
        // carrying a definitive refusal field stated
        // the push failed — the restriction state in
        // its data states nothing, and the candidate
        // is unusable like an unreadable payload, so
        // the scan continues past it.
        if (hasDefinitiveRefusalField(parsed)) {
            return undefined;
        }
        const payload = data[reachout_js_1.REACHOUT_TIMELOCK_NOTIFY_PATH];
        if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
            return undefined;
        }
        if (typeof payload['is_active'] !== 'boolean') {
            return { kind: 'fact-less' };
        }
        let state;
        try {
            state = (0, reachout_js_1.parseReachoutTimelockPayload)(payload);
        }
        catch {
            return undefined;
        }
        return { kind: 'stated', state };
    }
    parseMexCappingUpdate(update) {
        const raw = (0, iq_js_1.textOf)(update);
        if (!raw) {
            return undefined;
        }
        // HB-982 addendum 24: cap the payload before JSON.parse —
        // the only field this layer reads is a quota number, so a
        // multi-megabyte pad used to be parsed in full for nothing.
        if (raw.length > MAX_MEX_NOTIFICATION_CHARS) {
            return undefined;
        }
        let parsed;
        try {
            parsed = JSON.parse(raw);
        }
        catch {
            return undefined;
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            return undefined;
        }
        const data = parsed['data'];
        if (typeof data !== 'object' || data === null || Array.isArray(data)) {
            return undefined;
        }
        // fix2179 (HB-856 addendum 6): the same envelope
        // judgement as the reachout push — a definitive
        // refusal field states the quota in its data
        // was never granted, and the candidate is
        // unusable like an unreadable payload.
        if (hasDefinitiveRefusalField(parsed)) {
            return undefined;
        }
        const payload = data['xwa2_notify_new_chat_messages_capping_info_update'];
        if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
            return undefined;
        }
        const quota = payload['total_quota'];
        // HB-856: a quota present as a number or string that does
        // not parse to a finite non-negative value must not
        // collapse into a fabricated cap of 0 — the update is
        // skipped entirely. An absent quota keeps the recorded
        // empty-update emit.
        // HB-856 addendum 1: a quota present with any other type
        // (boolean, object, array, null) fell through to the
        // empty emit and returned true, shadowing a valid
        // capping update behind it in the same stanza. A
        // present-but-wrong-typed quota is an unusable update,
        // like an unparseable number/string one.
        if (quota !== undefined && typeof quota !== 'number' && typeof quota !== 'string') {
            return undefined;
        }
        if (typeof quota === 'number' || typeof quota === 'string') {
            const cap = strictNonNegativeInt(quota);
            if (cap === undefined) {
                return undefined;
            }
            return { kind: 'quota', cap };
        }
        // HB-856 addendum 2: an absent quota states
        // no cap fact — the candidate is usable
        // but must not shadow a quota-bearing
        // update behind it, so the empty emit is
        // the caller's fallback, not this verdict.
        return { kind: 'quota-less' };
    }
    /** HB-713: a peer's device list changed; the host owns the device cache, so the delta goes to its callback. */
    parseDevicesNotification(node, from, generation) {
        // HB-657 addendum 3: a device entry belongs to the
        // notification's sender — its user part must be the
        // sender's. A foreign device (another peer's, a group's,
        // a newsletter's) used to ride into the sender's device
        // list and poison the host's per-user device cache.
        // HB-657 addendum 8: the userpart check alone let a
        // same-userpart device on a foreign domain (a
        // newsletter's, a group's) ride in — the device's
        // server must be the sender's server too.
        // HB-657 addendum 11: verbatim server equality was
        // one step too strict — a hosted account mixes a
        // plain primary device with hosted companions, and
        // each spelling's sender discarded the other
        // spelling's devices. The binding is class
        // equality (classifyAddress) plus the userpart: a
        // foreign domain still refuses, a same-class twin
        // binds.
        const senderUser = canonicalUserPart(from);
        const senderClass = (0, identity_js_1.classifyAddress)(from);
        // HB-849 addendum 9: the callback user rode
        // verbatim — a device-suffixed sender keyed the
        // host's device cache under a ghost identity.
        // The canonical spelling names the user; a
        // non-canonical sender names nobody to update.
        // HB-657 addendum 12 (fix1504): the callback user
        // also folds the hosted class, like the device
        // dedupe key below — the same sender stated
        // hosted then plain keyed the host's device
        // cache under two user spellings, so an
        // invalidation under one left the other's entry
        // standing. The stated device forms still ride
        // the callback verbatim (addendum 11).
        const canonicalCallbackUser = canonicalUserAddressOf(from, ['user-pn', 'user-lid']);
        const callbackUser = canonicalCallbackUser === undefined ? undefined : (0, identity_js_1.userIdentityKeyOf)(canonicalCallbackUser);
        // HB-875: the first child's tag used to be trusted as the
        // change action whatever it was, so an <error> child that
        // happened to carry <device> elements fired the callback
        // with action 'error' and the real device list. Only a
        // recorded device-change element may name the action.
        // HB-609 addendum 61: reading only the first child let
        // an unrecorded first child shadow the recorded change
        // behind it and the callback never fired. Recorded
        // candidates are read in order (the addendum 58
        // shape); each candidate's
        // tag is pinned at its single read (HB-1004 addendum
        // 97), so the action check and the callback payload
        // name the same tag.
        // HB-982 addendum 111: one examined budget for the
        // stanza — the candidate scan and every device
        // scan spend it together (the device budget used
        // to restart per candidate).
        const budget = { remaining: MAX_ENTRY_EXAMINE };
        // HB-609 addendum 110: the walk returned after the
        // first change that yielded devices, so a second
        // device change in the same stanza (an add beside
        // a remove, a second add naming other devices) was
        // lost once the stanza was acked. Every recorded
        // change now reaches the callback in stanza order;
        // only an exact repeat of the immediately preceding
        // statement dedupes (the addendum 62 shape).
        let lastDevicesStatement;
        for (const { tag: changeTag, node: change } of (0, iq_js_1.iterateChildren)(node)) {
            if (!spendExamined(budget)) {
                break;
            }
            if (!DEVICE_CHANGE_TAGS.includes(changeTag)) {
                continue;
            }
            // fix2184 (HB-657 addendum 13): a change child
            // carrying a definitive refusal field stated
            // the device change did not land — no callback
            // invalidates the host cache on it, and a
            // later change may still state one.
            if (hasDefinitiveRefusalField(change)) {
                continue;
            }
            const devices = [];
            // HB-982 addendum 49: the device cap counts entries that
            // pass validation (and dedupes them) — capping the raw
            // scan first let blank entries shadow a valid device
            // behind them. A separate examined budget bounds the scan.
            const seenDevices = new Set();
            for (const { tag: deviceTag, node: device } of (0, iq_js_1.iterateChildren)(change)) {
                if (!spendExamined(budget) || devices.length >= MAX_PARTICIPANTS) {
                    break;
                }
                if (deviceTag !== 'device') {
                    continue;
                }
                // fix2339 (HB-657 addendum 16): a device entry
                // carrying a definitive refusal field stated
                // its device change did not land — it is
                // skipped like a foreign device, so no
                // callback invalidates the host cache on it.
                if (hasDefinitiveRefusalField(device)) {
                    continue;
                }
                const jid = (0, iq_js_1.attrOf)(device, 'jid');
                // HB-795 addendum 29: device 05 and device 5 are
                // one device — dedupe keys on the canonical
                // device spelling (numeric device, canonical
                // user), and the callback carries it.
                // HB-795 addendum 46: the primary device keyed
                // differently bare vs explicit :0, so one
                // primary listed twice in two spellings — the
                // canonical key strips :0. A device index
                // above the uint16 wire range names no device
                // this protocol can represent and is refused.
                const parsedDevice = isNonBlankId(jid) ? (0, jid_js_1.parseJid)(jid) : undefined;
                const deviceIndex = parsedDevice?.device ?? 0;
                const deviceKey = parsedDevice === undefined || deviceIndex > 0xffff
                    ? undefined
                    : `${canonicalUserPart(jid)}${deviceIndex > 0 ? `:${deviceIndex}` : ''}@${parsedDevice.server}`;
                // HB-657 addendum 11: the stated device form
                // is what the callback carries; only the
                // dedupe key folds the hosted class, so one
                // device stated in both spellings lists once.
                const deviceDedupeKey = parsedDevice === undefined || deviceIndex > 0xffff
                    ? undefined
                    : `${canonicalUserPart(jid)}${deviceIndex > 0 ? `:${deviceIndex}` : ''}@${(0, identity_js_1.foldedUserServer)(parsedDevice.server)}`;
                if (isNonBlankId(jid) &&
                    senderUser !== undefined &&
                    parsedDevice !== undefined &&
                    (0, identity_js_1.classifyAddress)(jid) === senderClass &&
                    canonicalUserPart(jid) === senderUser &&
                    deviceKey !== undefined &&
                    deviceDedupeKey !== undefined &&
                    !seenDevices.has(deviceDedupeKey)) {
                    seenDevices.add(deviceDedupeKey);
                    devices.push(deviceKey);
                }
            }
            if (devices.length > 0 && callbackUser !== undefined) {
                const statement = JSON.stringify([changeTag, devices]);
                if (statement !== lastDevicesStatement) {
                    lastDevicesStatement = statement;
                    this.invokeCallback(this.options.onDevicesUpdate, generation, { user: callbackUser, action: changeTag, devices });
                }
            }
        }
    }
    /** HB-713: the server reports the remaining pre-key count; a low count is the host's top-up trigger. */
    parseEncryptNotification(node, from, generation) {
        const count = (0, exports.lowPreKeyCountFromNotification)(node, from);
        if (count !== undefined) {
            this.invokeCallback(this.options.onPreKeyCountLow, generation, count);
        }
    }
}
exports.NotificationsService = NotificationsService;
//# sourceMappingURL=notifications.js.map