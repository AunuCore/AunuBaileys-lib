// fix328-feat-channel-status — batch 3.0.28 feature
// allocation (Aunu order 18 Dec 2026: status di
// channels): makeChannelStatus wires the channel-status
// send and receive surfaces in one call — the send
// gate's metadata fetch is fed by the newsletter
// service over the same session port, and one
// start()/dispose() drives both halves.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeChannelStatus } from '../dist/esm/services/newsletter-status.js'

const CHANNEL = '120363123456789012@newsletter'

const mexResultNode = (data) => ({
	tag: 'iq',
	attrs: { type: 'result' },
	content: [{ tag: 'result', attrs: {}, content: new TextEncoder().encode(JSON.stringify({ data })) }]
})

const fakePort = (role) => {
	const sent = []
	const handlers = []
	return {
		sent,
		handlers,
		query: async () =>
			mexResultNode({
				xwa2_newsletter: { id: CHANNEL, viewer_metadata: { role } }
			}),
		sendNode: async (node) => {
			sent.push(node)
		},
		onNode: (handler) => {
			handlers.push(handler)
			return () => {
				const at = handlers.indexOf(handler)
				if (at >= 0) {
					handlers.splice(at, 1)
				}
			}
		}
	}
}

test('feat: makeChannelStatus posts a channel status for an OWNER viewer', async () => {
	const port = fakePort('OWNER')
	const handle = makeChannelStatus(port)
	handle.start()
	assert.equal(port.handlers.length, 1, 'receiver subscribed')
	const result = await handle.service.postStatus({ jid: CHANNEL, content: { text: 'hello channel' } })
	assert.ok(result)
	assert.equal(port.sent.length, 1)
	assert.equal(port.sent[0].tag, 'status')
	assert.equal(port.sent[0].attrs.to, CHANNEL)
	handle.dispose()
	assert.equal(port.handlers.length, 0, 'dispose released the subscription')
})

test('feat: makeChannelStatus refuses a non-admin viewer (fail-closed gate)', async () => {
	const port = fakePort('SUBSCRIBER')
	const handle = makeChannelStatus(port)
	handle.start()
	await assert.rejects(handle.service.postStatus({ jid: CHANNEL, content: { text: 'nope' } }))
	assert.equal(port.sent.length, 0, 'nothing was sent')
	handle.dispose()
})
