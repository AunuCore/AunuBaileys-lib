// fix1952 (HB-856 addendum 5): two distinct capping (or
// reachout) statements in one Mex stanza were first-wins, so
// the host stopped at the superseded cap. Sequential distinct
// statements now emit; exact repeats dedupe. Fully offline.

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

const capping = (quota) => node(
	'update',
	{ op_name: 'MessageCappingInfoNotification' },
	new TextEncoder().encode(JSON.stringify({
		data: { xwa2_notify_new_chat_messages_capping_info_update: { total_quota: quota } }
	}))
)
const mex = (children) => node('notification', { from: 's.whatsapp.net', id: 'N1', t: '1700000000', type: 'mex' }, children)

test('fix1952: two distinct quotas in one stanza both emit, in order', async () => {
	const { port, events } = makeNotifications(['message-capping.update'])
	port.emitNode('notification', mex([capping(10), capping(20)]))
	await flush()
	assert.deepEqual(events.map((e) => e.payload.cap), [10, 20])
})

test('fix1952 control: exact repeat dedupes, toggle-back emits', async () => {
	const { port, events } = makeNotifications(['message-capping.update'])
	port.emitNode('notification', mex([capping(10), capping(10), capping(20), capping(10)]))
	await flush()
	assert.deepEqual(events.map((e) => e.payload.cap), [10, 20, 10])
})

test('fix1952 control: a single quota and the quota-less fallback still work', async () => {
	const { port, events } = makeNotifications(['message-capping.update'])
	port.emitNode('notification', mex([capping(20)]))
	const noQuota = node(
		'update',
		{ op_name: 'MessageCappingInfoNotification' },
		new TextEncoder().encode(JSON.stringify({
			data: { xwa2_notify_new_chat_messages_capping_info_update: { used_quota: 3 } }
		}))
	)
	port.emitNode('notification', mex([noQuota]))
	await flush()
	assert.deepEqual(events.map((e) => e.payload), [{ cap: 20 }, {}])
})

test('fix1952: sequential reachout statements in one stanza both emit', async () => {
	const { port, events } = makeNotifications(['reachout-timelock.update'])
	const reachout = (active) => node(
		'update',
		{ op_name: 'NotificationUserReachoutTimelockUpdate' },
		new TextEncoder().encode(JSON.stringify({
			data: {
				xwa2_notify_account_reachout_timelock: active
					? { is_active: true, time_enforcement_ends: '1893456000' }
					: { is_active: false }
			}
		}))
	)
	port.emitNode('notification', mex([reachout(true), reachout(false), reachout(false)]))
	await flush()
	assert.deepEqual(events.map((e) => e.payload.isActive), [true, false])
})
