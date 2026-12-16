/** True when the string carries a lone surrogate and so is not well-formed text. */
export declare const hasLoneSurrogate: (value: string) => boolean;
/** The string with every lone surrogate replaced by U+FFFD, for surfaces that echo untrusted text. */
export declare const toWellFormedText: (value: string) => string;
/**
 * Truncate to at most `cap` code units without manufacturing a
 * lone surrogate: a slice landing between the halves of a pair
 * drops the dangling high surrogate instead of echoing half a
 * character (HB-1018 addendum 73).
 */
export declare const sliceWellFormed: (value: string, cap: number) => string;
/**
 * True byte length through the intrinsic TypedArray getter: an
 * own-property `length`/`byteLength` can shadow the accessor and
 * claim any size for a shorter view, so exact-length validation
 * must measure the view itself, never the claim.
 */
export declare const intrinsicByteLength: (bytes: Uint8Array) => number;
/**
 * A plain view over the intrinsic bytes (same buffer, no copy),
 * for header-only walks that must not materialise a peer
 * document. Undefined when the view is unmeasurable.
 */
export declare const intrinsicBytesView: (bytes: Uint8Array) => Uint8Array | undefined;
/** A copy of the view's intrinsic bytes, ignoring any shadowed length claim. */
export declare const copyIntrinsicBytes: (bytes: Uint8Array) => Uint8Array;
/**
 * An error's stable code read defensively: a throwing code
 * getter (or a non-string code) yields undefined instead of
 * escaping as a raw throw inside a classifier or event emit.
 */
export declare const safeErrorCode: (error: unknown) => string | undefined;
/** An error's context record read defensively: a throwing context getter yields an empty record. */
export declare const safeErrorContext: (error: unknown) => Record<string, unknown>;
//# sourceMappingURL=safe-render.d.ts.map