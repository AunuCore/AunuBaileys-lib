// fix311-1766 — HB-1089 addendum 1 (batch 3.1.1 group A):
// the auth-state factories lived in the store barrel but
// no package subpath reached them — exports had no ./store
// and the exports map closes deep dist imports, so a
// published-package consumer had no public way to build a
// persistent auth state. ./store now maps to the barrel
// (ESM + CJS + types), and the barrel also exports the
// eviction/trim types and the backend-timeout default.
// Imports go through the exports map, not a dist path.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

test('fix1766: the exports map carries ./store for import and require with types', () => {
	const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
	assert.deepEqual(pkg.exports['./store'], {
		import: { default: './dist/esm/store/index.js', types: './dist/esm/store/index.d.ts' },
		require: { default: './dist/cjs/store/index.js', types: './dist/cjs/store/index.d.cts' }
	})
})

test('fix1766: the factories are reachable through the package subpath', async () => {
	const store = await import('aunucore-v3/store')
	for (const name of [
		'makeAuthStateFromStore',
		'useSingleFileAuthState',
		'useSqliteAuthState',
		'useMysqlAuthState',
		'usePostgresAuthState',
		'useRedisAuthState',
		'useMongoAuthState',
		'useObjectStorageAuthState',
		'makeNodeSqliteClient',
		'BoundedMap',
		'MemoryAuthKeyValueStore',
		'SqlKeyValueStore',
		'MongoKeyValueStore',
		'RedisKeyValueStore',
		'ObjectStorageKeyValueStore',
		'SingleFileKeyValueStore',
		'InMemoryObjectStorageClient'
	]) {
		assert.equal(typeof store[name], 'function', `${name} is exported from aunucore-v3/store`)
	}

	assert.equal(store.DEFAULT_BACKEND_TIMEOUT_MS, 60_000)
})

test('fix1766: the store types surface carries the eviction and trim types', () => {
	const types = readFileSync(new URL('../dist/esm/store/index.d.ts', import.meta.url), 'utf8')
	for (const name of ['AuthStoreEviction', 'AuthStoreEvictionKind', 'TrimKeyListing', 'DEFAULT_BACKEND_TIMEOUT_MS']) {
		assert.ok(types.includes(name), `${name} is in the store barrel types`)
	}
})
