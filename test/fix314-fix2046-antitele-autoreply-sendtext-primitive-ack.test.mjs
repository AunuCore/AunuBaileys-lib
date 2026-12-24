// fix2046 (HB-676 addendum 235): only a void sendText ack is
// lawful for the AntiTeleGuard auto-reply; every other non-void
// ack reported replied=true over a reply that never left. It now
// reports replied=false exactly like a throw. Fully offline.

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

for (const ack of [0, '', 'ERR', true, Number.NaN, [], {}]) {
	test(`fix2046: a sendText ack of ${Array.isArray(ack) ? '[]' : String(ack)} reports replied=false`, async () => {
		const { guard, events, offer } = makeGuard(async () => ack)
		try {
			await offer('c1')
			assert.deepEqual(events, [{ from: PEER, callId: 'c1', video: false, replied: false }])
		} finally {
			guard.dispose()
		}
	})
}

test('fix2046 control: a void sendText ack still reports replied=true', async () => {
	const { guard, events, offer } = makeGuard(async () => {})
	try {
		await offer('c1')
		assert.deepEqual(events, [{ from: PEER, callId: 'c1', video: false, replied: true }])
	} finally {
		guard.dispose()
	}
})
