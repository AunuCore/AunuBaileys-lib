// Fix batch 3.0.5, fold-in #3 — phantom notification event regressions.
// HB-672 add. 2: a newsletter <update> whose <settings/> parses no
//   fields must not emit newsletter-settings.update with {}.
// HB-682 add. 1: a w:gp2 participant action (or modify) naming no
//   <participant> must not emit group-participants.update with [].
// Fully offline, against a fake SessionPort.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

class FakePort {
	constructor() {
		this.sent = []
		this.handlers = new Map()
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query() {
		throw new Error('notifications never query')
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

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net', name: 'Tester' }, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

const GROUP = '120363012345678901@g.us'
const CHANNEL = '120363000000000@newsletter'
const ACTOR = '6281111111111@s.whatsapp.net'
const ADDED = '6289999999999@s.whatsapp.net'

const makeService = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	for (const name of ['group-participants.update', 'newsletter-settings.update']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const service = new NotificationsService(port, bus)
	service.start()
	return { port, events, service }
}

// HB-1035 add. 1 (F3): the client core owns the notification ack
// and acks after the handlers ran; NotificationsService sends no
// ack of its own, so ack counts below assert 0 where they once
// counted the service's own ack per stanza.
const acksOf = (port) => port.sent.filter((entry) => entry.tag === 'ack')

const gp2 = (id, children) => node('notification', { from: GROUP, id, t: '1793000000', type: 'w:gp2', participant: ACTOR }, children)
const newsletter = (id, children) => node('notification', { from: CHANNEL, id, t: '1793000000', type: 'newsletter' }, children)

// ---- HB-672 add. 2 --------------------------------------------------------------

test('HB-672 add. 2: a newsletter update with an empty settings node emits nothing', async () => {
	const { port, events } = makeService()
	port.emitNode('notification', newsletter('F3-NL-1', [node('update', {}, [node('settings', {})])]))
	await flush()
	assert.deepEqual(events, [])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

test('HB-672 add. 2 control: a newsletter update with a parsed field still emits', async () => {
	const { port, events } = makeService()
	port.emitNode(
		'notification',
		newsletter('F3-NL-2', [node('update', {}, [node('settings', {}, [node('name', {}, 'Chan')])])])
	)
	await flush()
	assert.deepEqual(events, [{ name: 'newsletter-settings.update', payload: { jid: CHANNEL, settings: { name: 'Chan' } } }])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

// ---- HB-682 add. 1 --------------------------------------------------------------

test('HB-682 add. 1: participant actions without a participant emit nothing', async () => {
	const { port, events } = makeService()
	port.emitNode('notification', gp2('F3-GP-1', [node('add', {})]))
	port.emitNode('notification', gp2('F3-GP-2', [node('remove', {})]))
	port.emitNode('notification', gp2('F3-GP-3', [node('modify', {})]))
	await flush()
	assert.deepEqual(events, [])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})

test('HB-682 add. 1 control: a participant action with a participant still emits', async () => {
	const { port, events } = makeService()
	port.emitNode('notification', gp2('F3-GP-4', [node('add', {}, [node('participant', { jid: ADDED })])]))
	port.emitNode('notification', gp2('F3-GP-5', [node('modify', {}, [node('participant', { jid: ADDED })])]))
	await flush()
	assert.deepEqual(events, [
		{ name: 'group-participants.update', payload: { id: GROUP, participants: [ADDED], action: 'add', author: ACTOR } },
		{ name: 'group-participants.update', payload: { id: GROUP, participants: [ADDED], action: 'modify', author: ACTOR } }
	])
	assert.equal(acksOf(port).length, 0, 'no service ack; the core owns it')
})
