"use strict";
// Bounded collections (Bagian A): every long-lived collection in the
// kernel is capped and evicts deliberately — unbounded growth is a defect
// class here, not an accident waiting to happen.
Object.defineProperty(exports, "__esModule", { value: true });
exports.BoundedMap = void 0;
const errors_js_1 = require("../kernel/errors.js");
/**
 * A Map with a hard size cap, LRU eviction, and optional TTL. Iteration
 * order is insertion order refreshed on access (standard Map semantics
 * plus delete+set on get).
 */
class BoundedMap {
    entries = new Map();
    now;
    maxEntries;
    ttlMs;
    onEvict;
    notifyingEvictions = false;
    // HB-759 addendum 2: sticky suppression, the auth-state
    // adapter pattern. The during-delivery flag alone cannot
    // stop a hook that defers its rescue write (microtask /
    // async): the write lands after delivery returns and the
    // flag has cleared, so each rescue eviction was notified
    // again and the ping-pong ran without bound. Suppression
    // therefore holds after a delivered batch until a later
    // set fits within the cap, or a set whose key was not in
    // the last delivered batch (not a rescue hop) arrives.
    evictionNoticeSuppressed = false;
    lastNotifiedEvictedKeys = new Set();
    constructor(options) {
        if (!options || typeof options !== 'object') {
            throw new errors_js_1.ConfigError('invalid-options', 'BoundedMap requires an options object', {
                received: options === null ? 'null' : typeof options
            });
        }
        // HB-1004 add. 12: read each option exactly once into a local,
        // then validate and store that local. Reading a field again
        // for the assignment let a getter that changed between reads
        // smuggle an unvalidated cap (NaN) past the constructor, so
        // eviction never ran and the collection grew without bound.
        const maxEntries = options.maxEntries;
        const ttlMs = options.ttlMs;
        const now = options.now;
        const onEvict = options.onEvict;
        if (!Number.isInteger(maxEntries) || maxEntries < 1) {
            throw new errors_js_1.ConfigError('invalid-max-entries', `BoundedMap maxEntries must be a positive integer, got ${String(maxEntries)}`, { maxEntries });
        }
        // A NaN TTL would make entries immortal (now >= NaN is always
        // false), a negative one instantly dead, and Infinity immortal;
        // all are config mistakes, not policies, so reject them here.
        if (ttlMs !== undefined && (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs < 0)) {
            throw new errors_js_1.ConfigError('invalid-ttl', `BoundedMap ttlMs must be a finite non-negative number, got ${String(ttlMs)}`, {
                ttlMs
            });
        }
        if (now !== undefined && typeof now !== 'function') {
            throw new errors_js_1.ConfigError('invalid-clock', 'BoundedMap now must be a function returning milliseconds', {
                received: typeof now
            });
        }
        if (onEvict !== undefined && typeof onEvict !== 'function') {
            throw new errors_js_1.ConfigError('invalid-eviction-hook', 'BoundedMap onEvict must be a function', {
                received: typeof onEvict
            });
        }
        // Snapshot the validated values: retaining the caller's options
        // object would let later mutation silently change the cap or TTL.
        this.maxEntries = maxEntries;
        this.ttlMs = ttlMs;
        this.now = now ?? Date.now;
        this.onEvict = onEvict;
    }
    get size() {
        this.pruneExpired();
        return this.entries.size;
    }
    get(key) {
        const entry = this.entries.get(key);
        if (!entry) {
            return undefined;
        }
        if (this.isExpired(entry)) {
            this.entries.delete(key);
            return undefined;
        }
        // refresh recency
        this.entries.delete(key);
        this.entries.set(key, entry);
        return entry.value;
    }
    set(key, value) {
        // Expired entries are dead weight: drop them before eviction so
        // the LRU victim is always a live entry, never a live entry
        // evicted while an expired one kept its slot.
        this.pruneExpired();
        const entry = { value };
        if (this.ttlMs !== undefined) {
            const now = this.readNow();
            // Fail closed on a broken clock: an entry written against a
            // non-finite reading is already expired, never immortal.
            entry.expiresAt = now === undefined ? 0 : now + this.ttlMs;
        }
        this.entries.delete(key);
        this.entries.set(key, entry);
        // Collect the victims first and notify only after the loop
        // (HB-759): calling the hook from inside the loop let a hook
        // that writes back into this map re-enter the loop recursively,
        // cascading evictions until the stack gave out — and the entry
        // this set() inserted could itself be evicted by the cascade.
        const evicted = [];
        while (this.entries.size > this.maxEntries) {
            const oldestKey = this.entries.keys().next().value;
            const oldest = this.entries.get(oldestKey);
            this.entries.delete(oldestKey);
            if (oldest) {
                evicted.push({ key: oldestKey, value: oldest.value });
            }
        }
        if (evicted.length === 0) {
            // A set that fits breaks any rescue chain.
            this.evictionNoticeSuppressed = false;
        }
        else if (this.evictionNoticeSuppressed && !this.lastNotifiedEvictedKeys.has(key)) {
            // Not a rescue hop: a rescue writes back exactly a
            // just-notified key, so this eviction is a fresh
            // event the hook must hear.
            this.evictionNoticeSuppressed = false;
        }
        this.notifyEvictions(evicted);
    }
    /**
     * Deliver capacity-eviction notifications for one completed
     * eviction loop. While delivery is in progress, evictions caused
     * by re-entrant writes from the hook are applied but not notified
     * (HB-759) — otherwise a rescue/pin hook that writes an evicted
     * entry back would ping-pong evictions without bound.
     */
    notifyEvictions(evicted) {
        if (!this.onEvict || evicted.length === 0 || this.notifyingEvictions || this.evictionNoticeSuppressed) {
            return;
        }
        this.notifyingEvictions = true;
        try {
            for (const entry of evicted) {
                try {
                    // HB-676 add. 22: an async hook is type-legal
                    // (its promise is assignable to void); ignoring
                    // the return left a rejection unhandled. Swallow
                    // a thenable's rejection like the sync throw.
                    const returned = this.onEvict(entry.key, entry.value);
                    if (returned !== null && (typeof returned === 'object' || typeof returned === 'function')) {
                        const catchFn = returned.catch;
                        if (typeof catchFn === 'function') {
                            const swallowed = catchFn.call(returned, () => undefined);
                            void swallowed;
                        }
                    }
                }
                catch {
                    // Eviction already happened; a failing hook must not
                    // break insertion or leave the map over its cap.
                }
            }
        }
        finally {
            this.notifyingEvictions = false;
            this.evictionNoticeSuppressed = true;
            this.lastNotifiedEvictedKeys = new Set(evicted.map((entry) => entry.key));
        }
    }
    has(key) {
        // Existence is a property of the entry, not of its value: a key
        // explicitly set to undefined is still present.
        const entry = this.entries.get(key);
        if (!entry) {
            return false;
        }
        if (this.isExpired(entry)) {
            this.entries.delete(key);
            return false;
        }
        // refresh recency, matching get()
        this.entries.delete(key);
        this.entries.set(key, entry);
        return true;
    }
    delete(key) {
        const entry = this.entries.get(key);
        if (!entry) {
            return false;
        }
        this.entries.delete(key);
        // An expired entry was already logically absent.
        return !this.isExpired(entry);
    }
    clear() {
        this.entries.clear();
    }
    /**
     * Sanitized clock read: the raw output of the injected clock is
     * untrusted config data, so a non-finite reading is reported as
     * undefined instead of flowing into TTL arithmetic, where NaN
     * comparisons would silently make entries immortal.
     */
    readNow() {
        // HB-676 add. 17: the constructor can only typeof-check
        // the clock — one that THROWS when called used to escape
        // set/get/has/size as a raw host error whenever a TTL was
        // active. Surface it as the structured clock error the
        // constructor already uses for a non-function clock.
        let raw;
        try {
            raw = this.now();
        }
        catch (error) {
            throw new errors_js_1.ConfigError('invalid-clock', 'BoundedMap now threw when called', {
                reason: error instanceof Error ? error.message : String(error)
            });
        }
        return Number.isFinite(raw) ? raw : undefined;
    }
    isExpired(entry) {
        if (entry.expiresAt === undefined) {
            return false;
        }
        const now = this.readNow();
        // A non-finite clock reading can never prove an entry is fresh.
        return now === undefined || now >= entry.expiresAt;
    }
    pruneExpired() {
        if (this.ttlMs === undefined) {
            return;
        }
        for (const [key, entry] of this.entries) {
            if (this.isExpired(entry)) {
                this.entries.delete(key);
            }
        }
    }
}
exports.BoundedMap = BoundedMap;
//# sourceMappingURL=bounded-map.js.map