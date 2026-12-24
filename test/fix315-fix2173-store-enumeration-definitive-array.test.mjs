// fix2173 (HB-625 addendum 29): a lawful id enumeration
// carrying a definitive field (a non-empty error, or
// acknowledged:false) was trusted as the store inventory on
// the preKeyIds, signedPreKeyIds and listIds slots, because
// the definitive judgement only assessed non-array records.
// The array arm now refuses signal/store-failed like the
// record arm; a plain lawful enumeration still works and
// the purge removes nothing on a refused enumeration.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const CHAT = '628111@s.whatsapp.net'

const wrapStore = (inner, overrides) => new Proxy(inner, {
	get(target, prop) {
		if (prop in overrides) return overrides[prop]
		const value = target[prop]
		return typeof value === 'function' ? value.bind(target) : value
	}
})

const withDefinitive = (ids, field) => {
	const answer = [...ids]
	if (field === 'error') answer.error = 'store unavailable'
	else answer.acknowledged = false
	return answer
}

for (const field of ['error', 'acknowledged']) {
	test(`fix2173: a preKeyIds array with a definitive ${field} field refuses store-failed`, async () => {
		class AnsweringStore extends InMemorySignalStore {
			async preKeyIds() {
				return withDefinitive([], field)
			}
		}
		const provider = new EngineSignalProvider(new AnsweringStore())
		await assert.rejects(provider.generatePreKeys(100, 1), (err) => err.code === 'signal/store-failed')
	})

	test(`fix2173: a signedPreKeyIds array with a definitive ${field} field refuses store-failed`, async () => {
		const store = new InMemorySignalStore()
		await new EngineSignalProvider(store).identityKeyPair()
		const provider = new EngineSignalProvider(wrapStore(store, {
			signedPreKeyIds: async () => withDefinitive([], field)
		}))
		await assert.rejects(
			provider.ownPreKeyBundle({ oneTimeCount: 1, rotateSignedPreKey: true }),
			(err) => err.code === 'signal/store-failed'
		)
	})

	test(`fix2173: a listIds array with a definitive ${field} field refuses store-failed and removes nothing`, async () => {
		let removes = 0
		const provider = new EngineSignalProvider(wrapStore(new InMemorySignalStore(), {
			listIds: async () => withDefinitive([`${CHAT}:M1`], field),
			removeMessageSecret: async () => {
				removes += 1
			}
		}))
		await assert.rejects(provider.purgeMessageSecretsForChat(CHAT), (err) => err.code === 'signal/store-failed')
		assert.equal(removes, 0)
	})
}

test('fix2173 control: plain lawful enumerations still work on all three slots', async () => {
	class EmptyStore extends InMemorySignalStore {
		async preKeyIds() {
			return []
		}
	}
	assert.equal((await new EngineSignalProvider(new EmptyStore()).generatePreKeys(100, 1)).length, 1)

	const store = new InMemorySignalStore()
	await new EngineSignalProvider(store).identityKeyPair()
	const rotating = new EngineSignalProvider(wrapStore(store, {
		signedPreKeyIds: async () => []
	}))
	assert.ok((await rotating.ownPreKeyBundle({ oneTimeCount: 1, rotateSignedPreKey: true })).signedPreKey.keyId > 1)

	let removes = 0
	const purging = new EngineSignalProvider(wrapStore(new InMemorySignalStore(), {
		listIds: async () => [`${CHAT}:M1`],
		removeMessageSecret: async () => {
			removes += 1
		}
	}))
	assert.equal(await purging.purgeMessageSecretsForChat(CHAT), 1)
	assert.equal(removes, 1)
})

test('fix2173 contrast: an error-only record still refuses store-failed on all three slots', async () => {
	class ErrorStore extends InMemorySignalStore {
		async preKeyIds() {
			return { error: 'store unavailable' }
		}
	}
	await assert.rejects(
		new EngineSignalProvider(new ErrorStore()).generatePreKeys(100, 1),
		(err) => err.code === 'signal/store-failed'
	)

	const store = new InMemorySignalStore()
	await new EngineSignalProvider(store).identityKeyPair()
	const rotating = new EngineSignalProvider(wrapStore(store, {
		signedPreKeyIds: async () => ({ error: 'store unavailable' })
	}))
	await assert.rejects(
		rotating.ownPreKeyBundle({ oneTimeCount: 1, rotateSignedPreKey: true }),
		(err) => err.code === 'signal/store-failed'
	)

	let removes = 0
	const purging = new EngineSignalProvider(wrapStore(new InMemorySignalStore(), {
		listIds: async () => ({ error: 'store unavailable' }),
		removeMessageSecret: async () => {
			removes += 1
		}
	}))
	await assert.rejects(purging.purgeMessageSecretsForChat(CHAT), (err) => err.code === 'signal/store-failed')
	assert.equal(removes, 0)
})
