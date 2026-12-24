// L0 transport contract.
//
// A Transport moves raw byte messages between this process and the server.
// It knows nothing about framing or encryption: message boundaries are the
// WebSocket message boundaries, and everything above (length prefixes,
// Noise) belongs to the session layer. Implementations must be replaceable
// without touching the layers above.

import { TransportError } from '../errors.js'
import { sliceWellFormed } from '../safe-render.js'
import { settleThenable } from '../thenable.js'

export type TransportState = 'idle' | 'connecting' | 'open' | 'closing' | 'closed'

export interface TransportCloseInfo {
	code?: number
	reason?: string
	/** True when the close was not initiated through close()/dispose(). */
	unexpected: boolean
}

export interface Transport {
	readonly state: TransportState
	/** Open the connection. Resolves once the transport can send. */
	connect(): Promise<void>
	/** Send one message. Throws TransportError unless state is 'open'. */
	send(data: Uint8Array): void
	/**
	 * Send one message and settle with the write itself: resolves only
	 * when the socket confirms the write, rejects with TransportError
	 * 'send-failed' when the write fails and 'not-open' unless state is
	 * 'open'. Callers that commit state on a successful send must use
	 * this form — the plain send() cannot observe an async write
	 * failure (HB-526).
	 *
	 * HB-982 addendum 131: the send buffer is capped — when the
	 * peer stops reading and the queued bytes pass the cap, send
	 * refuses with TransportError 'send-buffer-full' and the
	 * transport failure-closes instead of buffering without
	 * bound and leaving sendTracked promises unsettled forever.
	 */
	sendTracked(data: Uint8Array): Promise<void>
	/** Close the connection. Idempotent; resolves when fully closed. */
	close(): Promise<void>
	/** Release every timer/listener this transport owns. Idempotent. */
	dispose(): void
	onData(handler: (data: Uint8Array) => void): () => void
	onClose(handler: (info: TransportCloseInfo) => void): () => void
	onError(handler: (error: Error) => void): () => void
}

/**
 * Deterministic reconnect backoff: delay = min(cap, base * factor^attempt).
 * No jitter — the schedule is a pure function of the attempt count so it
 * can be asserted exactly in tests and reasoned about in incident review.
 */
export interface BackoffOptions {
	baseMs?: number
	factor?: number
	maxMs?: number
}

/** Largest delay a platform timer accepts without overflowing to ~1ms. */
const MAX_TIMER_MS = 2_147_483_647

const sanitizePositiveMs = (value: number | undefined, fallback: number): number => {
	// Clamped to the 32-bit timer range (HB-547): an unclamped base or
	// cap above MAX_TIMER_MS overflows Node's setTimeout to ~1ms, so a
	// huge configured backoff would fire almost immediately instead of
	// waiting — the same overflow HB-542 clamped in the socket layer.
	// A positive fraction below 0.5 must not round to a 0 ms timer
	// (HB-547 add. 4): floor every accepted value at 1 ms.
	return value !== undefined && Number.isFinite(value) && value > 0 ? Math.min(Math.max(1, Math.round(value)), MAX_TIMER_MS) : fallback
}

// HB-1004 addendum 247: `Array.isArray` on a revoked Proxy
// throws a raw TypeError — a value that cannot answer its own
// shape is not an array, so the structured bad-options verdict
// speaks instead.
const isArrayValue = (value: unknown): value is unknown[] => {
	try {
		return Array.isArray(value)
	} catch {
		return false
	}
}

// HB-1004 addendum 250: `typeof` alone answers 'function' for a
// revoked callable Proxy, yet every call on it throws — the
// verdict accepted a dead reconnect callback as live, counted
// attempts, and never reconnected. A function that cannot
// answer its own prototype is not callable in any usable sense.
const isLiveFunction = (value: unknown): boolean => {
	if (typeof value !== 'function') {
		return false
	}

	try {
		Object.getPrototypeOf(value)
		return true
	} catch {
		return false
	}
}

// fix2319 (HB-930 addendum 5): definitive failure fields —
// acknowledged false, or a non-empty error/errors — riding
// on the lawful reconnect callback state that callback
// failed, so it must never be scheduled. The empty domain
// matches the kernel ack judgement (0, '' and [] are
// no-data, not refusals). A throwing field getter proves
// nothing and is guarded.
const hasDefinitiveFields = (value: unknown): boolean => {
	if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
		return false
	}

	try {
		const record = value as { acknowledged?: unknown; error?: unknown; errors?: unknown }
		if (record.acknowledged === false) {
			return true
		}

		const error = record.error
		if (
			error !== undefined &&
			error !== null &&
			error !== false &&
			error !== '' &&
			error !== 0 &&
			!(isArrayValue(error) && error.length === 0)
		) {
			return true
		}

		const errors = record.errors
		return (
			errors !== undefined &&
			errors !== null &&
			errors !== false &&
			errors !== '' &&
			errors !== 0 &&
			!(isArrayValue(errors) && errors.length === 0)
		)
	} catch {
		return false
	}
}

const BACKOFF_OPTION_KEYS = new Set(['baseMs', 'factor', 'maxMs'])

const requireBackoffOptions = (options: BackoffOptions | undefined): BackoffOptions => {
	// HB-975 addendum 29: only an omitted options value defaults —
	// a present null/array/string silently became the default
	// schedule while the host believed its config applied.
	if (options === undefined) {
		return {}
	}

	if (options === null || typeof options !== 'object' || isArrayValue(options)) {
		throw new TransportError('bad-options', 'backoff options must be an object when supplied')
	}

	// HB-729 addendum 23: a typo'd key (`baseMS`) used to drop
	// silently and the schedule ran on the 1 s default. Unknown
	// keys refuse structured; an options record whose keys
	// cannot be enumerated (a revoked Proxy) keeps this
	// surface's degrade-to-defaults verdict instead.
	let keys: string[]
	try {
		keys = Object.keys(options)
	} catch {
		return {}
	}

	if (keys.length > 64) {
		throw new TransportError('bad-options', 'backoff options carry too many keys')
	}

	for (const key of keys) {
		if (!BACKOFF_OPTION_KEYS.has(key)) {
			// HB-982 addendum 176: cap the refused echo at 512 well-formed
			// units — a 100.000-char host value must not ride whole into
			// the message, the context, and the log.
			throw new TransportError('bad-options', `backoff options received an unrecognised key: ${sliceWellFormed(key, 512)}`, { key: sliceWellFormed(key, 512) })
		}
	}

	return options
}

export const backoffDelay = (attempt: number, options: BackoffOptions = {}): number => {
	// Options come from host config, so every field is sanitized at this
	// boundary: a NaN/negative/zero base, a sub-1 factor, or a NaN cap must
	// degrade to the defaults, never to a NaN or negative timer delay.
	const opts: BackoffOptions = requireBackoffOptions(options)
	// HB-1004 add. 35: read each field once — a factor getter that
	// answered 2 for the validation reads and 0.5 for the use read
	// defeated the sub-1 guard and collapsed the reconnect delay.
	// HB-1004 addendum 127: a throwing options getter degrades
	// to the defaults like every other unusable field here —
	// backoffDelay is a total function and must not escape raw.
	let baseMs: number | undefined
	let factorValue: number | undefined
	let maxMs: number | undefined
	try {
		baseMs = opts.baseMs
		factorValue = opts.factor
		maxMs = opts.maxMs
	} catch {
		baseMs = undefined
		factorValue = undefined
		maxMs = undefined
	}
	const base = sanitizePositiveMs(baseMs, 1000)
	const factor = factorValue !== undefined && Number.isFinite(factorValue) && factorValue >= 1 ? factorValue : 2
	const cap = sanitizePositiveMs(maxMs, 60_000)
	if (!Number.isFinite(attempt) || attempt < 0) {
		return base
	}

	const raw = base * factor ** Math.floor(attempt)
	if (!Number.isFinite(raw)) {
		return cap
	}

	return Math.max(1, Math.min(cap, Math.round(raw)))
}

/**
 * Owns the single reconnect timer for a transport. `stop()` clears the
 * pending timer and disarms the timer: after `stop()` the callback can
 * never fire and `schedule()` is a no-op until `reset()` re-arms it.
 * `reset()` also zeroes the attempt count and cancels a pending
 * timer, so the next schedule recomputes its delay (HB-930 add. 1).
 */
export class ReconnectTimer {
	private timer: ReturnType<typeof setTimeout> | undefined
	private pendingDelay = 0
	private attempt = 0
	private stopped = false
	private readonly options: BackoffOptions

	constructor(options: BackoffOptions, private readonly callback: () => void) {
		// HB-975 addendum 23: a non-function callback used to
		// schedule, count an attempt, and die silently inside the
		// timer's catch — the reconnect simply never happened.
		// fix2319: a callback carrying a definitive failure
		// field is a callback stated failed.
		if (!isLiveFunction(callback) || hasDefinitiveFields(callback)) {
			throw new TransportError('bad-options', 'ReconnectTimer requires a callback function')
		}

		// HB-1004 add. 5: snapshot the backoff fields at construction;
		// a live options object mutated between reconnects used to
		// rewrite the schedule of a timer already in service.
		const opts: BackoffOptions = requireBackoffOptions(options)
		// HB-1004 addendum 127: same degrade-to-defaults guard.
		let baseMs: number | undefined
		let factor: number | undefined
		let maxMs: number | undefined
		try {
			baseMs = opts.baseMs
			factor = opts.factor
			maxMs = opts.maxMs
		} catch {
			baseMs = undefined
			factor = undefined
			maxMs = undefined
		}
		this.options = {
			...(baseMs !== undefined ? { baseMs } : {}),
			...(factor !== undefined ? { factor } : {}),
			...(maxMs !== undefined ? { maxMs } : {})
		}
	}

	get attempts(): number {
		return this.attempt
	}

	get pending(): boolean {
		return this.timer !== undefined
	}

	/** Schedule the next attempt; returns the delay used, or 0 when stopped. No-op if already pending. */
	schedule(): number {
		if (this.stopped) {
			return 0
		}

		if (this.timer !== undefined) {
			// HB-975 addendum 23: report the delay actually armed,
			// not the next attempt's delay.
			return this.pendingDelay
		}

		// HB-1004 addendum 378: liveness was judged only at
		// construction — a callback revoked afterwards was
		// scheduled, spent an attempt, threw inside the
		// timer, and the reconnect silently never happened.
		// A dead callback refuses here, before any attempt
		// is spent.
		if (!isLiveFunction(this.callback)) {
			this.stopped = true
			throw new TransportError('bad-options', 'ReconnectTimer callback is no longer callable')
		}

		const delay = backoffDelay(this.attempt, this.options)
		this.attempt += 1
		this.pendingDelay = delay
		this.timer = setTimeout(() => {
			this.timer = undefined
			this.pendingDelay = 0
			// HB-1004 addendum 378: revoked between schedule
			// and fire — refund the attempt this schedule
			// spent and stop, instead of throwing into the
			// timer's catch with the attempt burned.
			if (!isLiveFunction(this.callback)) {
				this.attempt = Math.max(0, this.attempt - 1)
				this.stopped = true
				return
			}

			try {
				const result: unknown = this.callback()
				// An async callback is legal for a void type; its
				// rejection must not orphan (HB-676 add. 25).
				// HB-676 addendum 68: settle whatever then()
				// returns as well as the callback result.
				// HB-676 addendum 145: settle directly, with
				// no pre-read of `then` — the pre-read
				// consumed a flipping getter's one function
				// answer and the helper's own read then saw
				// a non-thenable, so the callback's then()
				// was never called and its rejection
				// orphaned. The helper's single read is the
				// only read; plain results settle trivially.
				settleThenable(result)
			} catch {
				// A throwing callback must not take the process down as an
				// uncaught exception; the owner surfaces failures through
				// its own error channel.
			}
		}, delay)
		return delay
	}

	reset(): void {
		this.attempt = 0
		this.stopped = false
		// HB-930 addendum 1: a timer armed under the old
		// schedule keeps its stale delay — reset() zeroed the
		// attempt count but left the pending timer armed for
		// the old attempt's backoff, and schedule() then
		// reported that stale delay instead of the fresh
		// base delay. Cancel the pending timer so the next
		// schedule() recomputes the delay at arm time.
		if (this.timer !== undefined) {
			clearTimeout(this.timer)
			this.timer = undefined
			this.pendingDelay = 0
		}
	}

	/**
	 * Re-arm after `stop()` without touching the attempt count
	 * (HB-930): a fresh connect attempt that starts after an
	 * exhaustion stop — a manual connect once the pairing window
	 * has shifted, or a transport connect after close() — must be
	 * able to schedule retries again; the sticky stop otherwise
	 * left the owner stranded in `recovering` with a 'reconnecting'
	 * event announced and no timer ever firing.
	 */
	rearm(): void {
		this.stopped = false
	}

	stop(): void {
		this.stopped = true
		if (this.timer !== undefined) {
			clearTimeout(this.timer)
			this.timer = undefined
			this.pendingDelay = 0
			// HB-930 addendum 3: cancelling a pending arm
			// refunds its attempt — the count was spent
			// at arm time for a reconnect that now never
			// fires, so stop() + rearm() + schedule()
			// used to price the replacement attempt at
			// the cancelled one's backoff step. An arm
			// that already fired keeps its count: that
			// attempt really happened.
			this.attempt = Math.max(0, this.attempt - 1)
		}
	}
}
