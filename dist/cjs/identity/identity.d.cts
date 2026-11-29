export type AddressKind = 'user-pn' | 'user-lid' | 'group' | 'broadcast' | 'newsletter' | 'other';
/** Classify an address by its server part. */
export declare const classifyAddress: (jid: string) => AddressKind;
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
/**
 * Bidirectional LID<->PN map with a hard entry bound and LRU eviction
 * (Bagian A). Keys are stored device-stripped so device variants of the
 * same peer share one mapping.
 */
export declare class IdentityMap {
    private readonly byPn;
    private readonly byLid;
    constructor(maxEntries?: number);
    private stripDevice;
    link(pnJid: string, lidJid: string): void;
    lidFor(pnJid: string): string | undefined;
    pnFor(lidJid: string): string | undefined;
    get size(): number;
    clear(): void;
}
//# sourceMappingURL=identity.d.ts.map