// fix326-b7-notifications-last-wins — batch 3.0.26 item
// 77 (HB-795 addendum 62): the per-stanza statement
// dedupe swallowed a toggle back — true>false>true
// stopped at false. Dedupe now tracks the last
// statement per slot, so only an exact repeat of the
// immediately preceding statement dedupes. Trials fail
// without the fix; controls pin exact-duplicate
// suppression.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const GROUP = '120363000000000002@g.us'
const USER = '628222@s.whatsapp.net'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

class FakePort {
	constructor() {
		this.sent = []
		this.handlers = new Map()
	}

	sendNode(sent) {
		this.sent.push(sent)
	}

	async query() {
		throw new Error('no responder')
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
		return { me: { id: '628111@s.whatsapp.net' } }
	}
}

const makeNotifications = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	for (const name of ['groups.update', 'group-participants.update', 'blocklist.update']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const service = new NotificationsService(port, bus, {})
	service.start()
	return { port, service, events }
}

const groupStanza = (children) => node('notification', { from: GROUP, id: 'n1', type: 'w:gp2' }, children)

test('item 77: an announce toggle back emits all three statements', () => {
	const { port, service, events } = makeNotifications()
	port.emitNode('notification', groupStanza([node('announcement'), node('not_announcement'), node('announcement')]))
	const announces = events.filter((e) => e.name === 'groups.update').map((e) => e.payload.groups[0].announce)
	assert.deepEqual(announces, [true, false, true])
	service.dispose()
})

test('item 77: a subject returning to its first value emits again', () => {
	const { port, service, events } = makeNotifications()
	port.emitNode(
		'notification',
		groupStanza([
			node('subject', { subject: 'Alpha' }),
			node('subject', { subject: 'Beta' }),
			node('subject', { subject: 'Alpha' })
		])
	)
	const subjects = events.filter((e) => e.name === 'groups.update').map((e) => e.payload.groups[0].subject)
	assert.deepEqual(subjects, ['Alpha', 'Beta', 'Alpha'])
	service.dispose()
})

test('item 77: participant add>remove>add emits all three actions', () => {
	const { port, service, events } = makeNotifications()
	const participant = () => node('participant', { jid: USER })
	port.emitNode('notification', groupStanza([node('add', {}, [participant()]), node('remove', {}, [participant()]), node('add', {}, [participant()])]))
	const actions = events.filter((e) => e.name === 'group-participants.update').map((e) => e.payload.action)
	assert.deepEqual(actions, ['add', 'remove', 'add'])
	service.dispose()
})

test('item 77: blocklist block>unblock>block emits all three deltas', () => {
	const { port, service, events } = makeNotifications()
	const item = (action) => node('item', { jid: USER, action })
	port.emitNode(
		'notification',
		node('notification', { from: 's.whatsapp.net', id: 'n2', type: 'account_sync' }, [node('blocklist', {}, [item('block'), item('unblock'), item('block')])])
	)
	const actions = events.filter((e) => e.name === 'blocklist.update').map((e) => e.payload.action)
	assert.deepEqual(actions, ['block', 'unblock', 'block'])
	service.dispose()
})

test('item 77: controls — exact consecutive duplicates still dedupe to one emit', () => {
	const { port, service, events } = makeNotifications()
	port.emitNode('notification', groupStanza([node('announcement'), node('announcement'), node('subject', { subject: 'Alpha' }), node('subject', { subject: 'Alpha' })]))
	const updates = events.filter((e) => e.name === 'groups.update')
	assert.equal(updates.length, 2)
	service.dispose()
})
