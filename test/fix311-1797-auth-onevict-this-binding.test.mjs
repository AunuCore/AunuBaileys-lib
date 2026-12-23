// fix311-1797 — HB-775 addendum 4 (batch 3.1.1 group A):
// the adapter extracted onEvict from the options object
// and called it bare, so a method-style hook (its state
// can only live dynamically on the closed options key
// set) received this === undefined, threw, and the
// eviction notice vanished silently while the counts
// rose. The hook is now bound to its options object,
// like every backend method is called on its owner.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const bytes = (length, fill) => new Uint8Array(length).fill(fill)
const senderState = (fill) => ({
	keyId: 1,
	iteration: 0,
	chainKey: bytes(32, fill),
	signingPublicKey: bytes(33, 0x05),
	skippedMessageKeys: []
})
const pad = (n) => `s${String(n).padStart(4, '0')}`

test('fix1797: a method-style onEvict runs with the options object as this', async () => {
	const backend = new MemoryAuthKeyValueStore()
	for (let i = 1; i <= 1000; i += 1) {
		await backend.set(`default:sender-key:${pad(i)}`, '{}')
	}

	const options = {
		onEvict(eviction) {
			this.count = (this.count ?? 0) + 1
			this.kind = eviction.kind
		}
	}
	const auth = makeAuthStateFromStore(backend, options)
	await auth.signalStore.saveSenderKeyState('zz-new', senderState(0x33))
	assert.equal(auth.evictionCounts().senderKey, 1)
	assert.equal(options.count, 1, 'the hook state landed on the options object')
	assert.equal(options.kind, 'senderKey')
	auth.dispose()
})

test('fix1797 control: a closure hook still fires', async () => {
	const backend = new MemoryAuthKeyValueStore()
	for (let i = 1; i <= 1000; i += 1) {
		await backend.set(`default:sender-key:${pad(i)}`, '{}')
	}

	const seen = []
	const auth = makeAuthStateFromStore(backend, { onEvict: (eviction) => seen.push(eviction) })
	await auth.signalStore.saveSenderKeyState('zz-new', senderState(0x44))
	assert.equal(seen.length, 1)
	assert.equal(seen[0].kind, 'senderKey')
	auth.dispose()
})
