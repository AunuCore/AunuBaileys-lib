// fix2220 (HB-695 addendum 22): a lawful own sender-key state
// whose nested bytes/array (chainKey, signingPublicKey,
// signingPrivateKey, distributionMessage, skippedMessageKeys)
// carried a definitive field still encrypted for the group.
// assertSenderKeyState now judges them. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const GROUP = '120363001@g.us'

const withDefinitiveBytes = (bytes, field) => {
	const answer = new Uint8Array(bytes)
	if (field === 'error') answer.error = 'store unavailable'
	else answer.acknowledged = false
	return answer
}

const withDefinitiveList = (list, field) => {
	const answer = [...list]
	if (field === 'error') answer.error = 'store unavailable'
	else answer.acknowledged = false
	return answer
}

const senderWithState = async (mutate) => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.createGroupSession(GROUP)
	const state = await store.loadSenderKeyState(`own:${GROUP}`)
	assert.ok(state)
	if (mutate) {
		const treatment = mutate(state)
		store.loadSenderKeyState = async () => treatment
	}
	return provider
}

const treatments = [
	['chainKey bytes with error', (state) => ({ ...state, chainKey: withDefinitiveBytes(state.chainKey, 'error') })],
	['signingPublicKey bytes with acknowledged false', (state) => ({ ...state, signingPublicKey: withDefinitiveBytes(state.signingPublicKey, 'acknowledged') })],
	['signingPrivateKey bytes with error', (state) => ({ ...state, signingPrivateKey: withDefinitiveBytes(state.signingPrivateKey, 'error') })],
	['skippedMessageKeys array with error', (state) => ({ ...state, skippedMessageKeys: withDefinitiveList(state.skippedMessageKeys, 'error') })],
	['distributionMessage bytes with acknowledged false', (state) => ({ ...state, distributionMessage: withDefinitiveBytes(state.distributionMessage, 'acknowledged') })]
]

for (const [label, mutate] of treatments) {
	test(`fix2220: an own state with ${label} refuses corrupt-sender-key-state`, async () => {
		const provider = await senderWithState(mutate)
		await assert.rejects(provider.encryptForGroup(GROUP, enc.encode('group-hello')), (err) => err.code === 'signal/corrupt-sender-key-state')
	})
}

test('fix2220 control: a plain own state still encrypts for the group', async () => {
	const provider = await senderWithState(undefined)
	const body = await provider.encryptForGroup(GROUP, enc.encode('group-hello'))
	assert.ok(body.length > 0)
})

test('fix2220 contrast: an error-only state still refuses store-failed', async () => {
	const provider = await senderWithState(() => ({ error: 'store unavailable' }))
	await assert.rejects(provider.encryptForGroup(GROUP, enc.encode('group-hello')), (err) => err.code === 'signal/store-failed')
})
