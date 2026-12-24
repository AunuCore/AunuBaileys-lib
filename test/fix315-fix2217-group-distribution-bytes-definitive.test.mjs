// fix2217 (HB-695 addendum 21): a lawful group distribution
// message carrying a definitive field installed the sender-key
// chain from material declared failed. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()
const A_ID = '628111'
const GROUP = '120363001@g.us'

const withDefinitive = (bytes, field) => {
	const answer = new Uint8Array(bytes)
	if (field === 'error') answer.error = 'store unavailable'
	else answer.acknowledged = false
	return answer
}

for (const field of ['error', 'acknowledged']) {
	test(`fix2217: distribution bytes with a definitive ${field} field refuse invalid-distribution`, async () => {
		const sender = new EngineSignalProvider()
		const receiver = new EngineSignalProvider()
		const dist = await sender.createGroupSession(GROUP)
		await assert.rejects(
			receiver.processGroupDistribution(GROUP, A_ID, withDefinitive(dist.distributionMessage, field)),
			(err) => err.code === 'signal/invalid-distribution'
		)
	})
}

test('fix2217 control: a plain distribution still installs the chain', async () => {
	const sender = new EngineSignalProvider()
	const receiver = new EngineSignalProvider()
	const dist = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, A_ID, dist.distributionMessage)
	const body = await sender.encryptForGroup(GROUP, enc.encode('group-hello'))
	assert.equal(dec.decode(await receiver.decryptFromGroup(GROUP, A_ID, body)), 'group-hello')
})

test('fix2217 contrast: an error-only distribution still refuses invalid-distribution', async () => {
	const receiver = new EngineSignalProvider()
	await assert.rejects(receiver.processGroupDistribution(GROUP, A_ID, { error: 'store unavailable' }), (err) => err.code === 'signal/invalid-distribution')
})
