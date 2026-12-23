// fix1884 (HB-676 addendum 177): postStatus discarded the
// sendNode ack, so a port answering false/null resolved the
// post and emitted newsletter.status as published. A
// false/null ack now takes the throw path
// (newsletter-status/send-failed) before any emit; a void
// ack stays lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ChannelStatusService } from '../dist/esm/services/newsletter-status.js'

const CHANNEL = '120363000000000001@newsletter'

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

for (const ack of [false, null]) {
	test(`fix1884: a sendNode ack of ${String(ack)} refuses send-failed with no emit`, async () => {
		const { service, emits } = makeService(ack)
		try {
			await assert.rejects(service.postTextStatus(CHANNEL, 'halo'), (err) => err.code === 'newsletter-status/send-failed')
			assert.equal(emits.length, 0, 'no posted report behind a refused handoff')
		} finally {
			service.dispose()
		}
	})
}

test('fix1884 control: a void sendNode ack still posts and emits', async () => {
	const { service, emits } = makeService(undefined)
	try {
		const result = await service.postTextStatus(CHANNEL, 'halo')
		assert.equal(typeof result.id, 'string')
		assert.equal(emits.length, 1)
	} finally {
		service.dispose()
	}
})
