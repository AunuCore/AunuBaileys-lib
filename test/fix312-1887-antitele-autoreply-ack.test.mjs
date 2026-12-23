// fix1887 (HB-676 addendum 180): the AntiTeleGuard
// auto-reply discarded the sendText ack, so a sender
// answering false/null still reported replied=true on
// call.rejected. A false/null ack now reports replied=false
// exactly like a throw; a void ack stays replied. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { AntiTeleGuard } from '../dist/esm/services/calls.js'

const PEER = '628222@s.whatsapp.net'
const flush = () => new Promise((resolve) => setImmediate(resolve))

const makeGuard = (sendText) => {
	const handlers = new Map()
	const port = {
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		state: () => 'registered',
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
	}
	const bus = new TypedBus()
	const events = []
	bus.on('call.rejected', (payload) => events.push(payload))
	const guard = new AntiTeleGuard(port, bus, { autoReplyText: 'no calls please', cooldownMs: 60_000, now: () => 1_000_000, sendText })
	guard.start()
	const offer = async (callId) => {
		const node = {
			tag: 'call',
			attrs: { from: PEER, t: '1700000000' },
			content: [{ tag: 'offer', attrs: { 'call-id': callId, from: PEER }, content: [] }]
		}
		for (const handler of [...(handlers.get('call') ?? [])]) handler(node)
		await flush()
		await flush()
	}
	return { guard, events, offer }
}

for (const ack of [false, null]) {
	test(`fix1887: a sendText ack of ${String(ack)} reports replied=false`, async () => {
		const { guard, events, offer } = makeGuard(async () => ack)
		try {
			await offer('c1')
			assert.deepEqual(events, [{ from: PEER, callId: 'c1', video: false, replied: false }])
		} finally {
			guard.dispose()
		}
	})
}

test('fix1887 control: a void sendText ack still reports replied=true', async () => {
	const replies = []
	const { guard, events, offer } = makeGuard(async (jid, text) => {
		replies.push({ jid, text })
	})
	try {
		await offer('c1')
		assert.deepEqual(replies, [{ jid: PEER, text: 'no calls please' }])
		assert.deepEqual(events, [{ from: PEER, callId: 'c1', video: false, replied: true }])
	} finally {
		guard.dispose()
	}
})
