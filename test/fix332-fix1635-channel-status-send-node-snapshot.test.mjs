// fix332-fix1635-channel-status-send-node-snapshot —
// HB-1004 addendum 385 (batch 3.0.32 item 67):
// ChannelStatusService read port.sendNode live per post
// — a slot flipped after construction sent through a
// function that was never judged, and a flip to a
// revoked callable failed every post while the judged
// function sat unused. The slot is now snapshotted and
// bound at construction, like the receiver sibling.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChannelStatusService } from '../dist/esm/services/newsletter-status.js'

const JID = '123@newsletter'
const fetchMetadata = async (jid) => ({ id: jid, viewerRole: 'OWNER' })

const makePort = (calls, mode) => {
	let reads = 0
	const fnA = (node) => {
		calls.push(`A:${node.tag}`)
	}
	const fnB = (node) => {
		calls.push(`B:${node.tag}`)
	}
	const { proxy: revokedFn, revoke } = Proxy.revocable(function () {}, {})
	revoke()
	const port = {}
	Object.defineProperty(port, 'sendNode', {
		enumerable: true,
		get() {
			reads += 1
			if (mode === 'flip' && reads > 1) return fnB
			if (mode === 'revoked' && reads > 1) return revokedFn
			return fnA
		}
	})
	return port
}

test('control: a stable sendNode posts through the judged function', async () => {
	const calls = []
	const svc = new ChannelStatusService(makePort(calls, 'stable'), fetchMetadata)
	const result = await svc.postTextStatus(JID, 'hello status')
	assert.equal(result.type, 'text')
	assert.deepEqual(calls, ['A:status'])
	svc.dispose()
})

test('flipped or revoked sendNode slot still posts through the judged function', async () => {
	for (const mode of ['flip', 'revoked']) {
		const calls = []
		const svc = new ChannelStatusService(makePort(calls, mode), fetchMetadata)
		const result = await svc.postTextStatus(JID, 'hello status')
		assert.equal(result.type, 'text', `mode ${mode}`)
		assert.deepEqual(calls, ['A:status'], `mode ${mode}`)
		svc.dispose()
	}
})
