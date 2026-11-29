// Typed internal event bus.
//
// Design constraints (AGENTS.md, Bagian A): listeners are owned by the bus
// instance, `dispose()` returns it to zero listeners, and a throwing
// listener can never break the emitter or the other listeners — failures
// are routed to the optional error hook and otherwise counted.

import { KernelError } from '../kernel/errors.js'

export type BusHandler<T> = (payload: T) => void | Promise<void>
export type BusErrorHook<Events> = (error: unknown, event: keyof Events) => void

export class TypedBus<Events extends Record<string, unknown>> {
	private readonly handlers = new Map<keyof Events, Set<BusHandler<never>>>()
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

		set.add(handler as BusHandler<never>)
		return () => this.off(event, handler)
	}

	off<K extends keyof Events>(event: K, handler: BusHandler<Events[K]>): void {
		this.handlers.get(event)?.delete(handler as BusHandler<never>)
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

		for (const handler of [...set]) {
			if (this.disposed) {
				return
			}
			try {
				const result = handler(payload as never)
				if (result && typeof (result as Promise<void>).catch === 'function') {
					;(result as Promise<void>).catch((err: unknown) => this.reportError(err, event))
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
				this.onListenerError(error, event)
			} catch {
				this.listenerErrorCount += 1
			}
		} else {
			this.listenerErrorCount += 1
		}
	}
}
