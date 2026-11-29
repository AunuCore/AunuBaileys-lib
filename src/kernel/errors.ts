// Structured error types for the whole library.
//
// Every failure that crosses a layer boundary is one of these classes and
// carries a stable machine-readable `code`. Raw TypeError / Error throws
// for wire, network, or session failures are forbidden by AGENTS.md:
// callers must be able to branch on `code` instead of parsing messages.

/** Base class for all library errors. */
export class KernelError extends Error {
	readonly code: string
	readonly context?: Readonly<Record<string, unknown>>

	constructor(code: string, message: string, context?: Record<string, unknown>) {
		super(message)
		this.name = new.target.name
		this.code = code
		if (context) {
			this.context = context
		}
	}
}

/** Binary node codec failures: malformed frames, bad tokens, EOS, bombs. */
export class CodecError extends KernelError {
	constructor(code: string, message: string, context?: Record<string, unknown>) {
		super(`codec/${code}`, message, context)
	}
}

/** Transport failures: connect, send on a closed socket, framing limits. */
export class TransportError extends KernelError {
	constructor(code: string, message: string, context?: Record<string, unknown>) {
		super(`transport/${code}`, message, context)
	}
}

/** Session failures: handshake, certificates, credentials, pairing. */
export class SessionError extends KernelError {
	constructor(code: string, message: string, context?: Record<string, unknown>) {
		super(`session/${code}`, message, context)
	}
}

/** Signal provider failures, including "no engine connected yet". */
export class SignalError extends KernelError {
	constructor(code: string, message: string, context?: Record<string, unknown>) {
		super(`signal/${code}`, message, context)
	}
}

/** Host configuration failures: invalid options supplied by the caller. */
export class ConfigError extends KernelError {
	constructor(code: string, message: string, context?: Record<string, unknown>) {
		super(`config/${code}`, message, context)
	}
}
