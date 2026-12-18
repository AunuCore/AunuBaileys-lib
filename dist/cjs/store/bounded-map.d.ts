export interface BoundedMapOptions<K, V> {
    /** Maximum live entries; inserting beyond this evicts least-recently-used entries. */
    maxEntries: number;
    /** Optional per-entry time-to-live in milliseconds. */
    ttlMs?: number;
    /** Clock override for tests. */
    now?: () => number;
    /**
     * Called with each entry evicted for capacity when a new entry is
     * inserted — never for explicit deletes, TTL expiry, or clear().
     * The entry is already removed when the hook runs, so the hook may
     * safely interact with the map. A throwing hook is ignored: eviction
     * bookkeeping must never break insertion.
     *
     * Notifications are delivered AFTER the eviction loop of the
     * triggering insert completes, never from inside it, and evictions
     * caused by re-entrant writes the hook itself makes are NOT
     * notified (HB-759): a hook that writes an evicted entry back used
     * to re-enter the loop mid-flight and cascade through thousands of
     * recursive evictions, losing the entry that was just inserted.
     */
    onEvict?: (key: K, value: V) => void;
}
export declare class BoundedMap<K, V> {
    private readonly entries;
    private readonly now;
    private readonly maxEntries;
    private readonly ttlMs;
    private readonly onEvict;
    private notifyingEvictions;
    private evictionNoticeSuppressed;
    private lastNotifiedEvicted;
    private rescueWindowGeneration;
    private rescueWindowOpen;
    private chainNotifiedPairs;
    private suppressionGeneration;
    private earliestExpiry;
    constructor(options: BoundedMapOptions<K, V>);
    get size(): number;
    get(key: K): V | undefined;
    set(key: K, value: V): void;
    /**
     * Deliver capacity-eviction notifications for one completed
     * eviction loop. While delivery is in progress, evictions caused
     * by re-entrant writes from the hook are applied but not notified
     * (HB-759) — otherwise a rescue/pin hook that writes an evicted
     * entry back would ping-pong evictions without bound.
     */
    private notifyEvictions;
    /**
     * HB-759 addendum 3: whether a set landing while suppression
     * holds is the hook rescuing an entry it was just told about.
     * A rescue writes back the identical value that was evicted;
     * a set carrying any other value under a freed key is genuine
     * reuse by the map's owner, and the victim it displaces must
     * be notified like any other eviction. Sets made during
     * delivery itself never reach this check — the
     * notifyingEvictions guard in notifyEvictions already owns
     * those.
     */
    private isRescueHop;
    /** Whether a value carries identity a write-back can prove (HB-759 addendum 7): objects and functions do; primitives and null do not. */
    private isIdentityValue;
    /** A primitive set matching the notified batch outside the rescue window: fresh, but rescue-shaped (HB-759 addendum 7). */
    private isPrimitiveRescueShape;
    has(key: K): boolean;
    delete(key: K): boolean;
    clear(): void;
    /**
     * Sanitized clock read: the raw output of the injected clock is
     * untrusted config data, so a non-finite reading is reported as
     * undefined instead of flowing into TTL arithmetic, where NaN
     * comparisons would silently make entries immortal.
     */
    private readNow;
    private isExpired;
    private pruneExpired;
}
//# sourceMappingURL=bounded-map.d.ts.map