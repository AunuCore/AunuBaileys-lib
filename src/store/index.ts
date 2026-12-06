export { BoundedMap, type BoundedMapOptions } from './bounded-map.js'

// Phase 2: auth-state backends over the key-value store contract.
export { MemoryAuthKeyValueStore, MongoKeyValueStore, RedisKeyValueStore, SingleFileKeyValueStore, SqlKeyValueStore, makeAuthStateFromStore, useMongoAuthState, useMysqlAuthState, usePostgresAuthState, useRedisAuthState, useSingleFileAuthState, useSqliteAuthState, type AuthKeyValueStore, type AuthState, type AuthStateOptions, type MongoAuthCollection, type MongoAuthDocument, type RedisAuthClient, type RedisAuthStateOptions, type SingleFileAuthStateOptions, type SingleFileKeyValueStoreOptions, type SqlAuthClient, type SqlAuthStateOptions } from './auth-state.js'
