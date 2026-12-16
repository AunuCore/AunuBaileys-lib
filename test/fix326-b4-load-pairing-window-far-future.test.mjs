// Item 129 (HB-907 add. 3): loadPairingWindow accepted a
// far-future window start verbatim while save refused it —
// a corrupt record loaded as fact. Load now mirrors save.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

test('item 129: a far-future stored window is a corrupt record at load', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	const farFuture = Date.now() + 10 * 365 * 24 * 3600 * 1000
	await backend.set('default:pairing-window', JSON.stringify({ attempts: 5, windowStartedAt: farFuture }))
	await assert.rejects(auth.credsStore.loadPairingWindow(), (error) => error?.code === 'auth-state/corrupt-record')

	await assert.rejects(
		auth.credsStore.savePairingWindow({ attempts: 5, windowStartedAt: farFuture }),
		(error) => error?.code === 'auth-state/invalid-pairing-window',
		'save keeps refusing the same shape'
	)

	await backend.set('default:pairing-window', JSON.stringify({ attempts: 2, windowStartedAt: Date.now() - 1000 }))
	assert.equal((await auth.credsStore.loadPairingWindow())?.attempts, 2, 'a sane stored window still loads')
})
