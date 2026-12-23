export type AddressKind = 'user-pn' | 'user-lid' | 'group' | 'broadcast' | 'newsletter' | 'other';
/** Classify an address by its server part. */
export declare const classifyAddress: (jid: string) => AddressKind;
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
export declare const foldedUserServer: (server: string) => string;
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
export declare const userIdentityKeyOf: (jid: string) => string;
/**
 * Defensive copy of the PN-only kinds (HB-988 add. 1): a Set cannot
 * be frozen, so the export is a copy and `resolveOutboundAddress`
 * reads the private set — deleting from the export cannot switch
 * the PN-only rule off for the process.
 */
export declare const PN_ONLY_CONTENT_KINDS: ReadonlySet<string>;
export interface OutboundAddressInput {
    contentKind: string;
    /** The chat/peer address as the caller knows it (either form). */
    address: string;
    /** The alternate form of the same peer, when known. */
    alternateAddress?: string;
    /**
     * Explicit, recorded exception to the PN-only rule (spec
     * send-receive-pipeline.md Bagian 9): when the PN form is unknown the
     * send is normally held; setting this lets it proceed to the LID form
     * anyway, and the returned decision carries held: false under the
     * 'pn-only-content-unresolved' rule so the exception stays observable.
     */
    allowLidWhenPnUnknown?: boolean;
}
export interface OutboundAddressDecision {
    address: string;
    /** True when the address was rewritten to satisfy an addressing rule. */
    rewritten: boolean;
    rule?: string;
    /**
     * True when the send must be held: a PN-only kind whose PN form is
     * unknown must not be sent to the LID form (Bagian 9). Present only on
     * decisions under the 'pn-only-content-unresolved' rule.
     */
    held?: boolean;
}
/**
 * Decide the wire address for an outbound content kind. When a PN-only
 * kind targets a LID and the PN form is known, the PN form wins. When it
 * is not known the decision is held (Bagian 9): the caller must resolve
 * the peer's identity instead of sending to the LID form and hoping the
 * content renders, unless it explicitly opted into the LID exception.
 * Malformed input is rejected with a structured error, never a raw
 * TypeError from dereferencing caller data.
 */
export declare const resolveOutboundAddress: (input: OutboundAddressInput) => OutboundAddressDecision;
export declare class IdentityMap {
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
    private readonly pairs;
    private readonly byLid;
    private readonly maxEntries;
    constructor(maxEntries?: number);
    private stripDevice;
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
    private canonicalKey;
    /**
     * The PN currently mapped to `lid`, or undefined. The index entry
     * is trusted only while the primary still holds the same pair —
     * a stale index entry (its pair evicted without a delivered
     * notice) is dropped instead of asserting a dead mapping.
     */
    private pnMappedTo;
    /** Drop index entries whose pair the primary no longer holds, keeping the index bounded by the primary (invariant A). */
    private pruneIndex;
    /**
     * Establish a VERIFIED LID<->PN mapping: the host, a migration, or
     * another trusted source asserts this pair. A verified link
     * replaces whatever either side mapped to before (including an
     * unverified claim) and marks the new pair verified.
     */
    link(pnJid: string, lidJid: string): void;
    /**
     * Record an UNVERIFIED pair claimed by a peer stanza attribute
     * (`participant_alt`). Such a claim is only a hint: it is applied
     * when neither side is mapped yet, and it NEVER displaces an
     * existing mapping — verified or not (HB-649 / SCAN-I1: a crafted
     * stanza must not be able to swap the identity of a peer whose
     * mapping is already established). Returns true when the claim is
     * the mapping now in effect (already present, or newly recorded).
     */
    linkAltClaim(pnJid: string, lidJid: string): boolean;
    private linkChecked;
    lidFor(pnJid: string): string | undefined;
    pnFor(lidJid: string): string | undefined;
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
    private sameClassForm;
    get size(): number;
    clear(): void;
}
//# sourceMappingURL=identity.d.ts.map