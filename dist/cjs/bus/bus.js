"use strict";
// Typed internal event bus.
//
// Design constraints (AGENTS.md, Bagian A): listeners are owned by the bus
// instance, `dispose()` returns it to zero listeners, and a throwing
// listener can never break the emitter or the other listeners — failures
// are routed to the optional error hook and otherwise counted.
Object.defineProperty(exports, "__esModule", { value: true });
exports.TypedBus = void 0;
const errors_js_1 = require("../kernel/errors.js");
class TypedBus {
    onListenerError;
    handlers = new Map();
    disposed = false;
    /** Number of listener failures swallowed because no error hook was set. */
    listenerErrorCount = 0;
    constructor(onListenerError) {
        this.onListenerError = onListenerError;
    }
    get isDisposed() {
        return this.disposed;
    }
    /** Subscribe; returns an unsubscribe function. */
    on(event, handler) {
        if (this.disposed) {
            throw new errors_js_1.KernelError('bus/disposed', 'cannot subscribe on a disposed bus');
        }
        let set = this.handlers.get(event);
        if (!set) {
            set = new Set();
            this.handlers.set(event, set);
        }
        const registration = { handler: handler };
        set.add(registration);
        let active = true;
        return () => {
            if (!active) {
                return;
            }
            active = false;
            set.delete(registration);
        };
    }
    off(event, handler) {
        const set = this.handlers.get(event);
        if (!set) {
            return;
        }
        for (const registration of [...set]) {
            if (registration.handler === handler) {
                set.delete(registration);
            }
        }
    }
    /**
     * Emit to a snapshot of the current handlers; listener failures are
     * isolated. Snapshot semantics cover unsubscribes mid-emit, but
     * dispose() is the terminal lifecycle switch: once a handler
     * disposes the bus, no further handler runs on it.
     */
    emit(event, payload) {
        if (this.disposed) {
            return;
        }
        const set = this.handlers.get(event);
        if (!set || set.size === 0) {
            return;
        }
        for (const registration of [...set]) {
            if (this.disposed) {
                return;
            }
            try {
                const result = registration.handler(payload);
                if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
                    const then = result.then;
                    if (typeof then === 'function') {
                        // HB-676 addendum 37: assimilate the thenable
                        // through Promise.resolve (the reportError
                        // shape) — looking only for .catch orphaned
                        // a thenable without one, and discarding
                        // .catch's return orphaned a rejection from
                        // the catch callback itself.
                        void Promise.resolve(result).catch((err) => {
                            // dispose() is terminal for the async path too: a
                            // failure that settles after teardown is dropped,
                            // never reported to a hook whose owner is gone.
                            if (!this.disposed) {
                                this.reportError(err, event);
                            }
                        });
                    }
                }
            }
            catch (err) {
                this.reportError(err, event);
            }
        }
    }
    listenerCount(event) {
        if (event !== undefined) {
            return this.handlers.get(event)?.size ?? 0;
        }
        let total = 0;
        for (const set of this.handlers.values()) {
            total += set.size;
        }
        return total;
    }
    /** Remove every listener and refuse new subscriptions. Idempotent. */
    dispose() {
        this.handlers.clear();
        this.disposed = true;
    }
    reportError(error, event) {
        if (this.onListenerError) {
            try {
                const result = this.onListenerError(error, event);
                if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
                    const then = result.then;
                    if (typeof then === 'function') {
                        // An async hook is legal for a void type; a late
                        // rejection counts like a synchronous throw
                        // instead of orphaning (HB-676 add. 25).
                        void Promise.resolve(result).catch(() => {
                            if (!this.disposed) {
                                this.listenerErrorCount += 1;
                            }
                        });
                    }
                }
            }
            catch {
                this.listenerErrorCount += 1;
            }
        }
        else {
            this.listenerErrorCount += 1;
        }
    }
}
exports.TypedBus = TypedBus;
//# sourceMappingURL=bus.js.map