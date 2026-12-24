// fix2218 (HB-795 addendum 150): a lawful message secret
// carrying a definitive field was stored by rememberMessageSecret
// and a load answer in that shape was accepted as a lawful
// secret. The remember boundary now judges the bytes; the load
// answer keeps the store-failed judgement of fix2145.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const CHAT = '628111@s.whatsapp.net'

const withDefinitive = (bytes, field) => {
	const answer = new Uint8Array(bytes)
	if (field === 'error') answer.error = 'store unavailable'
	else answer.acknowledged = false
	return answer
}

const lawfulSecret = () => new Uint8Array(32).fill(7)

for (const field of ['error', 'acknowledged']) {
	test(`fix2218: rememberMessageSecret with a definitive ${field} field refuses invalid-record and stores nothing`, async () => {
		const provider = new EngineSignalProvider(new InMemorySignalStore())
		await assert.rejects(provider.rememberMessageSecret(CHAT, 'M1', withDefinitive(lawfulSecret(), field)), (err) => err.code === 'signal/invalid-record')
		assert.equal(await provider.loadMessageSecret(CHAT, 'M1'), undefined)
	})

	test(`fix2218: a loadMessageSecret answer with a definitive ${field} field refuses store-failed`, async () => {
		class AnsweringStore extends InMemorySignalStore {
			async loadMessageSecret() {
				return withDefinitive(lawfulSecret(), field)
			}
		}
		const provider = new EngineSignalProvider(new AnsweringStore())
		await assert.rejects(provider.loadMessageSecret(CHAT, 'M1'), (err) => err.code === 'signal/store-failed')
	})
}

test('fix2218 control: a plain secret still remembers and loads back', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await provider.rememberMessageSecret(CHAT, 'M1', lawfulSecret())
	assert.deepEqual(await provider.loadMessageSecret(CHAT, 'M1'), lawfulSecret())
})

test('fix2218 contrast: error-only secrets keep their verdicts', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(provider.rememberMessageSecret(CHAT, 'M1', { error: 'store unavailable' }), (err) => err.code === 'signal/invalid-record')
	class AnsweringStore extends InMemorySignalStore {
		async loadMessageSecret() {
			return { error: 'store unavailable' }
		}
	}
	await assert.rejects(new EngineSignalProvider(new AnsweringStore()).loadMessageSecret(CHAT, 'M1'), (err) => err.code === 'signal/store-failed')
})
