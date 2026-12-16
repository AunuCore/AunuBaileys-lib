// fix307-c-notifications.test.mjs — Batch C regression tests:
// strict parsing of server-supplied counts that are surfaced to
// the host as facts (src/services/notifications.ts).
//
// HB-856: parseMexNotification collapsed a non-numeric or
//   negative total_quota to a fabricated cap: 0 through
//   sanitizeInt ("abc" -> {cap: 0}, -5 -> {cap: 0}).
// HB-859: parseAccountSync's disappearing_mode branch did the
//   same for duration/t, fabricating the callback pair (0, 0)
//   plus a creds.update emit for garbage attributes.
//
// A value that is not a finite non-negative number (or a string
// parsing to one) now skips the update entirely; valid values
// behave exactly as before. Fully offline, against a fake
// SessionPort.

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
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query() {
		throw new Error('fake port has no responder configured')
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

const makeNotifications = (options) => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	for (const name of ['message-capping.update', 'creds.update']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const service = new NotificationsService(port, bus, options)
	service.start()
	return { port, events, service }
}

const notif = (id, from, type, content) => node('notification', { from, id, t: '1700000000', type }, content)

const mexNotif = (id, quota) => {
	const payload = { total_quota: quota, used_quota: 3 }
	const body = JSON.stringify({ data: { xwa2_notify_new_chat_messages_capping_info_update: payload } })
	return notif(id, 's.whatsapp.net', 'mex', [
		node('update', { op_name: 'MessageCappingInfoNotification' }, new TextEncoder().encode(body))
	])
}

// ---- HB-856: message capping quota ------------------------------------------------------

test('HB-856: a non-numeric or negative total_quota emits no capping update at all', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', mexNotif('N-C1', 'abc'))
	port.emitNode('notification', mexNotif('N-C2', -5))
	port.emitNode('notification', mexNotif('N-C3', '-5'))
	port.emitNode('notification', mexNotif('N-C4', '12.9x'))
	await flush()
	assert.deepEqual(events, [])
})

test('HB-856 control: valid quotas still emit their exact cap; an absent quota keeps the empty update', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', mexNotif('N-C5', 500))
	port.emitNode('notification', mexNotif('N-C6', '500'))
	const noQuota = JSON.stringify({ data: { xwa2_notify_new_chat_messages_capping_info_update: { used_quota: 3 } } })
	port.emitNode(
		'notification',
		notif('N-C7', 's.whatsapp.net', 'mex', [
			node('update', { op_name: 'MessageCappingInfoNotification' }, new TextEncoder().encode(noQuota))
		])
	)
	await flush()
	assert.deepEqual(events, [
		{ name: 'message-capping.update', payload: { cap: 500 } },
		{ name: 'message-capping.update', payload: { cap: 500 } },
		{ name: 'message-capping.update', payload: {} }
	])
})

// ---- HB-859: disappearing_mode ----------------------------------------------------------------

const accountSync = (id, attrs) => notif(id, 's.whatsapp.net', 'account_sync', [node('disappearing_mode', attrs)])

test('HB-859: a malformed disappearing_mode duration or t produces no callback and no emit', async () => {
	const modes = []
	const { port, events } = makeNotifications({ onDisappearingMode: (duration, t) => modes.push([duration, t]) })
	port.emitNode('notification', accountSync('N-D1', { duration: 'abc', t: 'xyz' }))
	port.emitNode('notification', accountSync('N-D2', { duration: '-5' }))
	port.emitNode('notification', accountSync('N-D3', { duration: '86400', t: 'xyz' }))
	await flush()
	assert.deepEqual(modes, [])
	assert.deepEqual(events, [])
})

test('HB-859 control: valid values flow exactly as before; absent t keeps the 0 default; absent duration stays silent', async () => {
	const modes = []
	const { port, events } = makeNotifications({ onDisappearingMode: (duration, t) => modes.push([duration, t]) })
	port.emitNode('notification', accountSync('N-D4', { duration: '86400', t: '1700000000' }))
	port.emitNode('notification', accountSync('N-D5', { duration: '86400' }))
	port.emitNode('notification', accountSync('N-D6', { t: '1700000000' }))
	await flush()
	assert.deepEqual(modes, [
		[86400, 1700000000],
		[86400, 0]
	])
	assert.deepEqual(events, [
		{ name: 'creds.update', payload: { changed: ['defaultDisappearingMode'] } },
		{ name: 'creds.update', payload: { changed: ['defaultDisappearingMode'] } }
	])
})
