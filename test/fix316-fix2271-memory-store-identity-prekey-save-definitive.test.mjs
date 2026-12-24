// fix2271 (HB-625 addendum 31): lawful identity and
// pre-key key bytes carrying a definitive field were
// stored by saveIdentity / savePreKey and read back as
// lawful material. The save boundary now judges the
// bytes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const withDefinitive = (bytes, field, value) => {
	const answer = new Uint8Array(bytes)
	answer[field] = value
	return answer
}

const lawfulPair = async () => new EngineSignalProvider().identityKeyPair()

const definitiveFields = [
	['error', 'store unavailable'],
	['errors', [{ message: 'store unavailable' }]],
	['acknowledged', false]
]

for (const [field, value] of definitiveFields) {
	test(`fix2271: saveIdentity public bytes with a definitive ${field} field refuse invalid-record`, async () => {
		const store = new InMemorySignalStore()
		const pair = await lawfulPair()
		await assert.rejects(
			store.saveIdentity({ publicKey: withDefinitive(pair.publicKey, field, value), privateKey: pair.privateKey }),
			(err) => err.code === 'signal/invalid-record'
		)
		assert.equal(await store.loadIdentity(), undefined)
	})

	test(`fix2271: saveIdentity private bytes with a definitive ${field} field refuse invalid-record`, async () => {
		const store = new InMemorySignalStore()
		const pair = await lawfulPair()
		await assert.rejects(
			store.saveIdentity({ publicKey: pair.publicKey, privateKey: withDefinitive(pair.privateKey, field, value) }),
			(err) => err.code === 'signal/invalid-record'
		)
		assert.equal(await store.loadIdentity(), undefined)
	})

	test(`fix2271: savePreKey public bytes with a definitive ${field} field refuse invalid-record`, async () => {
		const store = new InMemorySignalStore()
		const pair = await lawfulPair()
		await assert.rejects(
			store.savePreKey({ keyId: 7, keyPair: { publicKey: withDefinitive(pair.publicKey, field, value), privateKey: pair.privateKey } }),
			(err) => err.code === 'signal/invalid-record'
		)
		assert.equal(await store.loadPreKey(7), undefined)
	})

	test(`fix2271: savePreKey private bytes with a definitive ${field} field refuse invalid-record`, async () => {
		const store = new InMemorySignalStore()
		const pair = await lawfulPair()
		await assert.rejects(
			store.savePreKey({ keyId: 7, keyPair: { publicKey: pair.publicKey, privateKey: withDefinitive(pair.privateKey, field, value) } }),
			(err) => err.code === 'signal/invalid-record'
		)
		assert.equal(await store.loadPreKey(7), undefined)
	})
}

test('fix2271 control: plain identity and pre-key saves still land and read back', async () => {
	const store = new InMemorySignalStore()
	const pair = await lawfulPair()
	await store.saveIdentity(pair)
	assert.deepEqual(await store.loadIdentity(), pair)
	await store.savePreKey({ keyId: 7, keyPair: pair })
	assert.deepEqual((await store.loadPreKey(7)).keyPair, pair)
})

test('fix2271 contrast: error-only key bytes keep invalid-record', async () => {
	const store = new InMemorySignalStore()
	const pair = await lawfulPair()
	await assert.rejects(
		store.saveIdentity({ publicKey: { error: 'store unavailable' }, privateKey: pair.privateKey }),
		(err) => err.code === 'signal/invalid-record'
	)
	await assert.rejects(
		store.savePreKey({ keyId: 7, keyPair: { publicKey: pair.publicKey, privateKey: { error: 'store unavailable' } } }),
		(err) => err.code === 'signal/invalid-record'
	)
})
