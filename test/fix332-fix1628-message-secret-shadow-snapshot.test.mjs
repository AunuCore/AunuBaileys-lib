// fix332-fix1628-message-secret-shadow-snapshot — HB-795
// addendum 116 (batch 3.0.32 item 60): reqMessageSecretBytes
// judged the secret by the shadowable `value.length` and
// returned the caller's live array — a 5-byte subclass
// claiming 32 was accepted and stored short (load then
// refused it as corrupt), and a post-call mutation reached
// the store. The boundary now measures the intrinsic byte
// length and hands the store a snapshot copy.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

class Fake extends Uint8Array {
	get length() {
		return 32
	}
}

class RecStore extends InMemorySignalStore {
	constructor() {
		super()
		this.rec = new Map()
		this.gate = null
	}

	async saveMessageSecret(chatId, messageId, secret) {
		if (this.gate) await this.gate
		this.rec.set(`${chatId}:${messageId}`, new Uint8Array(secret))
	}

	async loadMessageSecret(chatId, messageId) {
		const found = this.rec.get(`${chatId}:${messageId}`)
		return found === undefined ? undefined : new Uint8Array(found)
	}
}

test('control: plain 32-byte secret round-trips, plain short secret refuses', async () => {
	const provider = new EngineSignalProvider(new RecStore())
	await provider.rememberMessageSecret('chat1', 'good', new Uint8Array(32).fill(7))
	const loaded = await provider.loadMessageSecret('chat1', 'good')
	assert.equal(loaded.length, 32)
	assert.equal(loaded[0], 7)
	await assert.rejects(
		provider.rememberMessageSecret('chat1', 'short', new Uint8Array(5)),
		(err) => err.code === 'signal/invalid-record'
	)
})

test('shadow-length secret is refused at the provider boundary, not stored short', async () => {
	const store = new RecStore()
	const provider = new EngineSignalProvider(store)
	const fake = new Fake([1, 2, 3, 4, 5])
	assert.equal(fake.length, 32)
	assert.equal(new Uint8Array(fake).length, 5)
	await assert.rejects(
		provider.rememberMessageSecret('chat1', 'msg1', fake),
		(err) => err.code === 'signal/invalid-record'
	)
	assert.equal(store.rec.has('chat1:msg1'), false)
})

test('post-call mutation does not reach the store (snapshot)', async () => {
	const store = new RecStore()
	const provider = new EngineSignalProvider(store)
	let release
	store.gate = new Promise((resolve) => {
		release = resolve
	})
	const first = provider.rememberMessageSecret('chat1', 'first', new Uint8Array(32).fill(1))
	const secret = new Uint8Array(32).fill(7)
	const second = provider.rememberMessageSecret('chat1', 'second', secret)
	secret.fill(9)
	release()
	await first
	await second
	assert.equal(store.rec.get('chat1:second')[0], 7)
})
