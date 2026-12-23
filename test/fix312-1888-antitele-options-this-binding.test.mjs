// fix1888 (HB-775 addendum 27): AntiTeleGuard snapshotted
// now/sendText unbound and called them on the guard, so
// method options keeping state on `this` (the options)
// wrote onto the guard instance and the host state never
// moved. Both bind to the options at snapshot. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { AntiTeleGuard } from '../dist/esm/services/calls.js'

const PEER = '628222@s.whatsapp.net'
const flush = () => new Promise((resolve) => setImmediate(resolve))

test('fix1888: method now/sendText run with the host options as this', async () => {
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
	const options = {
		autoReplyText: 'no calls please',
		cooldownMs: 60_000,
		now() {
			this.clockReads = (this.clockReads ?? 0) + 1
			return 1_000_000
		},
		async sendText(jid, text) {
			this.replies = [...(this.replies ?? []), { jid, text }]
		}
	}
	const guard = new AntiTeleGuard(port, bus, options)
	guard.start()
	try {
		const node = {
			tag: 'call',
			attrs: { from: PEER, t: '1700000000' },
			content: [{ tag: 'offer', attrs: { 'call-id': 'c1', from: PEER }, content: [] }]
		}
		for (const handler of [...(handlers.get('call') ?? [])]) handler(node)
		await flush()
		await flush()
		assert.deepEqual(options.replies, [{ jid: PEER, text: 'no calls please' }], 'reply state landed on the host options')
		assert.ok(options.clockReads >= 1, 'clock state landed on the host options')
		assert.deepEqual(events, [{ from: PEER, callId: 'c1', video: false, replied: true }])
	} finally {
		guard.dispose()
	}
})
