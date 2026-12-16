// fix326-b3-sender-key-save-zero-chain.test.mjs — batch
// 3.0.26 B3 item 22 (HB-974 addendum 59): the sender-key
// save mirror accepted an all-zero chainKey that the load
// guard and the distribution parser refuse, landing a state
// no load can use. Both bundled stores now refuse it at
// save with invalid-record.

import assert from 'node:assert/strict'
import test from 'node:test'

import { engine } from '../dist/esm/signal/engine-api.js'
import { InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}

const senderKeyState = (chainKey) => {
	const signing = engine.curve.generateKeyPair()
	return {
		keyId: 77,
		iteration: 0,
		chainKey,
		signingPublicKey: new Uint8Array(signing.pubKey),
		skippedMessageKeys: []
	}
}

test('item 22: the memory store refuses an all-zero sender-key chainKey at save', async () => {
	const store = new InMemorySignalStore()
	assert.equal(
		await codeOf(() => store.saveSenderKeyState('peer:120363001@g.us:628222.1', senderKeyState(new Uint8Array(32)))),
		'signal/invalid-record'
	)
	assert.equal(await store.loadSenderKeyState('peer:120363001@g.us:628222.1'), undefined, 'nothing landed')
})

test('item 22: the auth-state adapter refuses an all-zero sender-key chainKey at save', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const store = auth.signalStore
	assert.equal(
		await codeOf(() => store.saveSenderKeyState('peer:120363001@g.us:628222.1', senderKeyState(new Uint8Array(32)))),
		'auth-state/invalid-record'
	)
	assert.equal(await store.loadSenderKeyState('peer:120363001@g.us:628222.1'), undefined, 'nothing landed')
})

test('item 22 control: a non-zero chainKey still saves and loads in both stores', async () => {
	const chainKey = new Uint8Array(32).fill(7)
	const memory = new InMemorySignalStore()
	await memory.saveSenderKeyState('peer:120363001@g.us:628222.1', senderKeyState(chainKey))
	assert.ok((await memory.loadSenderKeyState('peer:120363001@g.us:628222.1')) !== undefined)

	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await auth.signalStore.saveSenderKeyState('peer:120363001@g.us:628222.1', senderKeyState(chainKey))
	assert.ok((await auth.signalStore.loadSenderKeyState('peer:120363001@g.us:628222.1')) !== undefined)
})
