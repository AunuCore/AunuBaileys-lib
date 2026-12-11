// WebSocket transport built on the `ws` package.
//
// The socket is an implementation detail behind the Transport interface:
// swapping it for another WebSocket client must not affect the session
// layer. All timers created here (connect timeout, keepalive,
// partial-frame stall) are owned by this instance and cleared on
// close/dispose.

import WebSocket from 'ws'

import { TransportError } from '../errors.js'
import {
	backoffDelay,
	ReconnectTimer,
	type BackoffOptions,
	type Transport,
	type TransportCloseInfo,
	type TransportState
} from './transport.js'

export interface WsTransportOptions {
	url: string
	headers?: Record<string, string>
	/** Abort a connect attempt that has not opened within this budget. Default 30s. */
	connectTimeoutMs?: number
	/** Send protocol-level pings at this interval; 0 disables. Default 0. */
	keepAliveMs?: number
	/**
	 * Budget for an incomplete inbound frame reported through
	 * notePartialFramePending() to finish. Default 30s. Pongs do not
	 * extend this budget.
	 */
	partialFrameTimeoutMs?: number
	/** When set, unexpected closes schedule a deterministic-backoff reconnect. */
	reconnect?: BackoffOptions | false
}

type Handler<T> = (value: T) => void

/** Largest delay a platform timer accepts without overflowing to ~1ms. */
const MAX_TIMER_MS = 2_147_483_647

/**
 * Largest single inbound WebSocket message accepted. The session
 * layer caps one frame at 10 MiB, but that cap only bites AFTER a
 * whole message has been received and copied; without a transport
 * cap a peer could force unbounded allocation with a single message
 * (SCAN-T1). This ceiling sits above the frame cap — one message may
 * carry a whole maximum frame plus framing, or several smaller
 * frames — while still bounding one message's memory outright. The
 * socket library enforces it by failing the connection, which the
 * reconnect path already treats as a dropped session.
 */
const MAX_INBOUND_MESSAGE_BYTES = 16 * 1024 * 1024

const positiveMsOr = (value: number | undefined, fallback: number): number => {
	// Clamped to the 32-bit timer range (HB-542): an unclamped
	// connectTimeoutMs above MAX_TIMER_MS overflows Node's setTimeout to
	// ~1ms and aborts the connect almost immediately instead of waiting.
	// Floored at 1 ms (HB-542 add. 1): a positive fraction below 1
	// handed raw to a timer fires at ~1 ms while the liveness math
	// still compares against the fraction, killing a healthy socket.
	return value !== undefined && Number.isFinite(value) && value > 0 ? Math.min(Math.max(1, Math.round(value)), MAX_TIMER_MS) : fallback
}

/** Every error leaving this transport is a TransportError; raw socket errors never cross the boundary. */
const wrapSocketError = (error: Error, code: string, context: string): TransportError => {
	return error instanceof TransportError
		? error
		: new TransportError(code, `${context}: ${error.message}`)
}

/**
 * One recipient's own copy of a transport error (HB-1004 add. 53):
 * the same Error object used to reach every onError handler AND
 * the connect()/sendTracked() rejection, so the first handler
 * rewriting `code` rewrote what later handlers and the awaiting
 * caller saw. Code, message, context, cause and stack carry over.
 */
const copyTransportError = (error: Error): Error => {
	if (error instanceof TransportError) {
		const suffix = error.code.startsWith('transport/') ? error.code.slice('transport/'.length) : error.code
		const copy = new TransportError(suffix, error.message, error.context ? { ...error.context } : undefined)
		const cause = (error as { cause?: unknown }).cause
		if (cause !== undefined) {
			;(copy as { cause?: unknown }).cause = cause
		}

		if (error.stack !== undefined) {
			copy.stack = error.stack
		}

		return copy
	}

	const copy = new Error(error.message)
	copy.name = error.name
	if (error.stack !== undefined) {
		copy.stack = error.stack
	}

	return copy
}

/** Invoke one handler, isolating sync throws and async rejections alike (HB-676 add. 25). */
const invokeHandler = <T>(handler: Handler<T>, value: T): void => {
	try {
		const result: unknown = handler(value)
		if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
			const then = (result as { then?: unknown }).then
			if (typeof then === 'function') {
				void Promise.resolve(result as PromiseLike<unknown>).catch(() => {})
			}
		}
	} catch {
		// A handler failure must not crash the socket loop or starve
		// the remaining handlers.
	}
}

export class WsTransport implements Transport {
	private socket: WebSocket | undefined
	private _state: TransportState = 'idle'
	private connectTimer: ReturnType<typeof setTimeout> | undefined
	private keepAliveTimer: ReturnType<typeof setInterval> | undefined
	private partialFrameTimer: ReturnType<typeof setTimeout> | undefined
	private readonly reconnectTimer: ReconnectTimer | undefined
	private readonly dataHandlers = new Set<Handler<Uint8Array>>()
	private readonly closeHandlers = new Set<Handler<TransportCloseInfo>>()
	private readonly errorHandlers = new Set<Handler<Error>>()
	private disposed = false
	private closeExpected = false
	private lastAttemptFailed = false
	/** Whether the current socket's close has already been notified (HB-994: exactly once, force-close included). */
	private closeNotified = false
	/** Last moment the peer proved liveness (any inbound message or a pong). */
	private lastActivityAt = 0
	private readonly options: WsTransportOptions

	constructor(options: WsTransportOptions) {
		if (!options || typeof options !== 'object') {
			// A null/undefined options object from a JS host is a
			// configuration failure, not a TypeError (HB-772).
			throw new TransportError('bad-options', 'WsTransport requires an options object with a url')
		}

		// HB-1004 addendum 56: snapshot every option once at
		// construction, nested reconnect/headers included. The live
		// options object used to be read on every connect, so a host
		// mutating url/reconnect.baseMs after construction rewrote a
		// transport already in service — and nextReconnectDelay read
		// the mutated backoff while ReconnectTimer (which snapshots,
		// transport.ts) kept the original schedule, so the diagnostic
		// delay disagreed with the timer. Both now read this snapshot.
		const url = options.url
		const headersOption = options.headers
		const connectTimeoutMs = options.connectTimeoutMs
		const keepAliveMs = options.keepAliveMs
		const partialFrameTimeoutMs = options.partialFrameTimeoutMs
		const reconnectOption = options.reconnect
		const headers =
			headersOption && typeof headersOption === 'object' ? { ...headersOption } : headersOption
		let reconnect: BackoffOptions | false | undefined
		if (reconnectOption && typeof reconnectOption === 'object') {
			const baseMs = reconnectOption.baseMs
			const factor = reconnectOption.factor
			const maxMs = reconnectOption.maxMs
			reconnect = {
				...(baseMs !== undefined ? { baseMs } : {}),
				...(factor !== undefined ? { factor } : {}),
				...(maxMs !== undefined ? { maxMs } : {})
			}
		} else {
			reconnect = reconnectOption
		}

		this.options = {
			url,
			...(headers !== undefined ? { headers } : {}),
			...(connectTimeoutMs !== undefined ? { connectTimeoutMs } : {}),
			...(keepAliveMs !== undefined ? { keepAliveMs } : {}),
			...(partialFrameTimeoutMs !== undefined ? { partialFrameTimeoutMs } : {}),
			...(reconnect !== undefined ? { reconnect } : {})
		}
		if (reconnect) {
			this.reconnectTimer = new ReconnectTimer(reconnect, () => {
				void this.connect().catch(() => {
					// A failed attempt reports through onError; the close path
					// schedules the next attempt.
				})
			})
		}
	}

	get state(): TransportState {
		return this._state
	}

	connect(): Promise<void> {
		if (this.disposed) {
			return Promise.reject(new TransportError('disposed', 'transport has been disposed'))
		}

		if (this._state === 'open' || this._state === 'connecting' || this._state === 'closing') {
			return Promise.reject(new TransportError('bad-state', `cannot connect while ${this._state}`))
		}

		this._state = 'connecting'
		this.closeExpected = false
		this.lastAttemptFailed = false
		this.closeNotified = false
		// HB-930 facet 2: a fresh connect attempt re-arms the
		// reconnect timer — close() stops it, and without this a
		// connect after close() could fail with no retry ever
		// scheduled, where the identical sequence without the
		// close() retried normally.
		this.reconnectTimer?.rearm()
		const timeoutMs = positiveMsOr(this.options.connectTimeoutMs, 30_000)
		return new Promise<void>((resolve, reject) => {
			let socket: WebSocket
			try {
				socket = new WebSocket(this.options.url, { headers: this.options.headers ?? {}, maxPayload: MAX_INBOUND_MESSAGE_BYTES })
			} catch (err) {
				// The constructor throws raw errors (e.g. SyntaxError for a
				// malformed URL); the caller only ever sees TransportError.
				this._state = 'closed'
				const error = wrapSocketError(err as Error, 'connect-failed', `connection to ${this.options.url} failed`)
				this.emitError(error)
				reject(copyTransportError(error))
				// No socket exists, so no 'close' event will ever fire for
				// this attempt: run the close notification and reconnect
				// scheduling the socket close path performs, or onClose
				// subscribers and the reconnect policy are silently
				// bypassed for this failure class (HB-572).
				this.emitClose({ reason: '', unexpected: !this.closeExpected })
				return
			}

			this.socket = socket
			let settled = false

			const fail = (error: Error) => {
				if (settled) {
					return
				}

				settled = true
				this.lastAttemptFailed = true
				if (this.socket === socket) {
					// Only the current socket may move shared state: a
					// superseded attempt timing out must not stamp
					// 'closed' over its live replacement (HB-1009).
					this.clearConnectTimer()
					this._state = 'closed'
				}

				this.emitError(error)
				reject(copyTransportError(error))
			}

			this.connectTimer = setTimeout(() => {
				try {
					socket.terminate()
				} catch {
					// already gone
				}

				fail(new TransportError('connect-timeout', `connection did not open within ${timeoutMs}ms`))
			}, timeoutMs)

			socket.on('open', () => {
				if (this.socket !== socket) {
					if (!settled) {
						// Superseded before it opened: settle this
						// attempt instead of leaving its promise to
						// the connect timeout, whose fail() would
						// then stamp state over the replacement
						// (HB-1009).
						settled = true
						reject(new TransportError('superseded', 'connection attempt was superseded before it opened'))
					}

					return
				}

				if (settled) {
					return
				}

				settled = true
				this.clearConnectTimer()
				this._state = 'open'
				this.lastActivityAt = Date.now()
				this.reconnectTimer?.reset()
				this.startKeepAlive()
				resolve()
			})
			socket.on('pong', () => {
				if (this.socket === socket) {
					this.lastActivityAt = Date.now()
				}
			})
			socket.on('message', (data: WebSocket.Data) => {
				if (this.socket !== socket) {
					return
				}

				this.lastActivityAt = Date.now()
				const bytes = toBytes(data)
				if (bytes) {
					for (const handler of [...this.dataHandlers]) {
						if (this.disposed) {
							break
						}

						// HB-1004 add. 53: each handler gets its own
						// copy — the first handler mutating the shared
						// bytes rewrote the frame for every later one
						// (the close-info copy of add. 5, for data).
						invokeHandler(handler, Buffer.from(bytes))
					}
				}
			})
			socket.on('error', (err: Error) => {
				if (!settled) {
					fail(wrapSocketError(err, 'connect-failed', `connection to ${this.options.url} failed`))
				} else if (this.socket === socket) {
					this.emitError(wrapSocketError(err, 'socket-error', `socket error on connection to ${this.options.url}`))
				}
			})
			socket.on('close', (code: number, reason: Buffer) => {
				if (!settled) {
					// close()/dispose() or a peer drop before 'open': the pending
					// connect() promise must settle, never hang. Settling is
					// local to this attempt, so it runs even when this socket
					// has already been superseded.
					fail(new TransportError('closed-before-open', 'connection closed before it opened'))
				}

				if (this.socket !== socket) {
					// A superseded socket (force-timed-out close(), dispose()):
					// its late close must never touch the current connection's
					// state, subscribers or keepalive (HB-571).
					return
				}

				this.stopKeepAlive()
				this.clearPartialFrameTimer()
				const wasOpen = this._state === 'open'
				const failedAttempt = this.lastAttemptFailed
				this.lastAttemptFailed = false
				this._state = 'closed'
				this.socket = undefined
				this.closeNotified = true
				const info: TransportCloseInfo = {
					code,
					reason: reason.toString('utf8'),
					unexpected: !this.closeExpected && (wasOpen || failedAttempt)
				}
				this.emitClose(info)
			})
		})
	}

	send(data: Uint8Array): void {
		if (this._state !== 'open' || !this.socket) {
			throw new TransportError('not-open', `cannot send while transport is ${this._state}`)
		}

		if (!(data instanceof Uint8Array)) {
			// A JS host sending a non-byte value must meet the same
			// structured boundary as every other failure here, not a
			// raw socket TypeError or a silently coerced frame
			// (HB-986).
			throw new TransportError('bad-data', 'send requires a Uint8Array')
		}

		try {
			this.socket.send(data, (err: Error | undefined) => {
				if (err) {
					this.emitError(wrapSocketError(err, 'send-failed', `send on connection to ${this.options.url} failed`))
				}
			})
		} catch (err) {
			throw wrapSocketError(err as Error, 'send-failed', `send on connection to ${this.options.url} failed`)
		}
	}

	sendTracked(data: Uint8Array): Promise<void> {
		if (this._state !== 'open' || !this.socket) {
			return Promise.reject(new TransportError('not-open', `cannot send while transport is ${this._state}`))
		}

		if (!(data instanceof Uint8Array)) {
			return Promise.reject(new TransportError('bad-data', 'sendTracked requires a Uint8Array'))
		}

		const socket = this.socket
		return new Promise<void>((resolve, reject) => {
			try {
				socket.send(data, (err: Error | undefined) => {
					if (err) {
						const error = wrapSocketError(err, 'send-failed', `send on connection to ${this.options.url} failed`)
						this.emitError(error)
						reject(copyTransportError(error))
						return
					}

					resolve()
				})
			} catch (err) {
				const error = wrapSocketError(err as Error, 'send-failed', `send on connection to ${this.options.url} failed`)
				this.emitError(error)
				reject(copyTransportError(error))
			}
		})
	}

	async close(): Promise<void> {
		this.closeExpected = true
		this.reconnectTimer?.stop()
		this.stopKeepAlive()
		this.clearPartialFrameTimer()
		this.clearConnectTimer()
		const socket = this.socket
		if (!socket) {
			if (this._state !== 'connecting' && this._state !== 'open') {
				this._state = 'closed'
			}

			return
		}

		this._state = 'closing'
		await new Promise<void>((resolve) => {
			let forceTimer: ReturnType<typeof setTimeout> | undefined
			const done = () => {
				if (forceTimer !== undefined) {
					clearTimeout(forceTimer)
					forceTimer = undefined
				}

				resolve()
			}
			socket.once('close', done)
			try {
				socket.close()
			} catch {
				done()
				return
			}

			forceTimer = setTimeout(() => {
				forceTimer = undefined
				// The peer never answered the close handshake. Unregister
				// the socket before terminating it, so its late 'close'
				// event is recognised as stale and can never run against
				// a newer connection (HB-571) — but the close itself
				// must still be notified exactly once (HB-994):
				// unregistering first used to make the socket's own
				// close handler return at the identity guard before
				// emitClose, so a failure close against a blackholed
				// peer left the owner zombie-open with no reconnect
				// signal at all. Emit a synthetic close for the socket
				// being force-closed when it is still current and its
				// real close was never notified.
				const notify = this.socket === socket && !this.closeNotified && !this.disposed
				const unexpected = !this.closeExpected || this.lastAttemptFailed
				if (this.socket === socket) {
					this.socket = undefined
					this._state = 'closed'
					this.closeNotified = true
					this.lastAttemptFailed = false
				}

				try {
					socket.terminate()
				} catch {
					// already gone
				}

				if (notify) {
					this.emitClose({ code: 1006, reason: 'close handshake timed out', unexpected })
				}

				resolve()
			}, 2000)
			forceTimer.unref?.()
		})
		if (this.socket === socket) {
			this.socket = undefined
		}

		// A close handler may have started a replacement connection
		// synchronously during emitClose (HB-1009): this continuation
		// must not stamp 'closed' over that live attempt, or a third
		// connect() would be admitted alongside it. Only settle the
		// state when this close still owns it.
		if (this.socket === undefined && this._state === 'closing') {
			this._state = 'closed'
		}
	}

	dispose(): void {
		this.disposed = true
		this.reconnectTimer?.stop()
		this.stopKeepAlive()
		this.clearPartialFrameTimer()
		this.clearConnectTimer()
		if (this.socket) {
			try {
				this.socket.terminate()
			} catch {
				// already gone
			}

			this.socket = undefined
		}

		this._state = 'closed'
		this.dataHandlers.clear()
		this.closeHandlers.clear()
		this.errorHandlers.clear()
	}

	onData(handler: Handler<Uint8Array>): () => void {
		this.requireHandler(handler)
		if (this.disposed) {
			// A handler registered on a disposed transport can never
			// fire; accepting it silently strands the subscriber
			// (HB-989), exactly like subscribing on a disposed bus.
			throw new TransportError('disposed', 'cannot subscribe on a disposed transport')
		}

		this.dataHandlers.add(handler)
		return () => this.dataHandlers.delete(handler)
	}

	onClose(handler: Handler<TransportCloseInfo>): () => void {
		this.requireHandler(handler)
		if (this.disposed) {
			// A handler registered on a disposed transport can never
			// fire; accepting it silently strands the subscriber
			// (HB-989), exactly like subscribing on a disposed bus.
			throw new TransportError('disposed', 'cannot subscribe on a disposed transport')
		}

		this.closeHandlers.add(handler)
		return () => this.closeHandlers.delete(handler)
	}

	onError(handler: Handler<Error>): () => void {
		this.requireHandler(handler)
		if (this.disposed) {
			// A handler registered on a disposed transport can never
			// fire; accepting it silently strands the subscriber
			// (HB-989), exactly like subscribing on a disposed bus.
			throw new TransportError('disposed', 'cannot subscribe on a disposed transport')
		}

		this.errorHandlers.add(handler)
		return () => this.errorHandlers.delete(handler)
	}

	/** HB-975 add. 4: a non-function handler is a dead registration; refuse it structured instead of counting it. */
	private requireHandler(handler: unknown): void {
		if (typeof handler !== 'function') {
			throw new TransportError('bad-handler', 'a transport handler must be a function')
		}
	}

	/** Number of currently registered external handlers (lifecycle assertions in tests). */
	get handlerCount(): number {
		return this.dataHandlers.size + this.closeHandlers.size + this.errorHandlers.size
	}

	/** Delay the reconnect policy would use for the next attempt (diagnostics/tests). */
	nextReconnectDelay(): number {
		return backoffDelay(this.reconnectTimer?.attempts ?? 0, this.options.reconnect || {})
	}

	/** Whether the partial-frame stall timer is currently armed (lifecycle assertions in tests). */
	get partialFrameTimeoutPending(): boolean {
		return this.partialFrameTimer !== undefined
	}

	/**
	 * Report whether the layer above currently holds an incomplete
	 * inbound frame. Framing lives above this transport, so the stall
	 * signal has to cross the boundary explicitly: while a partial
	 * frame is pending, a stall timer runs that protocol pongs cannot
	 * reset — a peer that sends part of a frame and then only answers
	 * pings otherwise updates lastActivityAt forever and the HB-527
	 * watchdog never fires, leaving the session wedged open with no
	 * completed frame (HB-527 add.1). Reporting `true` again while a
	 * timer is already armed does not extend the deadline, so a
	 * drip-feed of further partial chunks cannot evade it; reporting
	 * `false` (the frame completed or was dropped) disarms it.
	 */
	notePartialFramePending(pending: boolean): void {
		if (!pending) {
			this.clearPartialFrameTimer()
			return
		}

		if (this.disposed || this.partialFrameTimer !== undefined) {
			return
		}

		const timeoutMs = positiveMsOr(this.options.partialFrameTimeoutMs, 30_000)
		this.partialFrameTimer = setTimeout(() => {
			this.partialFrameTimer = undefined
			if (this.disposed || !this.socket) {
				return
			}

			this.emitError(
				new TransportError('partial-frame-timeout', `inbound frame was still incomplete after ${timeoutMs}ms on connection to ${this.options.url}`)
			)
			try {
				this.socket.terminate()
			} catch {
				// already gone; the close path handles the fallout
			}
		}, timeoutMs)
		this.partialFrameTimer.unref?.()
	}

	private startKeepAlive(): void {
		// Clamped to the 32-bit timer range (HB-542): an unclamped
		// keepAliveMs above MAX_TIMER_MS overflows Node's setInterval
		// to ~1ms and turns the keep-alive into a ping storm.
		const configured = this.options.keepAliveMs ?? 0
		if (!Number.isFinite(configured) || configured <= 0 || !this.socket) {
			return
		}

		// HB-542 add. 1: a fractional keepalive (0.5 ms) pinged at
		// ~1 ms while liveness compared against 1.5 ms and
		// terminated a healthy connection before its pong could
		// land; even a 1 ms floor ping-storms enough to delay pongs
		// past the 3x window. The interval floors at 50 ms, the
		// smallest cadence whose liveness window can distinguish a
		// dead peer from ordinary round-trip jitter.
		const interval = Math.min(Math.max(50, Math.round(configured)), MAX_TIMER_MS)

		this.keepAliveTimer = setInterval(() => {
			const socket = this.socket
			if (!socket) {
				return
			}

			// A peer that has produced nothing — no message, no pong —
			// for three whole ping cycles is dead, however healthy the
			// local socket object still looks. Terminate so the close
			// path reports an unexpected close and the owner runs its
			// reconnect policy, instead of pinging a corpse forever
			// (HB-527). A live peer answers every ping with a pong, so
			// its activity timestamp never ages past one interval.
			if (Date.now() - this.lastActivityAt > 3 * interval) {
				try {
					socket.terminate()
				} catch {
					// already gone; the close path handles the fallout
				}

				return
			}

			try {
				socket.ping()
			} catch {
				// the close path handles the fallout
			}
		}, interval)
	}

	private stopKeepAlive(): void {
		if (this.keepAliveTimer !== undefined) {
			clearInterval(this.keepAliveTimer)
			this.keepAliveTimer = undefined
		}
	}

	private clearPartialFrameTimer(): void {
		if (this.partialFrameTimer !== undefined) {
			clearTimeout(this.partialFrameTimer)
			this.partialFrameTimer = undefined
		}
	}

	private clearConnectTimer(): void {
		if (this.connectTimer !== undefined) {
			clearTimeout(this.connectTimer)
			this.connectTimer = undefined
		}
	}

	private emitError(error: Error): void {
		for (const handler of [...this.errorHandlers]) {
			if (this.disposed) {
				return
			}

			// HB-1004 add. 53: each handler gets its own copy, so
			// one handler rewriting the error cannot rewrite what
			// later handlers (or the rejection) observe.
			invokeHandler(handler, copyTransportError(error))
		}
	}

	/** Notify close subscribers, then engage the reconnect policy for an unexpected close. */
	private emitClose(info: TransportCloseInfo): void {
		// HB-1004 add. 5: decide unexpectedness BEFORE the handler
		// loop and hand each handler its own copy — the first handler
		// mutating the shared info object used to cancel the
		// reconnect (and rewrite what later handlers saw).
		const unexpected = info.unexpected
		for (const handler of [...this.closeHandlers]) {
			if (this.disposed) {
				return
			}

			invokeHandler(handler, { ...info, unexpected })
		}

		if (unexpected && this.reconnectTimer && !this.disposed) {
			this.reconnectTimer.schedule()
		}
	}
}

const toBytes = (data: WebSocket.Data): Uint8Array | undefined => {
	if (data instanceof Uint8Array) {
		return data
	}

	if (Array.isArray(data)) {
		return Buffer.concat(data)
	}

	if (typeof data === 'string') {
		return new TextEncoder().encode(data)
	}

	if (data instanceof ArrayBuffer) {
		return new Uint8Array(data)
	}

	return undefined
}
