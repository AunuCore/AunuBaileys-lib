// fix330-fix1374 — HB-752 addendum 6 (batch 3.0.30 item 7):
// the presence emit spelling kept the verbatim server, so
// one peer announced hosted and then plain emitted two ids
// and two presences keys — a host store held two slots for
// one peer. The emit key now folds the hosted class onto
// its plain twin; outbound targets keep their stated form.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { PresenceService } from '../dist/esm/services/presence.js'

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

test('fix1374: one peer announced hosted then plain emits one id', () => {
	const { port, presence, events } = makePresence()
	port.emitNode('presence', node('presence', { from: '628222@hosted' }))
	port.emitNode('presence', node('presence', { from: '628222@s.whatsapp.net', type: 'unavailable', last: '1700000000' }))
	assert.equal(events.length, 2)
	assert.equal(events[0].id, '628222@s.whatsapp.net')
	assert.equal(events[1].id, '628222@s.whatsapp.net', 'both announcements key the same host slot')
	assert.deepEqual(Object.keys(events[0].presences), ['628222@s.whatsapp.net'])
	assert.deepEqual(Object.keys(events[1].presences), ['628222@s.whatsapp.net'])
	presence.dispose()
})

test('fix1374: the LID spellings fold onto lid', () => {
	const { port, presence, events } = makePresence()
	port.emitNode('presence', node('presence', { from: '628333@hosted.lid' }))
	port.emitNode('presence', node('presence', { from: '628333:2@lid' }))
	assert.deepEqual(events.map((event) => event.id), ['628333@lid', '628333@lid'])
	presence.dispose()
})

test('fix1374: a group chatstate actor folds onto the plain class key', () => {
	const { port, presence, events } = makePresence()
	port.emitNode('chatstate', node('chatstate', { from: '120363000000000002@g.us', participant: '628222@hosted.lid' }, [node('composing')]))
	port.emitNode('chatstate', node('chatstate', { from: '120363000000000002@g.us', participant: '628222@lid' }, [node('paused')]))
	assert.equal(events.length, 2)
	assert.ok(events[0].presences['628222@lid'])
	assert.ok(events[1].presences['628222@lid'], 'the typer keys one presences slot across spellings')
	presence.dispose()
})

test('fix1374 control: outbound targets keep their stated hosted form', async () => {
	const { port, presence } = makePresence()
	await presence.presenceSubscribe('628222@hosted')
	await presence.sendPresenceUpdate('composing', '628222@hosted.lid')
	assert.deepEqual(port.sent.map((sent) => sent.attrs.to), ['628222@hosted', '628222@hosted.lid'])
	presence.dispose()
})

test('fix1374 control: a hosted session identity still sends and echoes under the folded id', async () => {
	const { port, presence, events } = makePresence('628111@hosted')
	await presence.sendPresenceUpdate('available')
	assert.equal(port.sent.length, 1)
	assert.equal(events.at(-1).id, '628111@s.whatsapp.net')
	presence.dispose()
})
