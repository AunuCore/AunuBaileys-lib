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
const thenable_js_1 = require("../kernel/thenable.js");
/**
 * HB-795 addendum 64: ceilings on the listener registry —
 * distinct events, and registrations per event. The registry
 * is host-driven and dispose() returns it to zero, but
 * invariant A bounds every collection during its life, not
 * only at teardown: 5,000 distinct events used to register
 * without a refusal. A repeat subscription of a registered
 * handler (refcounted, addendum 39) is not a new
 * registration and stays legal at the caps.
 */
const MAX_BUS_EVENTS = 1_024;
const MAX_BUS_HANDLERS_PER_EVENT = 256;
/** fix2042 (HB-795 addendum 144): byte cap on one event name — the count caps alone let 1,024 megabyte-long names ride as Map keys for the bus's life; in-tree names are far shorter. */
const MAX_BUS_EVENT_NAME_LENGTH = 256;
/**
 * HB-1004 addendum 215: `typeof` alone answers 'function' for a
 * revoked callable Proxy, yet every call on it throws — the
 * verdict accepted a dead listener/hook as live, exactly what
 * HB-975 addendum 11 refuses. A function that cannot answer
 * its own prototype is not callable in any usable sense, so
 * the liveness probe runs beside the typeof verdict: revoked
 * (and otherwise unprobeable) callables take the same
 * structured refusal as non-functions, while a live Proxy
 * wrapping a function passes.
 */
const isLiveFunction = (value) => {
    if (typeof value !== 'function') {
        return false;
    }
    try {
        Object.getPrototypeOf(value);
        return true;
    }
    catch {
        return false;
    }
};
// fix2390 (HB-975 addendum 116): a lawful hook or handler
// carrying a definitive refusal field — acknowledged ===
// false, or a non-empty error/errors field — beside its
// callable material declared itself failed, yet was
// accepted and really called (the batch 3.1.4 judgement,
// extended to the core bus). Only those definitive fields
// judge; an empty error (undefined/null/false/''/0/[])
// states nothing, and a throwing getter proves nothing.
const hasDefinitiveFields = (value) => {
    if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
        return false;
    }
    try {
        const record = value;
        if (record['acknowledged'] === false) {
            return true;
        }
        const errors = record['errors'];
        if (Array.isArray(errors) ? errors.length > 0 : errors !== undefined && errors !== null && errors !== false && errors !== 0 && errors !== '') {
            return true;
        }
        const error = record['error'];
        return error !== undefined && error !== null && error !== false && error !== 0 && error !== '' && !(Array.isArray(error) && error.length === 0);
    }
    catch {
        return false;
    }
};
class TypedBus {
    onListenerError;
    handlers = new Map();
    disposed = false;
    /** Number of listener failures swallowed because no error hook was set. */
    listenerErrorCount = 0;
    constructor(onListenerError) {
        this.onListenerError = onListenerError;
        // HB-975 addendum 11: a non-function error hook used to
        // be accepted silently and every listener failure then
        // vanished into a dead hook. Refuse it at construction,
        // like the other host hooks in this tree. HB-1004
        // addendum 215: the verdict probes liveness too — a
        // revoked callable Proxy is a dead hook wearing a
        // function's typeof.
        if (onListenerError !== undefined && (!isLiveFunction(onListenerError) || hasDefinitiveFields(onListenerError))) {
            throw new errors_js_1.KernelError('bus/invalid-argument', 'TypedBus onListenerError must be a function when supplied', {
                received: onListenerError === null ? 'null' : typeof onListenerError
            });
        }
    }
    /**
     * HB-975 addendum 62: the event-shape half of the
     * registration verdict, shared by emit/listenerCount — an
     * invalid event name at emit time (a typo'd or null event
     * from a JS host) used to vanish silently, and
     * listenerCount(null) answered 0 as if the name were real.
     */
    assertEvent(event) {
        // fix2042 (HB-795 addendum 144): an overlong name is
        // refused here, at every entry point assertEvent guards.
        if (typeof event !== 'string' || event.length === 0 || event.length > MAX_BUS_EVENT_NAME_LENGTH) {
            throw new errors_js_1.KernelError('bus/invalid-argument', 'TypedBus event must be a non-empty string within the length cap', {
                received: event === null ? 'null' : typeof event
            });
        }
    }
    /** HB-975 addendum 11: an event name is a non-empty string and a handler is a function — anything else registered a dead listener that listenerCount reported as live. HB-1004 addendum 215: the handler verdict probes liveness — a revoked callable Proxy registered as a listener that never ran while listenerCount reported it live. */
    assertRegistration(event, handler) {
        this.assertEvent(event);
        if (!isLiveFunction(handler) || hasDefinitiveFields(handler)) {
            throw new errors_js_1.KernelError('bus/invalid-argument', 'TypedBus handler must be a function', {
                received: handler === null ? 'null' : typeof handler
            });
        }
    }
    get isDisposed() {
        return this.disposed;
    }
    /** Subscribe; returns an unsubscribe function. */
    on(event, handler) {
        if (this.disposed) {
            throw new errors_js_1.KernelError('bus/disposed', 'cannot subscribe on a disposed bus');
        }
        this.assertRegistration(event, handler);
        let set = this.handlers.get(event);
        if (!set) {
            if (this.handlers.size >= MAX_BUS_EVENTS) {
                throw new errors_js_1.KernelError('bus/listener-limit', 'TypedBus event registry is at its cap');
            }
            set = new Set();
            this.handlers.set(event, set);
        }
        // HB-795 add. 11: the same handler subscribed twice to
        // one event ran twice per emit — the Set keyed fresh
        // registration objects, not handlers, unlike the
        // Set<handler> registries elsewhere in the tree. One
        // (event, handler) pair is one registration; a repeat
        // subscription returns a handle on the existing record.
        // HB-795 addendum 39: each handle on the shared record
        // holds one reference — the first owner's unsubscribe
        // used to delete the record under the second owner,
        // whose subscription then died without a signal. The
        // record leaves the set only when its refcount reaches
        // zero; a spent handle's decrement lands on its own
        // record, so it can never delete a newer registration.
        let registration;
        for (const existing of set) {
            if (existing.handler === handler) {
                registration = existing;
                break;
            }
        }
        if (!registration) {
            if (set.size >= MAX_BUS_HANDLERS_PER_EVENT) {
                throw new errors_js_1.KernelError('bus/listener-limit', 'TypedBus handler registry for this event is at its cap');
            }
            registration = { handler: handler, refs: 0 };
            set.add(registration);
        }
        registration.refs += 1;
        let active = true;
        return () => {
            if (!active) {
                return;
            }
            active = false;
            registration.refs -= 1;
            if (registration.refs > 0) {
                return;
            }
            set.delete(registration);
            // HB-975 addendum 11: an emptied set leaves the map
            // too — a stale empty entry per event ever touched
            // accumulated without bound. HB-795 addendum 39:
            // the map entry leaves only while it still names
            // this set — a spent handle settling after off()
            // and a fresh subscription used to delete the
            // newer registration's entry along with its own.
            if (set.size === 0 && this.handlers.get(event) === set) {
                this.handlers.delete(event);
            }
        };
    }
    off(event, handler) {
        this.assertRegistration(event, handler);
        const set = this.handlers.get(event);
        if (!set) {
            return;
        }
        // HB-795 addendum 50: off() removes ONE subscription
        // instance, like removeListener — the shared record's
        // refcount (addendum 39) drops by one and the record
        // leaves only at zero. Deleting the record outright
        // killed the second owner's live subscription, whose
        // handle had never unsubscribed.
        for (const registration of [...set]) {
            if (registration.handler === handler) {
                registration.refs -= 1;
                if (registration.refs <= 0) {
                    set.delete(registration);
                }
            }
        }
        if (set.size === 0 && this.handlers.get(event) === set) {
            this.handlers.delete(event);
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
        // HB-975 addendum 62: emit is where a mistyped event
        // name is most likely — refuse it with the registration
        // verdict instead of dropping the event in silence.
        this.assertEvent(event);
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
                    // HB-676 addendum 37: assimilate the thenable
                    // through Promise.resolve (the reportError
                    // shape) — looking only for .catch orphaned
                    // a thenable without one, and discarding
                    // .catch's return orphaned a rejection from
                    // the catch callback itself.
                    // HB-676 addenda 68/73: adopt instead of
                    // assimilating so a then() returning a
                    // rejected promise cannot orphan it.
                    // HB-676 addendum 88: adopt directly, with no
                    // pre-read of `then` at this call site — the
                    // pre-read consumed a flipping getter's one
                    // rejecting answer and the helper's own read
                    // then saw a non-thenable, so the rejection
                    // vanished silently. The helper's single
                    // read is the only read.
                    void (0, thenable_js_1.adoptThenable)(result).then(undefined, (err) => {
                        // dispose() is terminal for the async path too: a
                        // failure that settles after teardown is dropped,
                        // never reported to a hook whose owner is gone.
                        if (!this.disposed) {
                            this.reportError(err, event);
                        }
                    });
                }
            }
            catch (err) {
                this.reportError(err, event);
            }
        }
    }
    listenerCount(event) {
        if (event !== undefined) {
            // HB-975 addendum 62: a supplied event name takes
            // the same shape verdict as registration — only an
            // absent argument means "count everything".
            this.assertEvent(event);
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
        // HB-631 addendum 8: dispose() is terminal for the
        // synchronous path too — a handler that disposes the
        // bus and then throws used to reach the error hook
        // through emit's catch, the exact post-teardown
        // delivery the async path above drops. The gate sits
        // at the head so every synchronous report route
        // (catch, and any future caller) honours it, and the
        // failure count follows the async rule: a failure
        // settling after teardown is dropped, never counted.
        if (this.disposed) {
            return;
        }
        if (this.onListenerError) {
            try {
                const result = this.onListenerError(error, event);
                if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
                    // An async hook is legal for a void type; a late
                    // rejection counts like a synchronous throw
                    // instead of orphaning (HB-676 add. 25).
                    // HB-676 addendum 88: no pre-read of `then`
                    // here either (see emit) — the helper's
                    // single read is the only read.
                    void (0, thenable_js_1.adoptThenable)(result).then(undefined, () => {
                        if (!this.disposed) {
                            this.listenerErrorCount += 1;
                        }
                    });
                }
            }
            catch {
                // HB-631 addendum 8: the count follows the
                // async rule — a hook that disposed the bus
                // before throwing settled after teardown.
                if (!this.disposed) {
                    this.listenerErrorCount += 1;
                }
            }
        }
        else {
            this.listenerErrorCount += 1;
        }
    }
}
exports.TypedBus = TypedBus;
//# sourceMappingURL=bus.js.map