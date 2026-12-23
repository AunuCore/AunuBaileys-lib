// fix1886 (HB-676 addendum 179): sendPresenceNode discarded
// the sendNode ack, so a port answering false/null resolved
// the presence send and the self-echo announced a presence
// that never left. A false/null ack now takes the throw
// path (service/send-failed) before any echo; a void ack
// stays lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { PresenceService } from '../dist/esm/services/presence.js'

const ME = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const makeService = (ack) => {
	const bus = new TypedBus()
	const echoes = []
	bus.on('presence.update', (payload) => echoes.push(payload))
	const port = {
		sendNode: async () => ack,
		onNode: () => () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		state: () => 'registered',
		creds: () => ({ me: { id: ME, name: 'Tester' } })
	}
	const service = new PresenceService(port, bus)
	service.start()
	return { service, echoes }
}

for (const ack of [false, null]) {
	test(`fix1886: a sendNode ack of ${String(ack)} refuses send-failed with no self-echo`, async () => {
		const { service, echoes } = makeService(ack)
		try {
			await assert.rejects(service.sendPresenceUpdate('available'), (err) => err.code === 'service/send-failed')
			assert.equal(echoes.length, 0, 'no self-echo behind a refused handoff')
			await assert.rejects(service.presenceSubscribe(PEER), (err) => err.code === 'service/send-failed')
		} finally {
			service.dispose()
		}
	})
}

test('fix1886 control: a void sendNode ack still sends and echoes', async () => {
	const { service, echoes } = makeService(undefined)
	try {
		await service.sendPresenceUpdate('available')
		assert.equal(echoes.length, 1)
		await service.presenceSubscribe(PEER)
	} finally {
		service.dispose()
	}
})
