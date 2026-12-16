// Item 128 (HB-1004 add. 317): savePairingWindow probed the
// window with a raw Array.isArray outside any try — a
// revoked Proxy threw a raw TypeError instead of the
// structured invalid-pairing-window verdict.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

test('item 128: a revoked pairing window takes the structured verdict', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const { proxy, revoke } = Proxy.revocable({ attempts: 1, windowStartedAt: Date.now() }, {})
	revoke()
	await assert.rejects(auth.credsStore.savePairingWindow(proxy), (error) => error?.code === 'auth-state/invalid-pairing-window')

	await auth.credsStore.savePairingWindow({ attempts: 1, windowStartedAt: Date.now() })
	assert.equal((await auth.credsStore.loadPairingWindow())?.attempts, 1, 'a sane window still saves')
})
