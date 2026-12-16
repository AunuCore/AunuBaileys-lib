// fix326-b8-channel-status-bus.test.mjs — HB-729 addendum
// 42 (batch 3.0.26 item 117): ChannelStatusService accepted
// a bus parameter it never used — a host wiring the bus
// believed channel-status posts were observable while
// nothing ever emitted. A supplied bus now receives the
// recorded 'newsletter.status' event after a successful
// post, and an unusable bus refuses at construction.
// Fails when the fix is neutralized (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ChannelStatusService } from '../dist/esm/services/newsletter-status.js'

const CHANNEL = '120363000000000000@newsletter'

const makeService = (bus) => {
	const sent = []
	const port = {
		sendNode: (node) => {
			sent.push(node)
		}
	}
	const fetchMetadata = async (jid) => ({ id: jid, viewerRole: 'OWNER' })
	return { service: new ChannelStatusService(port, fetchMetadata, bus), sent }
}

test('HB-729 add.42: a successful post emits newsletter.status on the wired bus', async () => {
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter.status', (payload) => events.push(payload))
	const { service, sent } = makeService(bus)
	const result = await service.postTextStatus(CHANNEL, 'hello channel')
	assert.equal(sent.length, 1)
	assert.equal(result.jid, CHANNEL)
	assert.deepEqual(events, [{ jid: CHANNEL, status: 'posted' }])
	bus.dispose()
})

test('HB-729 add.42: an unusable bus refuses at construction', () => {
	assert.throws(
		() => makeService({}),
		(error) => error?.code === 'newsletter-status/invalid-port'
	)
})

test('HB-729 add.42 control: no bus still posts', async () => {
	const { service, sent } = makeService(undefined)
	await service.postTextStatus(CHANNEL, 'hello channel')
	assert.equal(sent.length, 1)
})
