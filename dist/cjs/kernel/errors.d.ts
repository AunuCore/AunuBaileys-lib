/** Base class for all library errors. */
export declare class KernelError extends Error {
    readonly code: string;
    readonly context?: Readonly<Record<string, unknown>>;
    constructor(code: string, message: string, context?: Record<string, unknown>);
}
/** Binary node codec failures: malformed frames, bad tokens, EOS, bombs. */
export declare class CodecError extends KernelError {
    constructor(code: string, message: string, context?: Record<string, unknown>);
}
/** Transport failures: connect, send on a closed socket, framing limits. */
export declare class TransportError extends KernelError {
    constructor(code: string, message: string, context?: Record<string, unknown>);
}
/** Session failures: handshake, certificates, credentials, pairing. */
export declare class SessionError extends KernelError {
    constructor(code: string, message: string, context?: Record<string, unknown>);
}
/** Signal provider failures, including "no engine connected yet". */
export declare class SignalError extends KernelError {
    constructor(code: string, message: string, context?: Record<string, unknown>);
}
/**
 * HB-1004 addendum 111/113/115/117/121: render an untrusted value
 * for an error message without ever throwing — a value whose
 * toString/valueOf (or a Symbol.toPrimitive) throws used to escape
 * as that raw throw, replacing the structured error the caller was
 * owed. The fallback names only the value's type, never its text.
 */
export declare const safeStringify: (value: unknown) => string;
/**
 * HB-1004 addendum 111/113/115/121: render a foreign error's
 * message defensively — a throwing message getter or a hostile
 * toString inside a failure-conversion path used to replace the
 * structured error being built. Capped like every other
 * caller-supplied string.
 */
export declare const safeErrorMessage: (error: unknown) => string;
/** Host configuration failures: invalid options supplied by the caller. */
export declare class ConfigError extends KernelError {
    constructor(code: string, message: string, context?: Record<string, unknown>);
}
//# sourceMappingURL=errors.d.ts.map