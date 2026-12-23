"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.useSqliteAuthState = exports.useSingleFileAuthState = exports.useRedisAuthState = exports.usePostgresAuthState = exports.useObjectStorageAuthState = exports.useMysqlAuthState = exports.useMongoAuthState = exports.makeNodeSqliteClient = exports.makeAuthStateFromStore = exports.SqlKeyValueStore = exports.SingleFileKeyValueStore = exports.RedisKeyValueStore = exports.ObjectStorageKeyValueStore = exports.MongoKeyValueStore = exports.MemoryAuthKeyValueStore = exports.InMemoryObjectStorageClient = exports.DEFAULT_BACKEND_TIMEOUT_MS = exports.BoundedMap = void 0;
var bounded_map_js_1 = require("./bounded-map.js");
Object.defineProperty(exports, "BoundedMap", { enumerable: true, get: function () { return bounded_map_js_1.BoundedMap; } });
// Phase 2: auth-state backends over the key-value store contract.
var auth_state_js_1 = require("./auth-state.js");
Object.defineProperty(exports, "DEFAULT_BACKEND_TIMEOUT_MS", { enumerable: true, get: function () { return auth_state_js_1.DEFAULT_BACKEND_TIMEOUT_MS; } });
Object.defineProperty(exports, "InMemoryObjectStorageClient", { enumerable: true, get: function () { return auth_state_js_1.InMemoryObjectStorageClient; } });
Object.defineProperty(exports, "MemoryAuthKeyValueStore", { enumerable: true, get: function () { return auth_state_js_1.MemoryAuthKeyValueStore; } });
Object.defineProperty(exports, "MongoKeyValueStore", { enumerable: true, get: function () { return auth_state_js_1.MongoKeyValueStore; } });
Object.defineProperty(exports, "ObjectStorageKeyValueStore", { enumerable: true, get: function () { return auth_state_js_1.ObjectStorageKeyValueStore; } });
Object.defineProperty(exports, "RedisKeyValueStore", { enumerable: true, get: function () { return auth_state_js_1.RedisKeyValueStore; } });
Object.defineProperty(exports, "SingleFileKeyValueStore", { enumerable: true, get: function () { return auth_state_js_1.SingleFileKeyValueStore; } });
Object.defineProperty(exports, "SqlKeyValueStore", { enumerable: true, get: function () { return auth_state_js_1.SqlKeyValueStore; } });
Object.defineProperty(exports, "makeAuthStateFromStore", { enumerable: true, get: function () { return auth_state_js_1.makeAuthStateFromStore; } });
Object.defineProperty(exports, "makeNodeSqliteClient", { enumerable: true, get: function () { return auth_state_js_1.makeNodeSqliteClient; } });
Object.defineProperty(exports, "useMongoAuthState", { enumerable: true, get: function () { return auth_state_js_1.useMongoAuthState; } });
Object.defineProperty(exports, "useMysqlAuthState", { enumerable: true, get: function () { return auth_state_js_1.useMysqlAuthState; } });
Object.defineProperty(exports, "useObjectStorageAuthState", { enumerable: true, get: function () { return auth_state_js_1.useObjectStorageAuthState; } });
Object.defineProperty(exports, "usePostgresAuthState", { enumerable: true, get: function () { return auth_state_js_1.usePostgresAuthState; } });
Object.defineProperty(exports, "useRedisAuthState", { enumerable: true, get: function () { return auth_state_js_1.useRedisAuthState; } });
Object.defineProperty(exports, "useSingleFileAuthState", { enumerable: true, get: function () { return auth_state_js_1.useSingleFileAuthState; } });
Object.defineProperty(exports, "useSqliteAuthState", { enumerable: true, get: function () { return auth_state_js_1.useSqliteAuthState; } });
//# sourceMappingURL=index.js.map