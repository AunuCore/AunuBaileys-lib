// fix2275 (HB-695 addendum 23): the deep arms of a stored
// sender-key state — signingPrivateKey bytes, a skipped
// entry's messageKey bytes, the skippedEvictedRanges
// array — carrying a definitive errors field still
// encrypted for the group; fix2220 judged only the
// error/acknowledged spellings there. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363001@g.us'
const enc = new TextEncoder()

const withErrors = (value) => {
	const answer = Array.isArray(value) ? [...value] : new Uint8Array(value)
	answer.errors = [{ message: 'store unavailable' }]
	return answer
}

const senderWithState = async (mutate) => {
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.createGroupSession(GROUP)
	const loaded = await store.loadSenderKeyState(`own:${GROUP}`)
	assert.ok(loaded)
	const { distributionMessage, ...rest } = loaded
	const state = {
		...rest,
		iteration: 5,
		skippedMessageKeys: [{ iteration: 2, messageKey: new Uint8Array(32).fill(11) }],
		skippedEvictedRanges: [{ from: 0, through: 1 }]
	}
	const treatment = mutate ? mutate(state) : state
	store.loadSenderKeyState = async () => treatment
	return provider
}

const treatments = [
	['signingPrivateKey bytes with errors', (state) => ({ ...state, signingPrivateKey: withErrors(state.signingPrivateKey) })],
	[
		'skipped messageKey bytes with errors',
		(state) => ({ ...state, skippedMessageKeys: [{ iteration: 2, messageKey: withErrors(state.skippedMessageKeys[0].messageKey) }] })
	],
	['skippedEvictedRanges array with errors', (state) => ({ ...state, skippedEvictedRanges: withErrors(state.skippedEvictedRanges) })]
]

for (const [label, mutate] of treatments) {
	test(`fix2275: an own state with ${label} refuses corrupt-sender-key-state`, async () => {
		const provider = await senderWithState(mutate)
		await assert.rejects(provider.encryptForGroup(GROUP, enc.encode('group-hello')), (err) => err.code === 'signal/corrupt-sender-key-state')
	})
}

test('fix2275 control: a plain deep state still encrypts for the group', async () => {
	const provider = await senderWithState(undefined)
	const body = await provider.encryptForGroup(GROUP, enc.encode('group-hello'))
	assert.ok(body.length > 0)
})

test('fix2275 contrast: an error-only state still refuses store-failed', async () => {
	const provider = await senderWithState(() => ({ error: 'store unavailable' }))
	await assert.rejects(provider.encryptForGroup(GROUP, enc.encode('group-hello')), (err) => err.code === 'signal/store-failed')
})
