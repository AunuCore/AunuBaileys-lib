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
    constructor(options: BoundedMapOptions<K, V>);
    get size(): number;
    get(key: K): V | undefined;
    set(key: K, value: V): void;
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