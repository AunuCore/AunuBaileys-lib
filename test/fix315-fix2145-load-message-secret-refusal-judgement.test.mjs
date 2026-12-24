// fix2145 (HB-795 addendum 147): loadMessageSecret had no
// refusal judgement, so a definitive failed read (false/null
// or a definitive record) read as
// signal/corrupt-message-secret, disguising a store outage
// as stored corruption. It now refuses signal/store-failed;
// an absent secret, a lawful secret and a genuinely corrupt
// answer keep their verdicts. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const CHAT = '628111@s.whatsapp.net'

const providerAnswering = (answer) => {
	class AnsweringStore extends InMemorySignalStore {
		async loadMessageSecret() {
			return answer
		}
	}
	return new EngineSignalProvider(new AnsweringStore())
}

for (const [label, answer] of [
	['false', false],
	['null', null],
	['acknowledged-false record', { acknowledged: false }],
	['error record', { error: 'store unavailable' }]
]) {
	test(`fix2145: a ${label} loadMessageSecret answer refuses store-failed`, async () => {
		await assert.rejects(providerAnswering(answer).loadMessageSecret(CHAT, 'M1'), (err) => err.code === 'signal/store-failed')
	})
}

test('fix2145: a lawful secret carrying a definitive error field refuses store-failed', async () => {
	const secret = new Uint8Array(32).fill(7)
	secret.error = 'store unavailable'
	await assert.rejects(providerAnswering(secret).loadMessageSecret(CHAT, 'M1'), (err) => err.code === 'signal/store-failed')
})

test('fix2145 control: an absent secret still resolves undefined', async () => {
	assert.equal(await providerAnswering(undefined).loadMessageSecret(CHAT, 'M1'), undefined)
})

test('fix2145 control: a lawful secret still loads', async () => {
	const secret = new Uint8Array(32).fill(7)
	assert.deepEqual(await providerAnswering(secret).loadMessageSecret(CHAT, 'M1'), secret)
})

test('fix2145 control: a corrupt secret still reads corrupt-message-secret', async () => {
	const short = new Uint8Array(16).fill(7)
	await assert.rejects(providerAnswering(short).loadMessageSecret(CHAT, 'M1'), (err) => err.code === 'signal/corrupt-message-secret')
})
