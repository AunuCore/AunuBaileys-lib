import { type CredsStore, type PairingWindowStore } from '../kernel/session/creds.js';
import type { SignalStore } from '../signal/signal-store.js';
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
     */
    onEvict?: (eviction: AuthStoreEviction) => void;
}
export interface AuthState {
    credsStore: CredsStore & PairingWindowStore;
    signalStore: SignalStore;
    /** The underlying key/value backend, for hosts that need raw access or diagnostics. */
    store: AuthKeyValueStore;
    namespace: string;
    /** Capacity evictions so far, per collection kind — a read-only snapshot for hosts that poll instead of registering `onEvict`. */
    evictionCounts(): Record<AuthStoreEvictionKind, number>;
    /** Deletes every record in this namespace (creds, pairing window and all signal keys). Other namespaces are untouched. */
    clearAll(): Promise<void>;
    /** Closes this auth state (and the backend's own dispose, when it has one). Later operations fail with `auth-state/closed`. */
    dispose(): void;
}
/**
 * Generic adapter (recorded name: `auth-store` / makeAuthStateFromStore).
 * Maps the tree's CredsStore + SignalStore contracts onto any
 * AuthKeyValueStore under `<namespace>:`.
 */
export declare const makeAuthStateFromStore: (store: AuthKeyValueStore, options?: AuthStateOptions) => AuthState;
/**
 * Single-file JSON backend (recorded name: `use-single-file-auth-state`).
 * The whole store is one JSON document; every mutation rewrites it
 * atomically — write a temp file in the same directory, then rename
 * over the target — and writes are serialized on an instance-owned
 * promise chain, so concurrent saves can never interleave a torn file.
 * A corrupt or wrong-shaped file fails with `auth-state/corrupt-file`
 * on first use, never as silently-empty state (which would read as
 * "logged out" and trigger a fresh pairing over a healthy account).
 */
export declare class SingleFileKeyValueStore implements AuthKeyValueStore {
    private readonly path;
    private cache;
    private loading;
    private tail;
    private writeCounter;
    private closed;
    constructor(path: string);
    private assertOpen;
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
    private enqueueWrite;
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
    list(prefix: string): Promise<string[]>;
    dispose(): void;
}
export declare const useSingleFileAuthState: (path: string, options?: AuthStateOptions) => AuthState;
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
    constructor(client: SqlAuthClient, dialect: SqlDialect, table?: string);
    private placeholder;
    private ensureTable;
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
    list(prefix: string): Promise<string[]>;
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
    find(filter: Record<string, unknown>): {
        toArray(): Promise<MongoAuthDocument[]>;
    };
}
export declare class MongoKeyValueStore implements AuthKeyValueStore {
    private readonly collection;
    constructor(collection: MongoAuthCollection);
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
    list(prefix: string): Promise<string[]>;
}
export declare const useMongoAuthState: (collection: MongoAuthCollection, options?: AuthStateOptions) => AuthState;
/** Minimal redis client the host injects: the four commands the backend performs. */
export interface RedisAuthClient {
    get(key: string): Promise<string | null>;
    set(key: string, value: string): Promise<unknown>;
    del(key: string): Promise<unknown>;
    keys(pattern: string): Promise<string[]>;
}
export interface RedisAuthStateOptions extends AuthStateOptions {
    /** Prefix prepended to every redis key, before the namespace. Default `auth:`. No glob characters. */
    keyPrefix?: string;
}
export declare class RedisKeyValueStore implements AuthKeyValueStore {
    private readonly client;
    private readonly keyPrefix;
    constructor(client: RedisAuthClient, keyPrefix?: string);
    get(key: string): Promise<string | undefined>;
    set(key: string, value: string): Promise<void>;
    delete(key: string): Promise<void>;
    list(prefix: string): Promise<string[]>;
}
export declare const useRedisAuthState: (client: RedisAuthClient, options?: RedisAuthStateOptions) => AuthState;
export {};
//# sourceMappingURL=auth-state.d.ts.map