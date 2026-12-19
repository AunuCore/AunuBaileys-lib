// fix1469-sender-key-baseline-delete.test.mjs — HB-695
// addendum 18 (batch 3.0.31 item 2): the adapter's
// loadSenderKeyState stamped write order without dropping
// the slot from the flooded-backend baseline. Once the
// capped stamp map evicted the stamp, the hot slot aged 0
// again and was evicted ahead of cold slots. The stamp site
// now deletes the baseline entry like its four siblings.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/auth-state.js'

const SIGNING_PUBLIC_KEY = Buffer.from('BT+Bu5IO4WyNYIBQESuw0MBNFepnkiQ8ZcfRfNXI3hVq', 'base64')
const CHAIN_KEY = Uint8Array.from({ length: 32 }, (_, i) => i + 1)
const senderKeyState = () => ({
	keyId: 1,
	iteration: 0,
	chainKey: new Uint8Array(CHAIN_KEY),
	signingPublicKey: new Uint8Array(SIGNING_PUBLIC_KEY),
	skippedMessageKeys: []
})
const pad = (i) => String(i).padStart(5, '0')

const seedSenderKeyFlood = async () => {
	const backend = new MemoryAuthKeyValueStore()
	const seedAuth = makeAuthStateFromStore(backend, { namespace: 'f1469' })
	await seedAuth.signalStore.saveSenderKeyState('peer:seed', senderKeyState())
	const rawText = await backend.get('f1469:sender-key:peer:seed')
	await backend.delete('f1469:sender-key:peer:seed')
	seedAuth.dispose()
	for (let i = 0; i < 5000; i += 1) {
		await backend.set(`f1469:sender-key:peer:s${pad(i)}`, rawText)
	}
	return backend
}

test('a load-hot sender-key slot survives after its stamp is evicted', async () => {
	const backend = await seedSenderKeyFlood()
	const auth = makeAuthStateFromStore(backend, { namespace: 'f1469' })
	await auth.signalStore.saveSenderKeyState('peer:new0', senderKeyState())
	assert.equal(await auth.signalStore.loadSenderKeyState('peer:s00000'), undefined, 'first trim drops the oldest flooded slots')
	assert.notEqual(await auth.signalStore.loadSenderKeyState('peer:s01000'), undefined, 'slot A present; this load stamps it')
	// 1000 intervening load hits evict A's stamp from the capped stamp map.
	for (let i = 1001; i <= 2000; i += 1) {
		await auth.signalStore.loadSenderKeyState(`peer:s${pad(i)}`)
	}
	await auth.signalStore.saveSenderKeyState('peer:new1', senderKeyState())
	assert.notEqual(await auth.signalStore.loadSenderKeyState('peer:s01000'), undefined, 'A must survive: its baseline entry was dropped at stamp time')
	assert.notEqual(await auth.signalStore.loadSenderKeyState('peer:s02000'), undefined)
	assert.notEqual(await auth.signalStore.loadSenderKeyState('peer:new1'), undefined)
	auth.dispose()
})
