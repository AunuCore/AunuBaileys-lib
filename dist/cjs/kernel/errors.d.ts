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
/** Host configuration failures: invalid options supplied by the caller. */
export declare class ConfigError extends KernelError {
    constructor(code: string, message: string, context?: Record<string, unknown>);
}
//# sourceMappingURL=errors.d.ts.map