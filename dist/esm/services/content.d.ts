import { type IdentityMap, type OutboundAddressDecision } from '../identity/identity.js';
import { type ContentInput, type ViewOnceVersion } from './message-proto.js';
/**
 * Content kinds whose stanza must carry a <biz> companion node and whose
 * proto must carry a stamped messageSecret. Mirrors the catalog relay
 * requirements (spec/content-catalog.md entries 4.3 and 31).
 */
export declare const BIZ_REQUIRED_KINDS: ReadonlySet<string>;
export interface BuildOutgoingOptions {
    /** Fixed 32-byte secret, stamped verbatim. Callers supply it for tests and for poll creation (secret = poll encKey). Generated when a biz-required kind has none. */
    messageSecret?: Uint8Array;
    viewOnce?: ViewOnceVersion;
    aiLabel?: boolean;
    /** Forces the <biz> requirement (and therefore a secret stamp) for any kind. */
    secureMetaServiceLabel?: boolean;
}
export interface BuildOutgoingResult {
    protoBytes: Uint8Array;
    requiresBiz: boolean;
    /** Present exactly when a secret was stamped into the proto. */
    messageSecret?: Uint8Array;
}
/**
 * The one shared builder. Biz-required kinds (and any kind under the
 * secure-meta label) always leave with a 32-byte messageSecret stamped;
 * other kinds are stamped only when the caller supplies a secret.
 */
export declare const buildOutgoing: (content: ContentInput, options?: BuildOutgoingOptions) => BuildOutgoingResult;
/**
 * Relay path: an existing proto is parsed and rebuilt through the same
 * builder, so a relayed interactive message gains exactly the <biz>
 * requirement and secret stamp a generated one carries. An existing
 * stamp is preserved unless the caller supplies a replacement.
 */
export declare const relayOutgoing: (existingProtoBytes: Uint8Array, options?: BuildOutgoingOptions) => BuildOutgoingResult;
export interface AddressAssertOptions {
    /** The peer's alternate address form, when the caller knows it. */
    alternateAddress?: string;
    /** Explicit recorded exception to the PN-only rule (pipeline spec Bagian 9). */
    allowLidWhenPnUnknown?: boolean;
    /** Identity map used to discover the PN form of a LID address when no alternate was supplied. */
    identity?: IdentityMap;
}
/**
 * Addressing gate (pipeline spec Bagian 9): resolves the outbound address
 * for a content kind and throws 'content/address-held' when the decision
 * is held — a PN-only kind whose PN form is unknown must not be sent to
 * the LID form hoping it renders, unless the caller explicitly opted in.
 */
export declare const assertAddressable: (contentKind: string, address: string, options?: AddressAssertOptions) => OutboundAddressDecision;
//# sourceMappingURL=content.d.ts.map