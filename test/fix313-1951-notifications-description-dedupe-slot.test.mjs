// fix1951 (HB-795 addendum 141): description dedupe slots were
// keyed per descriptionId, so a toggle-back to an earlier id's
// statement in one stanza was swallowed. One slot now carries
// id+body. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}

class FakePort {
	constructor() {
		this.handlers = new Map()
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query() {
		throw new Error('fake port has no responder configured')
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) this.handlers.set(tag, new Set())
		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	emitNode(tag, incoming) {
		for (const handler of [...(this.handlers.get(tag) ?? [])]) handler(incoming)
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: this.me, registrationId: 42 }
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

const makeNotifications = (eventNames) => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	for (const name of eventNames) bus.on(name, (payload) => events.push({ name, payload }))
	const service = new NotificationsService(port, bus)
	service.start()
	return { port, events, service }
}

const GID = '120363000000000000@g.us'
const desc = (id, body) => node('description', { id }, [node('body', {}, body)])
const gp2 = (children) => node('notification', { from: GID, id: 'N1', t: '1700000000', type: 'w:gp2' }, children)

test('fix1951: toggle-back to the same id emits all three statements', async () => {
	const { port, events } = makeNotifications(['groups.update'])
	port.emitNode('notification', gp2([desc('id1', 'Alpha'), desc('id2', 'Beta'), desc('id1', 'Alpha')]))
	await flush()
	assert.deepEqual(
		events.map((e) => [e.payload.groups[0].descriptionId, e.payload.groups[0].description]),
		[['id1', 'Alpha'], ['id2', 'Beta'], ['id1', 'Alpha']]
	)
})

test('fix1951 control: an exact repeat still dedupes, a new id emits', async () => {
	const { port, events } = makeNotifications(['groups.update'])
	port.emitNode('notification', gp2([desc('id1', 'Alpha'), desc('id1', 'Alpha'), desc('id3', 'Alpha')]))
	await flush()
	assert.deepEqual(
		events.map((e) => e.payload.groups[0].descriptionId),
		['id1', 'id3']
	)
})

test('fix1951: delete toggle-back also emits', async () => {
	const { port, events } = makeNotifications(['groups.update'])
	port.emitNode('notification', gp2([
		node('description', { id: 'id1', delete: 'true' }),
		desc('id2', 'Beta'),
		node('description', { id: 'id1', delete: 'true' })
	]))
	await flush()
	assert.equal(events.length, 3)
	assert.equal(events[0].payload.groups[0].description, null)
	assert.equal(events[2].payload.groups[0].description, null)
})
