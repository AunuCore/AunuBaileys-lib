// fix2030 (HB-676 addendum 231): sendPresenceNode judged
// only a false/null ack — a primitive/array ack resolved
// the send and the self-echo announced a presence that
// never left. Only a void or non-array object ack is
// lawful now, refused before any echo. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { PresenceService } from '../dist/esm/services/presence.js'

const ME = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const label = (ack) => (Array.isArray(ack) ? 'array' : `${typeof ack}:${String(ack)}`)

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

for (const ack of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix2030: a sendNode ack of ${label(ack)} refuses send-failed with no self-echo`, async () => {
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

test('fix2030 control: void and object sendNode acks still send and echo', async () => {
	for (const ack of [undefined, { id: 'M1' }]) {
		const { service, echoes } = makeService(ack)
		try {
			await service.sendPresenceUpdate('available')
			assert.equal(echoes.length, 1)
			await service.presenceSubscribe(PEER)
		} finally {
			service.dispose()
		}
	}
})
