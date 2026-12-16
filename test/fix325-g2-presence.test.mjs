// fix325-g2-presence.test.mjs — batch 3.0.25 G2 item 222
// (HB-676 addendum 132): presence sends discarded the async
// sendNode result — the self-echo announced a presence that
// never left, and the rejection orphaned.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { PresenceService } from '../dist/esm/services/presence.js'

const ME = '628111@s.whatsapp.net'
const PEER = '628111@s.whatsapp.net'

class FakePort {
	constructor() {
		this.sent = []
		this.handlers = new Map()
		this.sendImpl = null
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
		return this.sendImpl ? this.sendImpl(sentNode) : undefined
	}

	async query() {
		return { tag: 'iq', attrs: { type: 'result' } }
	}

	onNode(tag, handler) {
		this.handlers.set(tag, handler)
		return () => this.handlers.delete(tag)
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: ME, name: 'Tester' } }
	}
}

test('item 222: an async send failure refuses the presence update and withholds the self-echo', async () => {
	const port = new FakePort()
	port.sendImpl = () => Promise.reject(new Error('send boom'))
	const bus = new TypedBus()
	const events = []
	bus.on('presence.update', (payload) => events.push(payload))
	const presence = new PresenceService(port, bus)
	await assert.rejects(() => presence.sendPresenceUpdate('available'), (err) => err?.code === 'service/send-failed')
	assert.equal(events.length, 0, 'no self-echo for a presence that never departed')
	await assert.rejects(() => presence.presenceSubscribe(PEER), (err) => err?.code === 'service/send-failed')
	presence.dispose()
})

test('item 222: a settled async send resolves and echoes after departure', async () => {
	const port = new FakePort()
	let release
	port.sendImpl = () => new Promise((resolve) => { release = resolve })
	const bus = new TypedBus()
	const events = []
	bus.on('presence.update', (payload) => events.push(payload))
	const presence = new PresenceService(port, bus)
	const pending = presence.sendPresenceUpdate('available')
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(events.length, 0, 'the echo waits for the send to settle')
	release()
	await pending
	assert.equal(events.length, 1)
	assert.equal(events[0].id, ME)
	presence.dispose()
})
