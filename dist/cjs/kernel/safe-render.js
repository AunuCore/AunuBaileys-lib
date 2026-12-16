"use strict";
// Defensive reads of host-supplied values (HB-1004 addenda
// 88-109): a shadowed length claim, or an error code/context
// getter that throws, used to defeat validation or escape as a
// raw throw replacing the structured error being built. The
// string-rendering helpers live in errors.ts (safeStringify /
// safeErrorMessage); this module holds the byte-length and
// error-field reads. Every helper here answers without throwing.
Object.defineProperty(exports, "__esModule", { value: true });
exports.safeErrorContext = exports.safeErrorCode = exports.copyIntrinsicBytes = exports.intrinsicBytesView = exports.intrinsicByteLength = exports.sliceWellFormed = exports.toWellFormedText = exports.hasLoneSurrogate = void 0;
// HB-1018 addenda 56-76: a lone surrogate is not text any peer can
// have sent — UTF-8 decoding never produces one — so a string
// carrying one is host corruption or a manufactured truncation.
// It must neither ride into wire fields (the encoder would mangle
// it to U+FFFD silently) nor echo verbatim into errors and events.
// The lib target predates String.prototype.isWellFormed, so the
// shape is matched directly: a high surrogate not followed by a
// low one, or a low surrogate not preceded by a high one.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const LONE_SURROGATE_GLOBAL = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
/** True when the string carries a lone surrogate and so is not well-formed text. */
const hasLoneSurrogate = (value) => LONE_SURROGATE.test(value);
exports.hasLoneSurrogate = hasLoneSurrogate;
/** The string with every lone surrogate replaced by U+FFFD, for surfaces that echo untrusted text. */
const toWellFormedText = (value) => value.replace(LONE_SURROGATE_GLOBAL, '\uFFFD');
exports.toWellFormedText = toWellFormedText;
/**
 * Truncate to at most `cap` code units without manufacturing a
 * lone surrogate: a slice landing between the halves of a pair
 * drops the dangling high surrogate instead of echoing half a
 * character (HB-1018 addendum 73).
 */
const sliceWellFormed = (value, cap) => {
    if (value.length <= cap) {
        return value;
    }
    const sliced = value.slice(0, cap);
    const last = sliced.charCodeAt(sliced.length - 1);
    return last >= 0xd800 && last <= 0xdbff ? sliced.slice(0, -1) : sliced;
};
exports.sliceWellFormed = sliceWellFormed;
const typedArrayByteLengthGetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array).prototype, 'byteLength')?.get;
/**
 * True byte length through the intrinsic TypedArray getter: an
 * own-property `length`/`byteLength` can shadow the accessor and
 * claim any size for a shorter view, so exact-length validation
 * must measure the view itself, never the claim.
 */
const intrinsicByteLength = (bytes) => {
    // HB-1004 addendum 146: the intrinsic getter throws on a
    // Proxy-wrapped view (incompatible receiver). This module's
    // helpers answer without throwing, so an unmeasurable view
    // reports -1 — a length no exact-length gate accepts.
    try {
        return typedArrayByteLengthGetter ? typedArrayByteLengthGetter.call(bytes) : bytes.byteLength;
    }
    catch {
        return -1;
    }
};
exports.intrinsicByteLength = intrinsicByteLength;
const typedArrayBufferGetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array).prototype, 'buffer')?.get;
const typedArrayByteOffsetGetter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array).prototype, 'byteOffset')?.get;
/**
 * A plain view over the intrinsic bytes (same buffer, no copy),
 * for header-only walks that must not materialise a peer
 * document. Undefined when the view is unmeasurable.
 */
const intrinsicBytesView = (bytes) => {
    try {
        const length = (0, exports.intrinsicByteLength)(bytes);
        if (length < 0 || !typedArrayBufferGetter || !typedArrayByteOffsetGetter) {
            return undefined;
        }
        return new Uint8Array(typedArrayBufferGetter.call(bytes), typedArrayByteOffsetGetter.call(bytes), length);
    }
    catch {
        return undefined;
    }
};
exports.intrinsicBytesView = intrinsicBytesView;
/** A copy of the view's intrinsic bytes, ignoring any shadowed length claim. */
const copyIntrinsicBytes = (bytes) => {
    // HB-1004 addendum 270: the copy used to ride the view's
    // own subarray method — a subclass whose subarray throws
    // (or answers a different view) silently produced an
    // empty or fabricated copy that parsers then judged as
    // the real bytes. The copy is built from the intrinsic
    // buffer/offset/length instead, so no method on the
    // supplied view participates.
    try {
        const length = (0, exports.intrinsicByteLength)(bytes);
        if (length < 0 || !typedArrayBufferGetter || !typedArrayByteOffsetGetter) {
            return new Uint8Array(0);
        }
        const view = new Uint8Array(typedArrayBufferGetter.call(bytes), typedArrayByteOffsetGetter.call(bytes), length);
        const out = new Uint8Array(length);
        out.set(view);
        return out;
    }
    catch {
        return new Uint8Array(0);
    }
};
exports.copyIntrinsicBytes = copyIntrinsicBytes;
/**
 * An error's stable code read defensively: a throwing code
 * getter (or a non-string code) yields undefined instead of
 * escaping as a raw throw inside a classifier or event emit.
 */
const safeErrorCode = (error) => {
    try {
        if (error === null || (typeof error !== 'object' && typeof error !== 'function')) {
            return undefined;
        }
        const code = error.code;
        return typeof code === 'string' && code.length > 0 ? code : undefined;
    }
    catch {
        return undefined;
    }
};
exports.safeErrorCode = safeErrorCode;
/** An error's context record read defensively: a throwing context getter yields an empty record. */
const safeErrorContext = (error) => {
    try {
        if (error === null || (typeof error !== 'object' && typeof error !== 'function')) {
            return {};
        }
        const context = error.context;
        return context !== null && typeof context === 'object' ? { ...context } : {};
    }
    catch {
        return {};
    }
};
exports.safeErrorContext = safeErrorContext;
//# sourceMappingURL=safe-render.js.map