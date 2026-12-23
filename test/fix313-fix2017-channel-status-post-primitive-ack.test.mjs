// fix2017 (HB-676 addendum 222): postStatus judged only a
// false/null sendNode ack — a primitive/array ack resolved
// the post and emitted newsletter.status as published.
// Only a void or non-array object ack is lawful now, and
// the refusal lands before any emit. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ChannelStatusService } from '../dist/esm/services/newsletter-status.js'

const CHANNEL = '120363000000000001@newsletter'
const label = (ack) => (Array.isArray(ack) ? 'array' : `${typeof ack}:${String(ack)}`)

const makeService = (ack) => {
	const bus = new TypedBus()
	const emits = []
	bus.on('newsletter.status', (payload) => emits.push(payload))
	const port = {
		sendNode: async () => ack,
		onNode: () => () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		state: () => 'open',
		creds: () => undefined
	}
	const service = new ChannelStatusService(port, async () => ({ id: CHANNEL, name: 'Channel', viewerRole: 'OWNER' }), bus)
	service.start()
	return { service, emits }
}

for (const ack of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix2017: a sendNode ack of ${label(ack)} refuses send-failed with no emit`, async () => {
		const { service, emits } = makeService(ack)
		try {
			await assert.rejects(service.postTextStatus(CHANNEL, 'halo'), (err) => err.code === 'newsletter-status/send-failed')
			assert.equal(emits.length, 0, 'no posted report behind a refused handoff')
		} finally {
			service.dispose()
		}
	})
}

test('fix2017 control: void and object sendNode acks still post and emit', async () => {
	for (const ack of [undefined, { id: 'M1' }]) {
		const { service, emits } = makeService(ack)
		try {
			const result = await service.postTextStatus(CHANNEL, 'halo')
			assert.equal(typeof result.id, 'string')
			assert.equal(emits.length, 1)
		} finally {
			service.dispose()
		}
	}
})
