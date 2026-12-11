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
/**
 * A Map with a hard size cap, LRU eviction, and optional TTL. Iteration
 * order is insertion order refreshed on access (standard Map semantics
 * plus delete+set on get).
 */
export declare class BoundedMap<K, V> {
    private readonly entries;
    private readonly now;
    private readonly maxEntries;
    private readonly ttlMs;
    private readonly onEvict;
    private notifyingEvictions;
    private evictionNoticeSuppressed;
    private lastNotifiedEvictedKeys;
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