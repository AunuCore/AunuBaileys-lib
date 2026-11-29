"use strict";
// Structured error types for the whole library.
//
// Every failure that crosses a layer boundary is one of these classes and
// carries a stable machine-readable `code`. Raw TypeError / Error throws
// for wire, network, or session failures are forbidden by AGENTS.md:
// callers must be able to branch on `code` instead of parsing messages.
Object.defineProperty(exports, "__esModule", { value: true });
exports.ConfigError = exports.SignalError = exports.SessionError = exports.TransportError = exports.CodecError = exports.KernelError = void 0;
/** Base class for all library errors. */
class KernelError extends Error {
    code;
    context;
    constructor(code, message, context) {
        super(message);
        this.name = new.target.name;
        this.code = code;
        if (context) {
            this.context = context;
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
/** Host configuration failures: invalid options supplied by the caller. */
class ConfigError extends KernelError {
    constructor(code, message, context) {
        super(`config/${code}`, message, context);
    }
}
exports.ConfigError = ConfigError;
//# sourceMappingURL=errors.js.map