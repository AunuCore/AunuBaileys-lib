"use strict";
// Structured error types for the whole library.
//
// Every failure that crosses a layer boundary is one of these classes and
// carries a stable machine-readable `code`. Raw TypeError / Error throws
// for wire, network, or session failures are forbidden by AGENTS.md:
// callers must be able to branch on `code` instead of parsing messages.
Object.defineProperty(exports, "__esModule", { value: true });
exports.ConfigError = exports.safeErrorMessage = exports.safeStringify = exports.SignalError = exports.SessionError = exports.TransportError = exports.CodecError = exports.KernelError = void 0;
const safe_render_js_1 = require("./safe-render.js");
/**
 * HB-1018 addenda 60/66/69/72/73: untrusted text echoed into an
 * error — a peer id, a state key, a path, a rejected option —
 * used to ride verbatim into the message and the structured
 * context, lone surrogates included, so every log line and host
 * surface printing the error carried text that is not
 * well-formed and cannot round-trip UTF-8. Sanitize at this one
 * boundary: the message, and every string nested in the
 * context, has its lone surrogates replaced. A context with no
 * lone surrogate keeps its original identity.
 */
const sanitizeContextValue = (value, depth) => {
    if (typeof value === 'string') {
        return (0, safe_render_js_1.hasLoneSurrogate)(value) ? (0, safe_render_js_1.toWellFormedText)(value) : value;
    }
    // HB-1004 addendum 248: the shape probes run inside a
    // guard — `instanceof`/`Array.isArray` on a revoked Proxy
    // threw a raw TypeError out of the KernelError constructor
    // itself, replacing the structured error being built. A
    // value that cannot answer its own shape skips sanitizing.
    let isBytes = false;
    let isArray = false;
    try {
        isBytes = value instanceof Uint8Array;
        isArray = Array.isArray(value);
    }
    catch {
        return value;
    }
    if (depth <= 0 || value === null || typeof value !== 'object' || isBytes) {
        return value;
    }
    if (isArray) {
        // HB-1004 addendum 280: the array leg takes the same
        // guard as the object leg below — an array Proxy whose
        // index get trap throws used to escape raw out of the
        // KernelError constructor through `.map`, replacing the
        // structured error being built. An array that cannot be
        // iterated skips sanitizing, like a shape probe failure.
        let changed = false;
        let copy;
        try {
            copy = value.map((entry) => {
                const next = sanitizeContextValue(entry, depth - 1);
                if (next !== entry) {
                    changed = true;
                }
                return next;
            });
        }
        catch {
            return value;
        }
        return changed ? copy : value;
    }
    let entries;
    try {
        entries = Object.entries(value);
    }
    catch {
        return value;
    }
    let changed = false;
    const copy = {};
    for (const [key, entry] of entries) {
        const next = sanitizeContextValue(entry, depth - 1);
        if (next !== entry) {
            changed = true;
        }
        copy[key] = next;
    }
    return changed ? copy : value;
};
/** Base class for all library errors. */
class KernelError extends Error {
    code;
    context;
    constructor(code, message, context) {
        super(typeof message === 'string' ? (0, safe_render_js_1.toWellFormedText)(message) : message);
        this.name = new.target.name;
        this.code = code;
        if (context) {
            this.context = sanitizeContextValue(context, 4);
        }
    }
}
exports.KernelError = KernelError;
/** Binary node codec failures: malformed frames, bad tokens, EOS, bombs. */
class CodecError extends KernelError {
    constructor(code, message, context) {
        super(`codec/${code}`, message, context);
    }
}
exports.CodecError = CodecError;
/** Transport failures: connect, send on a closed socket, framing limits. */
class TransportError extends KernelError {
    constructor(code, message, context) {
        super(`transport/${code}`, message, context);
    }
}
exports.TransportError = TransportError;
/** Session failures: handshake, certificates, credentials, pairing. */
class SessionError extends KernelError {
    constructor(code, message, context) {
        super(`session/${code}`, message, context);
    }
}
exports.SessionError = SessionError;
/** Signal provider failures, including "no engine connected yet". */
class SignalError extends KernelError {
    constructor(code, message, context) {
        super(`signal/${code}`, message, context);
    }
}
exports.SignalError = SignalError;
/**
 * HB-1004 addendum 111/113/115/117/121: render an untrusted value
 * for an error message without ever throwing — a value whose
 * toString/valueOf (or a Symbol.toPrimitive) throws used to escape
 * as that raw throw, replacing the structured error the caller was
 * owed. The fallback names only the value's type, never its text.
 */
const safeStringify = (value) => {
    try {
        // HB-1018 addendum 73: the rendered echo is well-formed
        // text — a lone surrogate in the source value (or one
        // manufactured by a caller's truncation) must not ride
        // into the error built from this string.
        return (0, safe_render_js_1.toWellFormedText)(String(value));
    }
    catch {
        return `<${value === null ? 'null' : typeof value}>`;
    }
};
exports.safeStringify = safeStringify;
/**
 * HB-1004 addendum 111/113/115/121: render a foreign error's
 * message defensively — a throwing message getter or a hostile
 * toString inside a failure-conversion path used to replace the
 * structured error being built. Capped like every other
 * caller-supplied string.
 */
const safeErrorMessage = (error) => {
    try {
        let isError = false;
        try {
            isError = error instanceof Error;
        }
        catch {
            isError = false;
        }
        const text = isError ? error.message : String(error);
        // HB-1018 addendum 73: cap without splitting a surrogate
        // pair, and never echo a lone surrogate the source
        // message already carried.
        return typeof text === 'string' ? (0, safe_render_js_1.sliceWellFormed)((0, safe_render_js_1.toWellFormedText)(text), 512) : 'unknown error';
    }
    catch {
        return 'unknown error';
    }
};
exports.safeErrorMessage = safeErrorMessage;
/** Host configuration failures: invalid options supplied by the caller. */
class ConfigError extends KernelError {
    constructor(code, message, context) {
        super(`config/${code}`, message, context);
    }
}
exports.ConfigError = ConfigError;
//# sourceMappingURL=errors.js.map