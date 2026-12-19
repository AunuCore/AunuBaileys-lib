// fix326-b7-presence-hosted — batch 3.0.26 item 25
// (HB-752 addendum 5): presence judged the user class
// by the two plain server spellings, so hosted peers
// (@hosted / @hosted.lid) were dropped inbound,
// refused as targets, and a hosted session identity
// could not send presence at all. The user class now
// comes from classifyAddress. Trials fail without the
// fix; controls pin the plain forms and the refusals
// that must stay.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { PresenceService } from '../dist/esm/services/presence.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

class FakePort {
	constructor(meId = '628111@s.whatsapp.net') {
		this.sent = []
		this.handlers = new Map()
		this.meId = meId
	}

	sendNode(sent) {
		this.sent.push(sent)
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	emitNode(tag, incoming) {
		for (const handler of [...(this.handlers.get(tag) ?? [])]) {
			handler(incoming)
		}
	}

	creds() {
		return { me: { id: this.meId, name: 'Tester' } }
	}
}

const makePresence = (meId) => {
	const port = new FakePort(meId)
	const bus = new TypedBus()
	const events = []
	bus.on('presence.update', (payload) => events.push(payload))
	const presence = new PresenceService(port, bus)
	presence.start()
	return { port, presence, events }
}

test('item 25: inbound presence from hosted peers emits', () => {
	const { port, presence, events } = makePresence()
	port.emitNode('presence', node('presence', { from: '628222@hosted' }))
	port.emitNode('presence', node('presence', { from: '628333@hosted.lid', type: 'unavailable', last: '1700000000' }))
	assert.equal(events.length, 2)
	// HB-752 addendum 6 (fix1374) supersedes the emit
	// spelling: hosted peers still emit, under the folded
	// plain class id, so one peer keys one host slot.
	assert.equal(events[0].id, '628222@s.whatsapp.net')
	assert.equal(events[1].id, '628333@lid')
	presence.dispose()
})

test('item 25: a group chatstate naming a hosted participant emits', () => {
	const { port, presence, events } = makePresence()
	port.emitNode('chatstate', node('chatstate', { from: '120363000000000002@g.us', participant: '628222@hosted.lid' }, [node('composing')]))
	assert.equal(events.length, 1)
	assert.equal(events[0].id, '120363000000000002@g.us')
	assert.ok(events[0].presences['628222@lid'])
	presence.dispose()
})

test('item 25: outbound subscribe and chatstate accept hosted targets', async () => {
	const { port, presence } = makePresence()
	await presence.presenceSubscribe('628222@hosted')
	await presence.presenceSubscribe('628333@hosted.lid')
	await presence.sendPresenceUpdate('composing', '628222@hosted.lid')
	assert.deepEqual(port.sent.map((sent) => sent.attrs.to), ['628222@hosted', '628333@hosted.lid', '628222@hosted.lid'])
	presence.dispose()
})

test('item 25: a hosted session identity can send presence', async () => {
	const { port, presence } = makePresence('628111@hosted')
	await presence.sendPresenceUpdate('available')
	assert.equal(port.sent.length, 1)
	presence.dispose()
})

test('item 25: controls — plain forms emit, group/newsletter targets still refuse', async () => {
	const { port, presence, events } = makePresence()
	port.emitNode('presence', node('presence', { from: '628222@s.whatsapp.net' }))
	assert.equal(events.length, 1)
	await assert.rejects(() => presence.presenceSubscribe('120363000000000002@g.us'), hasCode('service/invalid-request'))
	await assert.rejects(() => presence.presenceSubscribe('120363000000000111@newsletter'), hasCode('service/invalid-request'))
	presence.dispose()
})
