"use strict";
// L4 identity: LID <-> phone-number mapping and per-content addressing
// rules. LID-first by design (see spec/send-receive-pipeline.md).
//
// The addressing rule encoded here comes from a live finding (26 Nov
// 2026): certain exotic content kinds are echoed by the server but never
// rendered when addressed to a LID — those kinds must be sent to the
// phone-number form. The rule is data in this module, not folklore.
Object.defineProperty(exports, "__esModule", { value: true });
exports.IdentityMap = exports.resolveOutboundAddress = exports.PN_ONLY_CONTENT_KINDS = exports.classifyAddress = void 0;
const jid_js_1 = require("../kernel/codec/jid.js");
const errors_js_1 = require("../kernel/errors.js");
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
    const address = input && typeof input === 'object' ? input.address : undefined;
    const contentKind = input && typeof input === 'object' ? input.contentKind : undefined;
    const alternateAddress = input && typeof input === 'object' ? input.alternateAddress : undefined;
    const allowLidWhenPnUnknown = input && typeof input === 'object' ? input.allowLidWhenPnUnknown : undefined;
    // HB-1018 addendum 8: whitespace is not an address, a kind, or an
    // alternate — a whitespace-only address resolved to itself, an
    // empty contentKind passed, and a padded ' interactive' bypassed
    // the PN-only set check below. Any whitespace anywhere in these
    // fields is refused, so the set check only ever sees exact kinds.
    if (typeof address !== 'string' ||
        address.trim().length === 0 ||
        /\s/.test(address) ||
        typeof contentKind !== 'string' ||
        contentKind.trim().length === 0 ||
        /\s/.test(contentKind) ||
        (alternateAddress !== undefined &&
            (typeof alternateAddress !== 'string' || alternateAddress.trim().length === 0 || /\s/.test(alternateAddress)))) {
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
const USER_PART_PATTERN = /^[0-9]{1,32}$/;
class IdentityMap {
    byPn;
    byLid;
    /**
     * Pairs established by a verified link (host/migration/direct
     * `link()`), keyed as `${pn}\n${lid}`. An unverified
     * participant_alt claim must never displace one of these
     * (HB-649 / SCAN-I1). Bounded like the maps it guards; if an entry
     * is evicted the pair merely degrades to unverified, never to a
     * wrong mapping.
     */
    verifiedPairs;
    constructor(maxEntries = 100_000) {
        // Sanitised here so a bad bound surfaces as a structured config
        // error instead of the store layer's raw throw. The default is the
        // identity-cache budget in spec/resource-budget.md Bagian 4.
        if (!Number.isInteger(maxEntries) || maxEntries < 1) {
            throw new errors_js_1.ConfigError('invalid-max-entries', `IdentityMap maxEntries must be a positive integer, got ${String(maxEntries)}`);
        }
        this.byPn = new bounded_map_js_1.BoundedMap({ maxEntries });
        this.byLid = new bounded_map_js_1.BoundedMap({ maxEntries });
        this.verifiedPairs = new bounded_map_js_1.BoundedMap({ maxEntries });
    }
    stripDevice(jid) {
        const parsed = (0, jid_js_1.parseJid)(jid);
        if (!parsed) {
            return jid;
        }
        return `${parsed.user}@${parsed.server}`;
    }
    pairKey(pn, lid) {
        return `${pn}\n${lid}`;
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
        const pn = this.stripDevice(pnJid);
        const lid = this.stripDevice(lidJid);
        const existingLid = this.byPn.get(pn);
        const existingPn = this.byLid.get(lid);
        if (!verified) {
            // An unverified claim that conflicts with ANY established
            // mapping for either side is refused wholesale; a claim
            // that merely repeats the current pair is a no-op.
            if (existingLid !== undefined && existingLid !== lid) {
                return false;
            }
            if (existingPn !== undefined && existingPn !== pn) {
                return false;
            }
            if (existingLid === lid && existingPn === pn) {
                return true;
            }
        }
        // Re-linking either side must not leave a stale reverse entry
        // pointing at the peer this side no longer maps to.
        const previousLid = this.byPn.get(pn);
        if (previousLid !== undefined && previousLid !== lid) {
            this.byLid.delete(previousLid);
            this.verifiedPairs.delete(this.pairKey(pn, previousLid));
        }
        const previousPn = this.byLid.get(lid);
        if (previousPn !== undefined && previousPn !== pn) {
            this.byPn.delete(previousPn);
            this.verifiedPairs.delete(this.pairKey(previousPn, lid));
        }
        this.byPn.set(pn, lid);
        this.byLid.set(lid, pn);
        if (verified) {
            this.verifiedPairs.set(this.pairKey(pn, lid), true);
        }
        else {
            this.verifiedPairs.delete(this.pairKey(pn, lid));
        }
        return true;
    }
    lidFor(pnJid) {
        const pn = this.stripDevice(pnJid);
        const lid = this.byPn.get(pn);
        if (lid === undefined) {
            return undefined;
        }
        // The two directions evict independently; a forward entry whose
        // reverse entry is gone (or re-pointed) is not a usable mapping.
        if (this.byLid.get(lid) !== pn) {
            this.byPn.delete(pn);
            this.verifiedPairs.delete(this.pairKey(pn, lid));
            return undefined;
        }
        return lid;
    }
    pnFor(lidJid) {
        const lid = this.stripDevice(lidJid);
        const pn = this.byLid.get(lid);
        if (pn === undefined) {
            return undefined;
        }
        if (this.byPn.get(pn) !== lid) {
            this.byLid.delete(lid);
            this.verifiedPairs.delete(this.pairKey(pn, lid));
            return undefined;
        }
        return pn;
    }
    get size() {
        return this.byPn.size;
    }
    clear() {
        this.byPn.clear();
        this.byLid.clear();
        this.verifiedPairs.clear();
    }
}
exports.IdentityMap = IdentityMap;
//# sourceMappingURL=identity.js.map