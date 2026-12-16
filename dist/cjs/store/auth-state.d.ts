import { type CredsStore, type PairingWindowStore } from '../kernel/session/creds.js';
import { type SignalStore } from '../signal/signal-store.js';
/**
 * HB-676 addendum 91: one wrap for every host-backend call. A
 * backend answering with a wrong-shaped value already took the
 * structured corrupt-record verdict, but a backend method that
 * threw synchronously or rejected with a plain Error escaped
 * load/save raw — a host branching on structured codes received
 * an unclassifiable Error indistinguishable from a programming
 * bug. KernelErrors pass through untouched (the backend's own
 * structured verdict); anything else becomes
 * `auth-state/backend-failed` carrying a sanitized reason. The
 * invoke thunk keeps a synchronous throw inside the wrap, and
 * adoptThenable keeps the HB-676 addenda 58/65/72 thenable
 * settlement.
 */
/** HB-1043 addendum 12: default bound on one host-backend call. Mirrors the file-lock deadline — a legitimate backend call (a lock wait, a large file rewrite) settles well inside it, and a host with slower storage raises it through backendTimeoutMs. */
export declare const DEFAULT_BACKEND_TIMEOUT_MS = 60000;
/** HB-725 addendum 9: one bounded trim listing from a backend that can count past its own enumeration cap. */
export interface TrimKeyListing {
    keys: string[];
    acceptedTotal: number;
    truncated: boolean;
}
/**
 * The one persistence contract every backend implements. Keys and
 * values are strings; byte material is base64 inside JSON records
 * built by the adapter, never by backends. `list` returns every FULL
 * key starting with `prefix` (order unspecified). `dispose`, when
 * present, closes the backend's own resources.
 */
export interface AuthKeyValueStore {
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
    list(prefix: string): Promise<string[]>;
    /**
     * HB-725 addendum 9: optional bounded trim listing.
     * `list` refuses past the enumeration cap, which left
     * the adapter's cap trim dead on every backend whose
     * own list enforces that cap (SQL/Mongo/Redis): the
     * bounded trim snapshot never received a list to
     * bound. A backend implementing this walks its native
     * enumeration under the trim walk bound instead,
     * counting every key `accept` admits and collecting
     * at most the enumeration cap of them; `truncated`
     * reports a walk or collection cut short. Backends
     * without it keep the list() path.
     */
    listForTrim?(prefix: string, accept: (key: string) => boolean): Promise<TrimKeyListing>;
    dispose?: () => void;
}
/** In-tree in-memory AuthKeyValueStore: the reference backend and the one tests diff the others against. */
export declare class MemoryAuthKeyValueStore implements AuthKeyValueStore {
    private readonly entries;
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
    list(prefix: string): Promise<string[]>;
}
/** Which signal collection an adapter capacity eviction came from (mirrors the in-memory store's kinds). */
export type AuthStoreEvictionKind = 'preKey' | 'signedPreKey' | 'session' | 'peerIdentity' | 'senderKey';
export interface AuthStoreEviction {
    kind: AuthStoreEvictionKind;
    /** The evicted record's inner key (without the namespace prefix). Key material itself is never reported. */
    key: string;
}
export interface AuthStateOptions {
    /**
     * Isolation prefix inside the shared store. Two auth states with
     * different namespaces on one backend never see each other's
     * records. Charset is restricted so the prefix can never collide
     * with the adapter's own `:` separator or a backend glob pattern.
     */
    namespace?: string;
    /**
     * Called once per capacity eviction, after the entry is removed —
     * the same surfacing the in-memory signal store offers (HB-725):
     * without it an adapter eviction was silent and a host only
     * discovered a lost session or pre-key on a later failure. A
     * throwing hook is swallowed: eviction bookkeeping never breaks
     * a save.
     *
     * Notifications for one save are delivered after that save's
     * eviction deletions complete, and evictions caused by the hook's
     * own re-entrant saves are counted in `evictionCounts()` but not
     * themselves notified (HB-759) — a hook that writes an evicted
     * record back cannot cascade evictions without bound. Notification
     * resumes once a later save fits within its collection's cap.
     */
    onEvict?: (eviction: AuthStoreEviction) => void;
    /**
     * Bound on one host-backend call in ms (HB-1043 addendum 12):
     * a backend call that never settles fails structured at the
     * bound instead of parking its load/save forever. Default
     * 60_000.
     */
    backendTimeoutMs?: number;
}
export interface AuthState {
    credsStore: CredsStore & PairingWindowStore;
    signalStore: SignalStore;
    /** The underlying key/value backend, for hosts that need raw access or diagnostics. */
    store: AuthKeyValueStore;
    namespace: string;
    /** Capacity evictions so far, per collection kind — a read-only snapshot for hosts that poll instead of registering `onEvict`. */
    evictionCounts(): Record<AuthStoreEvictionKind, number>;
    /**
     * Deletes every record in this namespace (creds, pairing window
     * and all signal keys). Other namespaces are untouched.
     * Instances built over the SAME backend object and namespace in
     * this process share their serialization chains and clear epoch
     * (HB-1014 addendum 3), so a sibling instance's in-flight save
     * cannot resurrect records after this clear resolves. Separate
     * backend objects (or processes) over one database are NOT
     * coordinated: run one instance per namespace there.
     */
    clearAll(): Promise<void>;
    /**
     * Closes this auth state. Later operations fail with
     * `auth-state/closed`. A backend the host supplied through
     * `makeAuthStateFromStore` is NOT disposed — the host owns it and
     * may share it with sibling namespaces (HB-756); only a backend a
     * `use*AuthState` factory created itself is disposed with its
     * auth state.
     */
    dispose(): void;
}
/**
 * Build an auth state over a host-supplied backend. The backend
 * stays the host's property: `dispose()` on the returned auth state
 * closes the auth state only, never the backend (HB-756).
 */
export declare const makeAuthStateFromStore: (store: AuthKeyValueStore, options?: AuthStateOptions) => AuthState;
export interface SingleFileKeyValueStoreOptions {
    /**
     * HB-755 add. 3: overall deadline in ms for acquiring the file
     * lock. When the deadline passes without the lock, the write
     * rejects with `auth-state/lock-timeout` instead of waiting
     * forever. Default 60_000.
     */
    fileLockTimeoutMs?: number;
}
export declare class SingleFileKeyValueStore implements AuthKeyValueStore {
    private readonly path;
    private cache;
    private loading;
    private fileStamp;
    private stampKnown;
    private tail;
    /** HB-1059 addendum 5: queued + running writes on the tail chain (see enqueueWrite). */
    private writeDepth;
    private writeCounter;
    private readonly instanceId;
    private closed;
    /** HB-631 addendum 23: wakes a lock-retry sleep at dispose so the wait refuses closed at once instead of parking on its timer past teardown. */
    private lockRetryWake;
    /** HB-755 add. 3: overall deadline for acquiring the file lock (see FILE_LOCK_TIMEOUT_MS). */
    private readonly fileLockTimeoutMs;
    constructor(path: string, options?: SingleFileKeyValueStoreOptions);
    private assertOpen;
    /**
     * Stat the backing file: a FileStamp when it exists, null when it
     * does not, undefined when stat itself failed — in which case the
     * caller keeps trusting the cache rather than failing the
     * operation on a stat error the read/write paths would not hit.
     */
    private statStamp;
    /** Record the backing file's current stamp; an unstat-able file disables freshness checks instead of failing loads. */
    private refreshStamp;
    /**
     * HB-2026-1112-14 add. 3: sweep temp files orphaned by crashed
     * writes. A temp is removed ONLY when its writer pid is dead
     * AND its mtime is older than TEMP_STALE_MS — the AND rule can
     * never delete a live writer's temp (add. 2's indiscriminate
     * sweep broke a live writer's rename). Best-effort and never
     * throwing: a missing directory or a failed stat/unlink must not
     * fail the load that triggered the sweep.
     */
    private sweepStaleTemps;
    private loadMap;
    /**
     * Serialized persist-then-commit (HB-626). Each queued write
     * snapshots the last COMMITTED map, applies its mutation to the
     * snapshot, persists that snapshot, and only then swaps it in as
     * the live cache. Mutating the live cache before the persist (the
     * old shape) left `get()` returning values that were never on
     * disk after a failed write; now a failed persist rejects the
     * caller and the cache keeps exactly the state the disk holds.
     * Building the snapshot inside the queued run (not at call time)
     * keeps concurrent writers from snapshotting the same base and
     * losing each other's changes.
     */
    /**
     * Cross-instance write lock (HB-755 addendum 1): the per-instance
     * `tail` chain serializes one instance's writes, but the
     * load-snapshot → write-temp → rename sequence must also be
     * atomic against OTHER instances on the same path — a stamp
     * re-check just before the rename cannot close the race, because
     * two writers in one process proceed in lockstep and can both sit
     * between the check and the rename, the later rename clobbering
     * the earlier one. So the whole persist runs under an advisory
     * lock file claimed atomically with O_EXCL create; the lock is
     * the file's existence, released by unlink in a finally on every
     * exit path. A lock older than FILE_LOCK_STALE_MS is stolen (see
     * the constant). The retry timer is owned by this awaited
     * operation and always fires before it settles.
     * HB-755 add. 3: the loop used to have no deadline — a lock
     * whose mtime sits in the future was never stolen (its age stays
     * negative forever), so a writer waited forever. A future mtime
     * beyond FILE_LOCK_FUTURE_TOLERANCE_MS is now stolen like a stale
     * one, and the wait is bounded by fileLockTimeoutMs: when the
     * deadline passes the write rejects with `auth-state/lock-timeout`
     * instead of hanging.
     */
    private acquireFileLock;
    private enqueueWrite;
    private persistWrite;
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
    list(prefix: string): Promise<string[]>;
    dispose(): void;
}
/**
 * Options for the single-file auth-state factory. Extends the
 * shared auth-state options with the store option this factory
 * owns: the file-lock deadline. The other factories build
 * different store types and do not take this option, and a
 * host-supplied store (makeAuthStateFromStore) is configured by
 * its owner directly — only this factory ever builds a
 * SingleFileKeyValueStore.
 */
export interface SingleFileAuthStateOptions extends AuthStateOptions {
    /**
     * HB-755 addendum 4: overall deadline in ms for acquiring
     * the file lock. The store has carried fileLockTimeoutMs
     * since HB-755 addendum 3, but the factory never forwarded
     * it, so a host using the recorded-name factory could not
     * shorten or lengthen the 60 s default wait on a stuck lock
     * (a CLI that must fail fast, for example). Default 60_000
     * (the store default); a non-finite or non-positive value
     * falls back to the default, like a direct construction.
     */
    fileLockTimeoutMs?: number;
}
export declare const useSingleFileAuthState: (path: string, options?: SingleFileAuthStateOptions) => AuthState;
/**
 * Minimal SQL client the host injects for the SQL backends. The host
 * adapts its own driver to these two methods; `query` must return rows
 * as `{k, v}` objects (alias the columns that way — the backend's SQL
 * already does). No driver is a dependency of this package.
 */
export interface SqlAuthClient {
    execute(sql: string, params: readonly unknown[]): Promise<void>;
    query(sql: string, params: readonly unknown[]): Promise<ReadonlyArray<{
        k: string;
        v: string;
    }>>;
}
export interface SqlAuthStateOptions extends AuthStateOptions {
    /** Table name; a plain SQL identifier, validated strictly because it is interpolated. */
    table?: string;
}
type SqlDialect = 'sqlite' | 'mysql' | 'postgres';
export declare class SqlKeyValueStore implements AuthKeyValueStore {
    private readonly client;
    private readonly dialect;
    private readonly table;
    private ready;
    /**
     * HB-1043 addendum 24: wait for every SQL write
     * issued so far to really settle. The auth-state
     * adapter drains this through its write funnel so a
     * write that lost its timeout race lands before the
     * next write on its chain, never behind it.
     */
    drainBackendWrites(): Promise<void>;
    constructor(client: SqlAuthClient, dialect: SqlDialect, table?: string, backendTimeoutMs?: number);
    private placeholder;
    private checkDialectKey;
    private ensureTable;
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
    list(prefix: string): Promise<string[]>;
    /**
     * HB-725 addendum 9: the trim listing. The list()
     * enumeration cap refused at 50.001 prefix keys, so
     * the adapter trim never ran on this backend past
     * that flood. This walk takes the trim bound
     * instead: it counts every accepted key, collects
     * at most the enumeration cap of them, and reports
     * truncation rather than refusing — the trim then
     * converges across saves.
     */
    listForTrim(prefix: string, accept: (key: string) => boolean): Promise<TrimKeyListing>;
}
export declare const useSqliteAuthState: (client: SqlAuthClient, options?: SqlAuthStateOptions) => AuthState;
export declare const useMysqlAuthState: (client: SqlAuthClient, options?: SqlAuthStateOptions) => AuthState;
export declare const usePostgresAuthState: (client: SqlAuthClient, options?: SqlAuthStateOptions) => AuthState;
export interface MongoAuthDocument {
    _id: string;
    value: string;
}
/**
 * Minimal collection surface the host injects for the mongo backend:
 * exactly the four operations the backend performs, shaped like the
 * driver's own collection API so adaptation is a pass-through.
 */
export interface MongoAuthCollection {
    findOne(filter: {
        _id: string;
    }): Promise<MongoAuthDocument | null>;
    updateOne(filter: {
        _id: string;
    }, update: {
        $set: {
            value: string;
        };
    }, options: {
        upsert: boolean;
    }): Promise<unknown>;
    deleteOne(filter: {
        _id: string;
    }): Promise<unknown>;
    /**
     * HB-982 addendum 36: the list path passes a prefix filter
     * and an {_id: 1} projection so the driver never
     * materialises stored values for a key listing. The
     * options parameter is optional — an adapter written
     * against the one-argument shape keeps working (it simply
     * returns whole documents, whose values the list path
     * ignores as before).
     * HB-982 addendum 144: the options also carry a limit
     * (the walk bound plus one) so a conforming driver
     * bounds the materialisation in the query; a cursor
     * that can step document by document (next/close, the
     * real driver's shape) is iterated instead of
     * toArray'd, and the walk stops at the same bound.
     */
    find(filter: Record<string, unknown>, options?: {
        projection?: {
            _id: 1;
        };
        limit?: number;
    }): {
        toArray(): Promise<MongoAuthDocument[]>;
        next?(): Promise<MongoAuthDocument | null>;
        close?(): Promise<void> | void;
    };
}
export declare class MongoKeyValueStore implements AuthKeyValueStore {
    private readonly findOne;
    private readonly updateOne;
    private readonly deleteOne;
    private readonly find;
    private readonly backendTimeoutMs;
    constructor(collection: MongoAuthCollection, backendTimeoutMs?: number);
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
    list(prefix: string): Promise<string[]>;
    /**
     * HB-725 addendum 9: the trim listing (see the SQL
     * backend) — the cursor walk under the trim bound,
     * counting accepted ids past the enumeration cap.
     */
    listForTrim(prefix: string, accept: (key: string) => boolean): Promise<TrimKeyListing>;
}
export declare const useMongoAuthState: (collection: MongoAuthCollection, options?: AuthStateOptions) => AuthState;
/** Minimal redis client the host injects: the commands the backend performs. */
export interface RedisAuthClient {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<unknown>;
    del(key: string): Promise<unknown>;
    keys(pattern: string): Promise<string[]>;
    /**
     * HB-982 addendum 110: optional cursor walk for list().
     * KEYS scans the server's whole keyspace synchronously and
     * blocks its single thread for the duration — and list()
     * runs after every collection save (enforceCap), so the
     * blocking scan rode the hottest path. When the host
     * supplies scan, list() walks it instead: call with the
     * cursor from the previous answer ('0' starts and ends
     * the walk), the same MATCH pattern keys() would take,
     * and a COUNT hint; answer [nextCursor, keys]. The
     * { cursor, keys } object form is accepted too. Clients
     * without scan keep the keys() path unchanged.
     */
    scan?(cursor: string, pattern: string, count: number): Promise<readonly [string, readonly string[]]>;
}
export interface RedisAuthStateOptions extends AuthStateOptions {
    /** Prefix prepended to every redis key, before the namespace. Default `auth:`. No glob characters. */
    keyPrefix?: string;
}
export declare class RedisKeyValueStore implements AuthKeyValueStore {
    private readonly getCommand;
    private readonly setCommand;
    private readonly delCommand;
    private readonly keysCommand;
    private readonly scanCommand;
    private readonly keyPrefix;
    constructor(client: RedisAuthClient, keyPrefix?: string, backendTimeoutMs?: number);
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
    list(prefix: string): Promise<string[]>;
    /**
     * HB-725 addendum 9: the trim listing (see the SQL
     * backend) — the SCAN/KEYS walk under the trim
     * bound, counting accepted keys past the
     * enumeration cap instead of refusing at it. The
     * accept predicate and the returned keys speak the
     * adapter's key form (this store's prefix stripped).
     */
    listForTrim(prefix: string, accept: (key: string) => boolean): Promise<TrimKeyListing>;
    /** HB-982 addendum 110: the SCAN cursor walk behind list() — see there. */
    private scanKeys;
}
export declare const useRedisAuthState: (client: RedisAuthClient, options?: RedisAuthStateOptions) => AuthState;
export {};
//# sourceMappingURL=auth-state.d.ts.map