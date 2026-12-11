// Typed internal event bus.
//
// Design constraints (AGENTS.md, Bagian A): listeners are owned by the bus
// instance, `dispose()` returns it to zero listeners, and a throwing
// listener can never break the emitter or the other listeners — failures
// are routed to the optional error hook and otherwise counted.

import { KernelError } from '../kernel/errors.js'

export type BusHandler<T> = (payload: T) => void | Promise<void>
export type BusErrorHook<Events> = (error: unknown, event: keyof Events) => void

/**
 * One subscription. The unsubscribe handle returned by `on()` removes
 * exactly this record, so a stale handle can never delete a newer
 * registration of the same handler function.
 */
interface BusRegistration {
	handler: BusHandler<never>
}

export class TypedBus<Events extends Record<string, unknown>> {
	private readonly handlers = new Map<keyof Events, Set<BusRegistration>>()
	private disposed = false
	/** Number of listener failures swallowed because no error hook was set. */
	listenerErrorCount = 0

	constructor(private readonly onListenerError?: BusErrorHook<Events>) {}

	get isDisposed(): boolean {
		return this.disposed
	}

	/** Subscribe; returns an unsubscribe function. */
	on<K extends keyof Events>(event: K, handler: BusHandler<Events[K]>): () => void {
		if (this.disposed) {
			throw new KernelError('bus/disposed', 'cannot subscribe on a disposed bus')
		}

		let set = this.handlers.get(event)
		if (!set) {
			set = new Set()
			this.handlers.set(event, set)
		}

		const registration: BusRegistration = { handler: handler as BusHandler<never> }
		set.add(registration)
		let active = true
		return () => {
			if (!active) {
				return
			}

			active = false
			set.delete(registration)
		}
	}

	off<K extends keyof Events>(event: K, handler: BusHandler<Events[K]>): void {
		const set = this.handlers.get(event)
		if (!set) {
			return
		}

		for (const registration of [...set]) {
			if (registration.handler === (handler as BusHandler<never>)) {
				set.delete(registration)
			}
		}
	}

	/**
	 * Emit to a snapshot of the current handlers; listener failures are
	 * isolated. Snapshot semantics cover unsubscribes mid-emit, but
	 * dispose() is the terminal lifecycle switch: once a handler
	 * disposes the bus, no further handler runs on it.
	 */
	emit<K extends keyof Events>(event: K, payload: Events[K]): void {
		if (this.disposed) {
			return
		}

		const set = this.handlers.get(event)
		if (!set || set.size === 0) {
			return
		}

		for (const registration of [...set]) {
			if (this.disposed) {
				return
			}
			try {
				const result: unknown = registration.handler(payload as never)
				if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
					const then = (result as { then?: unknown }).then
					if (typeof then === 'function') {
						// HB-676 addendum 37: assimilate the thenable
						// through Promise.resolve (the reportError
						// shape) — looking only for .catch orphaned
						// a thenable without one, and discarding
						// .catch's return orphaned a rejection from
						// the catch callback itself.
						void Promise.resolve(result as PromiseLike<unknown>).catch((err: unknown) => {
							// dispose() is terminal for the async path too: a
							// failure that settles after teardown is dropped,
							// never reported to a hook whose owner is gone.
							if (!this.disposed) {
								this.reportError(err, event)
							}
						})
					}
				}
			} catch (err) {
				this.reportError(err, event)
			}
		}
	}

	listenerCount<K extends keyof Events>(event?: K): number {
		if (event !== undefined) {
			return this.handlers.get(event)?.size ?? 0
		}

		let total = 0
		for (const set of this.handlers.values()) {
			total += set.size
		}

		return total
	}

	/** Remove every listener and refuse new subscriptions. Idempotent. */
	dispose(): void {
		this.handlers.clear()
		this.disposed = true
	}

	private reportError(error: unknown, event: keyof Events): void {
		if (this.onListenerError) {
			try {
				const result: unknown = this.onListenerError(error, event)
				if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
					const then = (result as { then?: unknown }).then
					if (typeof then === 'function') {
						// An async hook is legal for a void type; a late
						// rejection counts like a synchronous throw
						// instead of orphaning (HB-676 add. 25).
						void Promise.resolve(result as PromiseLike<unknown>).catch(() => {
							if (!this.disposed) {
								this.listenerErrorCount += 1
							}
						})
					}
				}
			} catch {
				this.listenerErrorCount += 1
			}
		} else {
			this.listenerErrorCount += 1
		}
	}
}
