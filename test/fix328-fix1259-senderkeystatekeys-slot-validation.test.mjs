// fix328-fix1259-senderkeystatekeys-slot-validation.test.mjs
// HB-975 add.87: the optional senderKeyStateKeys store
// slot was the one slot the provider constructor never
// validated or pinned — a non-function, revoked
// callable, or throwing getter occupied it silently
// while every sibling slot refused at construction.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const codeOfCtor = (store) => {
	try {
		new EngineSignalProvider(store)
		return 'OK'
	} catch (err) {
		return err?.code ?? 'unknown'
	}
}

const withSlot = (slot, value) => {
	const store = new InMemorySignalStore()
	Object.defineProperty(store, slot, { value, configurable: true, writable: true })
	return store
}

test('fix1259: a non-function senderKeyStateKeys refuses at construction', () => {
	assert.equal(codeOfCtor(withSlot('senderKeyStateKeys', 'x')), 'signal/invalid-argument')
	assert.equal(codeOfCtor(withSlot('senderKeyStateKeys', 42)), 'signal/invalid-argument')
})

test('fix1259: a revoked senderKeyStateKeys callable refuses at construction', () => {
	const { proxy, revoke } = Proxy.revocable(() => Promise.resolve([]), {})
	revoke()
	assert.equal(codeOfCtor(withSlot('senderKeyStateKeys', proxy)), 'signal/invalid-argument')
})

test('fix1259: a throwing senderKeyStateKeys getter refuses at construction', () => {
	const store = new InMemorySignalStore()
	Object.defineProperty(store, 'senderKeyStateKeys', {
		get() {
			throw new Error('hostile getter')
		},
		configurable: true
	})
	assert.equal(codeOfCtor(store), 'signal/invalid-argument')
})

test('fix1259 control: a valid senderKeyStateKeys constructs and the provider works', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	assert.ok((await provider.identityKeyPair()).publicKey.length > 0)
})

test('fix1259 control: sibling slots keep their refusal', () => {
	assert.equal(codeOfCtor(withSlot('signedPreKeyIds', 'x')), 'signal/invalid-argument')
})
