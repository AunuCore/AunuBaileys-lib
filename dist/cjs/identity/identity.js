"use strict";
// L4 identity: LID <-> phone-number mapping and per-content addressing
// rules. LID-first by design (see spec/send-receive-pipeline.md).
//
// The addressing rule encoded here comes from a live finding (26 Nov
// 2026): certain exotic content kinds are echoed by the server but never
// rendered when addressed to a LID — those kinds must be sent to the
// phone-number form. The rule is data in this module, not folklore.
Object.defineProperty(exports, "__esModule", { value: true });
exports.IdentityMap = exports.resolveOutboundAddress = exports.PN_ONLY_CONTENT_KINDS = exports.userIdentityKeyOf = exports.foldedUserServer = exports.classifyAddress = void 0;
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
const safe_render_js_1 = require("../kernel/safe-render.js");
const bounded_map_js_1 = require("../store/bounded-map.js");
/** Classify an address by its server part. */
const classifyAddress = (jid) => {
    const parsed = (0, jid_js_1.parseJid)(jid);
    if (!parsed) {
        return 'other';
    }
    switch (parsed.server) {
        case 's.whatsapp.net':
        case 'hosted':
            return 'user-pn';
        case 'lid':
        case 'hosted.lid':
            return 'user-lid';
        case 'g.us':
            return 'group';
        case 'broadcast':
            return 'broadcast';
        case 'newsletter':
            return 'newsletter';
        default:
            return 'other';
    }
};
exports.classifyAddress = classifyAddress;
/**
 * HB-795 addendum 77: the hosted spellings are one class with
 * their plain twins — 'hosted' is the phone-number class and
 * 'hosted.lid' the LID class (see classifyAddress) — but the
 * verbatim server split every dedupe, binding and emit key
 * built from the stated spelling, so one peer rostered,
 * emitted or departed twice under its two spellings. The
 * folded server is the class's plain spelling; identity
 * keys and canonical emit spellings ride it, while a stated
 * form that a surface publishes verbatim (a roster id, a
 * device form) keeps its spelling and only its key folds.
 */
const foldedUserServer = (server) => server === 'hosted' ? 's.whatsapp.net' : server === 'hosted.lid' ? 'lid' : server;
exports.foldedUserServer = foldedUserServer;
/**
 * HB-795 addendum 77: the class+userpart identity key of a
 * user address — device-stripped, leading zeros dropped,
 * server folded to its class's plain spelling. Two
 * spellings of one peer share this key; a non-user address
 * keeps its spelling, so it never collides with a user key
 * by accident. Surfaces that publish the first stated form
 * key their dedupe on this and emit the stated form;
 * surfaces that publish a canonical spelling emit this key
 * itself, so the same peer keys one slot across stanzas.
 */
const userIdentityKeyOf = (jid) => {
    const parsed = (0, jid_js_1.parseJid)(jid);
    if (parsed === undefined) {
        return jid;
    }
    const kind = (0, exports.classifyAddress)(jid);
    if (kind !== 'user-pn' && kind !== 'user-lid') {
        return jid;
    }
    const user = /^\d+$/.test(parsed.user) ? parsed.user.replace(/^0+(?=\d)/, '') : parsed.user;
    return `${user}@${(0, exports.foldedUserServer)(parsed.server)}`;
};
exports.userIdentityKeyOf = userIdentityKeyOf;
/**
 * Content kinds that must be addressed to the phone-number form because
 * they do not render when addressed to a LID. Extend only with a spec
 * entry in spec/content-catalog.md. The catalogued PN-required kinds
 * are the interactive family: `interactive`, `buttons` and `list` carry
 * the "PN form required" addressing rule, and `a2ui` inherits it as the
 * same render-risk family. Kinds the catalog marks as following the
 * chat mode (for example `album`) do not belong here, and a kind with
 * no catalog entry at all has no basis for an entry here either
 * (invariant D).
 */
const PN_ONLY_CONTENT_KINDS_INTERNAL = new Set(['interactive', 'a2ui', 'buttons', 'list']);
/**
 * Defensive copy of the PN-only kinds (HB-988 add. 1): a Set cannot
 * be frozen, so the export is a copy and `resolveOutboundAddress`
 * reads the private set — deleting from the export cannot switch
 * the PN-only rule off for the process.
 */
exports.PN_ONLY_CONTENT_KINDS = new Set(PN_ONLY_CONTENT_KINDS_INTERNAL);
// fix2274 (HB-1018 addendum 129): the definitive-refusal
// judgement the signal boundaries apply, mirrored for the
// outbound input record — acknowledged === false, or a
// non-empty error/errors field beside lawful fields, is an
// input the caller declared failed. The empty domain
// matches the signal predicate exactly (0, '' and [] are
// not refusals), and a throwing field getter proves
// nothing and is guarded.
const hasDefinitiveRefusalFields = (value) => {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    try {
        const record = value;
        const error = record.error;
        const errors = record.errors;
        return (record.acknowledged === false ||
            (error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(Array.isArray(error) && error.length === 0)) ||
            (errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '' && !(Array.isArray(errors) && errors.length === 0)));
    }
    catch {
        return false;
    }
};
/**
 * Decide the wire address for an outbound content kind. When a PN-only
 * kind targets a LID and the PN form is known, the PN form wins. When it
 * is not known the decision is held (Bagian 9): the caller must resolve
 * the peer's identity instead of sending to the LID form and hoping the
 * content renders, unless it explicitly opted into the LID exception.
 * Malformed input is rejected with a structured error, never a raw
 * TypeError from dereferencing caller data.
 */
const resolveOutboundAddress = (input) => {
    // HB-1004 addendum 24: snapshot every field exactly once. The
    // guard, the classification, the PN-only rule and the returned
    // address must all describe the same values — re-reading a
    // changing getter retargeted the send to a different peer or
    // let a PN-only kind slip through to the LID form unheld.
    // HB-1004 addendum 160: the snapshot reads are guarded — a
    // throwing getter escaped as a raw host Error past the
    // structured verdict this function's contract promises.
    let address;
    let contentKind;
    let alternateAddress;
    let allowLidWhenPnUnknown;
    try {
        address = input && typeof input === 'object' ? input.address : undefined;
        contentKind = input && typeof input === 'object' ? input.contentKind : undefined;
        alternateAddress = input && typeof input === 'object' ? input.alternateAddress : undefined;
        allowLidWhenPnUnknown = input && typeof input === 'object' ? input.allowLidWhenPnUnknown : undefined;
    }
    catch {
        throw new errors_js_1.KernelError('identity/invalid-outbound-input', 'outbound address input could not be read (an accessor threw)');
    }
    // fix2274 (HB-1018 addendum 129): a lawful input carrying
    // a definitive field is an input declared failed, not an
    // addressing decision to act on.
    if (hasDefinitiveRefusalFields(input)) {
        throw new errors_js_1.KernelError('identity/invalid-outbound-input', 'outbound address input carries a definitive refusal');
    }
    // HB-1018 addendum 8: whitespace is not an address, a kind, or an
    // alternate — a whitespace-only address resolved to itself, an
    // empty contentKind passed, and a padded ' interactive' bypassed
    // the PN-only set check below. Any whitespace anywhere in these
    // fields is refused, so the set check only ever sees exact kinds.
    // HB-1018 addendum 43: C1/bidi/zero-width characters are
    // not \s either — 'interactive\u200b' slipped the PN-only
    // set check and a ghost alternate was rewritten to verbatim.
    if (typeof address !== 'string' ||
        address.trim().length === 0 ||
        /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(address) ||
        typeof contentKind !== 'string' ||
        contentKind.trim().length === 0 ||
        /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(contentKind) ||
        (alternateAddress !== undefined &&
            (typeof alternateAddress !== 'string' || alternateAddress.trim().length === 0 || /[\s\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(alternateAddress)))) {
        throw new errors_js_1.KernelError('identity/invalid-outbound-input', 'outbound address input must be an object with a non-empty string address and a non-empty string contentKind, neither carrying whitespace');
    }
    const kind = (0, exports.classifyAddress)(address);
    if (kind === 'user-lid' && PN_ONLY_CONTENT_KINDS_INTERNAL.has(contentKind)) {
        if (alternateAddress && (0, exports.classifyAddress)(alternateAddress) === 'user-pn') {
            return { address: alternateAddress, rewritten: true, rule: 'pn-only-content' };
        }
        return {
            address,
            rewritten: false,
            rule: 'pn-only-content-unresolved',
            held: allowLidWhenPnUnknown !== true
        };
    }
    return { address, rewritten: false };
};
exports.resolveOutboundAddress = resolveOutboundAddress;
/**
 * Bidirectional LID<->PN map with a hard entry bound and LRU eviction
 * (Bagian A). Keys are stored device-stripped so device variants of the
 * same peer share one mapping.
 */
/**
 * User-part shape accepted for a link (HB-651 / SCAN-I3): both the
 * phone-number form and the LID form carry a decimal user part —
 * digits only, within a generous length bound. A peer-supplied
 * `participant_alt` value with any other shape (letters, separators,
 * an embedded device string that does not parse) is not a user id
 * this map may key on.
 */
// HB-1027 addendum 2: the canonical spelling carries no
// leading zero — '00123' keyed a ghost mapping the canonical
// '123' lookup could never find, and the ghost form rode
// participant_alt claims into lid-mapping emissions.
// HB-1027 addendum 8: user part "0" names no account either —
// a participant_alt claim of '0@s.whatsapp.net' was accepted
// as a mapping and rewrote PN-only content to that dead
// address instead of holding it. The chats surface already
// refuses '0' as a user; the link domain now matches.
const USER_PART_PATTERN = /^[1-9][0-9]{0,31}$/;
class IdentityMap {
    /**
     * HB-1039: ONE bounded primary map (PN -> pair) is the source of
     * truth; the LID -> PN index is a plain derived Map validated
     * against the primary on every read. The previous shape kept two
     * independently-evicting BoundedMaps plus a verified-pairs set
     * nothing consulted: a refused claim refreshed only the PN side,
     * so eviction dropped the LID side of a verified pair while the
     * PN side survived, and an unverified claim naming the orphaned
     * LID then displaced the verified mapping. With a single primary
     * there is no one-sided eviction to exploit — a pair is present
     * whole or absent whole, and the index can never assert a pair
     * the primary no longer holds.
     */
    pairs;
    byLid = new Map();
    maxEntries;
    constructor(maxEntries = 100_000) {
        // Sanitised here so a bad bound surfaces as a structured config
        // error instead of the store layer's raw throw. The default is the
        // identity-cache budget in spec/resource-budget.md Bagian 4.
        // HB-1004 addendum 160: render the refused bound through
        // safeStringify — String(maxEntries) let a throwing
        // toString/Symbol.toPrimitive escape raw instead of the
        // structured config verdict.
        if (!Number.isInteger(maxEntries) || maxEntries < 1) {
            throw new errors_js_1.ConfigError('invalid-max-entries', 
            // HB-982 addendum 177: cap the refused
            // bound's echo at 512 well-formed units.
            `IdentityMap maxEntries must be a positive integer, got ${(0, safe_render_js_1.sliceWellFormed)((0, errors_js_1.safeStringify)(maxEntries), 512)}`);
        }
        this.maxEntries = maxEntries;
        this.pairs = new bounded_map_js_1.BoundedMap({
            maxEntries,
            onEvict: (pn, pair) => {
                if (this.byLid.get(pair.lid) === pn) {
                    this.byLid.delete(pair.lid);
                }
            }
        });
    }
    stripDevice(jid) {
        const parsed = (0, jid_js_1.parseJid)(jid);
        if (!parsed) {
            return jid;
        }
        return `${parsed.user}@${parsed.server}`;
    }
    /**
     * HB-1039 addendum 2: the map key canonicalises the
     * server — 'hosted' and 's.whatsapp.net' are one PN
     * class, 'hosted.lid' and 'lid' one LID class, but
     * the verbatim key split them: a hosted pair was
     * invisible to the plain-form lookups in-tree
     * consumers guess, and a hosted claim beside a plain
     * pair minted a second, divergent mapping for the
     * same digits. Keys ride the plain server; the form
     * a link stated is kept beside the pair and answers
     * lookups, so a hosted peer still answers in its
     * hosted form.
     * HB-795 addendum 118: the key also drops leading
     * zeros from a digit user part, mirroring
     * userIdentityKeyOf — links are stored under the
     * zero-free key (the link domain refuses leading
     * zeros), so a lookup spelled '00123@…' built a
     * different key and missed the stored pair, and
     * the send-lock form sets of the two spellings
     * stopped intersecting. Stored keys do not change:
     * they were always zero-free.
     */
    canonicalKey(jid) {
        const parsed = (0, jid_js_1.parseJid)(jid);
        if (!parsed) {
            return jid;
        }
        const user = /^\d+$/.test(parsed.user) ? parsed.user.replace(/^0+(?=\d)/, '') : parsed.user;
        return `${user}@${(0, exports.foldedUserServer)(parsed.server)}`;
    }
    /**
     * The PN currently mapped to `lid`, or undefined. The index entry
     * is trusted only while the primary still holds the same pair —
     * a stale index entry (its pair evicted without a delivered
     * notice) is dropped instead of asserting a dead mapping.
     */
    pnMappedTo(lid) {
        const pn = this.byLid.get(lid);
        if (pn === undefined) {
            return undefined;
        }
        if (this.pairs.get(pn)?.lid !== lid) {
            this.byLid.delete(lid);
            return undefined;
        }
        return pn;
    }
    /** Drop index entries whose pair the primary no longer holds, keeping the index bounded by the primary (invariant A). */
    pruneIndex() {
        if (this.byLid.size <= this.maxEntries) {
            return;
        }
        for (const [lid, pn] of this.byLid) {
            if (this.pairs.get(pn)?.lid !== lid) {
                this.byLid.delete(lid);
            }
        }
    }
    /**
     * Establish a VERIFIED LID<->PN mapping: the host, a migration, or
     * another trusted source asserts this pair. A verified link
     * replaces whatever either side mapped to before (including an
     * unverified claim) and marks the new pair verified.
     */
    link(pnJid, lidJid) {
        this.linkChecked(pnJid, lidJid, true);
    }
    /**
     * Record an UNVERIFIED pair claimed by a peer stanza attribute
     * (`participant_alt`). Such a claim is only a hint: it is applied
     * when neither side is mapped yet, and it NEVER displaces an
     * existing mapping — verified or not (HB-649 / SCAN-I1: a crafted
     * stanza must not be able to swap the identity of a peer whose
     * mapping is already established). Returns true when the claim is
     * the mapping now in effect (already present, or newly recorded).
     */
    linkAltClaim(pnJid, lidJid) {
        return this.linkChecked(pnJid, lidJid, false);
    }
    linkChecked(pnJid, lidJid, verified) {
        if ((0, exports.classifyAddress)(pnJid) !== 'user-pn' || (0, exports.classifyAddress)(lidJid) !== 'user-lid') {
            throw new errors_js_1.KernelError('identity/invalid-link', 'link requires a phone-number-form address first and a LID-form address second');
        }
        // Shape validation of the user parts (HB-651 / SCAN-I3): the
        // server classification alone accepts any user string, so a
        // malformed peer-supplied value could otherwise be stored as
        // a mapping key and shadow the peer's real addresses.
        const pnUser = (0, jid_js_1.parseJid)(pnJid)?.user ?? '';
        const lidUser = (0, jid_js_1.parseJid)(lidJid)?.user ?? '';
        if (!USER_PART_PATTERN.test(pnUser) || !USER_PART_PATTERN.test(lidUser)) {
            throw new errors_js_1.KernelError('identity/invalid-link', 'link requires decimal user parts on both addresses');
        }
        const pn = this.canonicalKey(pnJid);
        const lid = this.canonicalKey(lidJid);
        const pnForm = this.stripDevice(pnJid);
        const lidForm = this.stripDevice(lidJid);
        const existingPair = this.pairs.get(pn);
        const existingPn = this.pnMappedTo(lid);
        if (!verified) {
            // An unverified claim that conflicts with ANY established
            // mapping for either side is refused wholesale; a claim
            // that merely repeats the current pair is a no-op.
            // HB-1039: both sides are judged against the single
            // primary, so a pair that survived eviction on either
            // side still blocks the claim — there is no orphaned
            // half-mapping for the claim to slip through.
            if (existingPair !== undefined && existingPair.lid !== lid) {
                return false;
            }
            if (existingPn !== undefined && existingPn !== pn) {
                return false;
            }
            if (existingPair?.lid === lid) {
                // The claim repeats the pair in effect: a no-op that
                // must not downgrade a verified pair to unverified.
                this.byLid.set(lid, pn);
                return true;
            }
        }
        // Re-linking either side must not leave a stale index entry
        // pointing at the peer this side no longer maps to.
        if (existingPair !== undefined && existingPair.lid !== lid && this.byLid.get(existingPair.lid) === pn) {
            this.byLid.delete(existingPair.lid);
        }
        if (existingPn !== undefined && existingPn !== pn) {
            this.pairs.delete(existingPn);
        }
        this.pairs.set(pn, { lid, verified, pnForm, lidForm });
        this.byLid.set(lid, pn);
        this.pruneIndex();
        return true;
    }
    lidFor(pnJid) {
        // HB-556 addendum 7: an address already in LID form
        // answers with its own folded form. Bookkeeping
        // sets built from pnFor/lidFor alternates (the send
        // lock forms) used to split on spelling alone: with
        // no LID link learned, '123@hosted.lid' produced no
        // alternate at all and took a disjoint lock from
        // '123@lid', so two concurrent sends to one peer
        // both departed. The hosted/plain fold is spelling
        // normalisation within one class — it needs no
        // link — so the same-class form is always known.
        if ((0, exports.classifyAddress)(pnJid) === 'user-lid') {
            return this.sameClassForm(pnJid);
        }
        const pn = this.canonicalKey(pnJid);
        const pair = this.pairs.get(pn);
        if (pair === undefined) {
            return undefined;
        }
        // The primary is the source of truth, but a pair whose index
        // entry was re-pointed at another PN is not usable either —
        // the two directions must agree before either answers.
        if (this.byLid.get(pair.lid) !== pn) {
            this.pairs.delete(pn);
            return undefined;
        }
        return pair.lidForm;
    }
    pnFor(lidJid) {
        // HB-556 addendum 7: the phone-number mirror of
        // lidFor's same-class answer — '123@hosted' answers
        // '123@s.whatsapp.net' with no link learned, so
        // lock/bookkeeping sets built from these alternates
        // intersect across the hosted and plain spellings
        // of one peer.
        if ((0, exports.classifyAddress)(lidJid) === 'user-pn') {
            return this.sameClassForm(lidJid);
        }
        const lid = this.canonicalKey(lidJid);
        const pn = this.pnMappedTo(lid);
        if (pn === undefined) {
            return undefined;
        }
        return this.pairs.get(pn)?.pnForm;
    }
    /**
     * HB-556 addendum 7: the folded plain form of a
     * same-class address — device-stripped, server folded
     * to its class's plain spelling (canonicalKey). Only a
     * decimal user part in the link domain answers; a
     * malformed same-class spelling stays unknown, exactly
     * as an unmapped cross-class address does.
     * HB-795 addendum 118: the domain test judges the
     * zero-stripped user part — a leading-zero spelling
     * of a link-domain user answers its folded form
     * instead of staying unknown beside its plain twin.
     */
    sameClassForm(jid) {
        const parsed = (0, jid_js_1.parseJid)(jid);
        if (!parsed) {
            return undefined;
        }
        const user = /^\d+$/.test(parsed.user) ? parsed.user.replace(/^0+(?=\d)/, '') : parsed.user;
        if (!USER_PART_PATTERN.test(user)) {
            return undefined;
        }
        return this.canonicalKey(jid);
    }
    get size() {
        return this.pairs.size;
    }
    clear() {
        this.pairs.clear();
        this.byLid.clear();
    }
}
exports.IdentityMap = IdentityMap;
//# sourceMappingURL=identity.js.map