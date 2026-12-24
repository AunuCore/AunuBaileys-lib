// fix2139 (HB-676 addendum 258): ChannelStatusService
// .postStatus read a definitive record ack
// ({acknowledged:false} or a non-empty error) as sent, so
// the post resolved and emitted newsletter.status posted
// over a handoff the port declared failed. It now refuses
// newsletter-status/send-failed before any emit;
// void/plain/empty-error records stay lawful and a throwing
// field getter refuses structured. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ChannelStatusService } from '../dist/esm/services/newsletter-status.js'

const CHANNEL = '120363000000000001@newsletter'

const throwingAck = () => {
	const ack = {}
	Object.defineProperty(ack, 'acknowledged', {
		get() {
			throw new Error('field boom')
		}
	})
	return ack
}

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

for (const [label, ack] of [
	['acknowledged-false', { acknowledged: false }],
	['error-string', { error: 'not sent' }],
	['error-object', { error: { code: 'x' } }],
	['throwing-acknowledged-getter', throwingAck()]
]) {
	test(`fix2139: a sendNode ack of ${label} refuses send-failed with no emit`, async () => {
		const { service, emits } = makeService(ack)
		try {
			await assert.rejects(service.postTextStatus(CHANNEL, 'halo'), (err) => err.code === 'newsletter-status/send-failed')
			assert.equal(emits.length, 0, 'no posted report behind a refused handoff')
		} finally {
			service.dispose()
		}
	})
}

test('fix2139 control: void, plain and empty-error sendNode acks still post and emit', async () => {
	for (const ack of [undefined, {}, { id: 'M1' }, { acknowledged: true }, { error: null }, { error: '' }, { error: [] }]) {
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
