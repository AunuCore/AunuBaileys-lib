// fix1468-session-load-recency.test.mjs — HB-1046 addendum 8
// (batch 3.0.31 item 1): loadSession refreshed no recency in
// either store, so a load-hot/save-cold session (failed or
// duplicate decrypts load without saving) was the first
// eviction victim past the 2000-session cap. A load hit now
// stamps (adapter) / delete+sets (memory store) like every
// sibling capped collection.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/auth-state.js'
import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'

const SESSION_TEXT =
	'{"_sessions":{"BQf221yjo+CPZfwSMbZQBzz/zhtB1qaxuhRemRme9FRP":{"registrationId":4321,"currentRatchet":{"ephemeralKeyPair":{"pubKey":"BTdOxyV60/zZlhhRiqWJpXjLfXbDY8NaC1N2sjxtKAFE","privKey":"QFmsIDCUKs7SunyfreOyag8goTYqMJswxHh/y5cXNEw="},"lastRemoteEphemeralKey":"Badu3JwOGGblFwK4kbD30qmEYyL60KGqT6i+uo1SIj9p","previousCounter":0,"rootKey":"OKAGFKnkBquXtha4KAAp8u8MODJFfe9vHGXGH3lM/kE="},"indexInfo":{"baseKey":"BQf221yjo+CPZfwSMbZQBzz/zhtB1qaxuhRemRme9FRP","baseKeyType":1,"closed":-1,"used":1797633891874,"created":1797633891874,"remoteIdentityKey":"BT+Bu5IO4WyNYIBQESuw0MBNFepnkiQ8ZcfRfNXI3hVq"},"_chains":{"BTdOxyV60/zZlhhRiqWJpXjLfXbDY8NaC1N2sjxtKAFE":{"chainKey":{"counter":-1,"key":"pu6UlNi0HSDnuLygT52HHZoq2jSdL42FRmMGV1vWsmw="},"chainType":1,"messageKeys":{}}},"pendingPreKey":{"signedKeyId":1,"baseKey":"BQf221yjo+CPZfwSMbZQBzz/zhtB1qaxuhRemRme9FRP","preKeyId":7}}},"version":"v1"}'
const pad = (i) => String(i).padStart(5, '0')

test('adapter: a load-hot session survives the cap trim', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore(), { namespace: 'f1468a' })
	for (let i = 0; i < 2000; i += 1) {
		await auth.signalStore.saveSession(`a${pad(i)}`, SESSION_TEXT)
	}
	for (let n = 0; n < 5; n += 1) {
		assert.equal(await auth.signalStore.loadSession('a00000'), SESSION_TEXT)
	}
	await auth.signalStore.saveSession('a02000', SESSION_TEXT)
	assert.equal(await auth.signalStore.loadSession('a00000'), SESSION_TEXT, 'load-hot session must survive')
	// The single victim is a cold slot (a00002: a00001's stamp
	// is pushed out of the capped stamp map by the trim stamp
	// and a stamp-less non-baseline slot ages fresh — the
	// HB-725 addendum 2 leapfrog), never the load-hot a00000.
	assert.equal(await auth.signalStore.loadSession('a00002'), undefined, 'a cold slot is the victim')
	assert.equal(await auth.signalStore.loadSession('a02000'), SESSION_TEXT)
	assert.equal(auth.evictionCounts().session, 1)
	auth.dispose()
})

test('memory store: a load-hot session survives the cap trim', async () => {
	const store = new InMemorySignalStore()
	for (let i = 0; i < 2000; i += 1) {
		await store.saveSession(`a${pad(i)}`, SESSION_TEXT)
	}
	for (let n = 0; n < 5; n += 1) {
		assert.equal(await store.loadSession('a00000'), SESSION_TEXT)
	}
	await store.saveSession('a02000', SESSION_TEXT)
	assert.equal(await store.loadSession('a00000'), SESSION_TEXT, 'load-hot session must survive')
	assert.equal(await store.loadSession('a00001'), undefined, 'the cold neighbour is the victim')
	assert.equal(await store.loadSession('a02000'), SESSION_TEXT)
	assert.equal(store.evictionCounts().session, 1)
})

test('control: without load hits the oldest session is still the victim', async () => {
	const store = new InMemorySignalStore()
	for (let i = 0; i < 2000; i += 1) {
		await store.saveSession(`a${pad(i)}`, SESSION_TEXT)
	}
	await store.saveSession('a02000', SESSION_TEXT)
	assert.equal(await store.loadSession('a00000'), undefined)
	assert.equal(await store.loadSession('a00001'), SESSION_TEXT)
})
