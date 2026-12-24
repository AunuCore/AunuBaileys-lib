// fix2146 (HB-795 addendum 148): listIds had no refusal
// judgement, so a definitive failed enumeration (false/null
// or a definitive record) read as
// signal/corrupt-message-secret on the chat purge path. It
// now refuses signal/store-failed; a lawful enumeration
// and a genuinely corrupt answer keep their verdicts.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const CHAT = '628111@s.whatsapp.net'

const providerAnswering = (answer) => {
	class AnsweringStore extends InMemorySignalStore {
		async listIds() {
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
	test(`fix2146: a ${label} listIds answer refuses store-failed`, async () => {
		await assert.rejects(providerAnswering(answer).purgeMessageSecretsForChat(CHAT), (err) => err.code === 'signal/store-failed')
	})
}

test('fix2146 control: an empty enumeration still purges nothing', async () => {
	assert.equal(await providerAnswering([]).purgeMessageSecretsForChat(CHAT), 0)
})

test('fix2146 control: a corrupt enumeration still reads corrupt-message-secret', async () => {
	await assert.rejects(providerAnswering('x').purgeMessageSecretsForChat(CHAT), (err) => err.code === 'signal/corrupt-message-secret')
})
