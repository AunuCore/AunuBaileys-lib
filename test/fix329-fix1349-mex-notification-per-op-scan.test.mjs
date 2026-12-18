// fix329-fix1349 — HB-1072 addendum 6: the mex
// notification scan treated two distinct ops as
// candidates for one fact — the first parsed update
// ended the scan, so a stanza carrying both a
// reachout and a capping update emitted only the
// first fact, and junk of one op could spend the
// shared parse budget and starve the other. Each op
// now scans with its own budget and emits its own
// fact.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)) }
const enc = new TextEncoder()

class FakePort {
	constructor() { this.handlers = new Map() }
	sendNode() {}
	async query() { throw new Error('no query') }
	onNode(tag, handler) {
		if (!this.handlers.has(tag)) this.handlers.set(tag, new Set())
		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}
	emitNode(tag, incoming) { for (const h of [...(this.handlers.get(tag) ?? [])]) h(incoming) }
	state() { return 'registered' }
	creds() { return { me: { id: '628111@s.whatsapp.net' }, registrationId: 1 } }
	get signal() { return undefined }
	get identity() { return undefined }
}

const mexUpdate = (op, payloadObj) => node('update', { op_name: op }, enc.encode(JSON.stringify(payloadObj)))
const reachoutUpdate = () => mexUpdate('NotificationUserReachoutTimelockUpdate', { data: { xwa2_notify_account_reachout_timelock: { is_active: false } } })
const cappingUpdate = (quota) => mexUpdate('MessageCappingInfoNotification', { data: { xwa2_notify_new_chat_messages_capping_info_update: { total_quota: quota } } })
const junkReachout = () => node('update', { op_name: 'NotificationUserReachoutTimelockUpdate' }, enc.encode('not-json{{{'))
const mexStanza = (id, updates) => node('notification', { from: 's.whatsapp.net', id, type: 'mex' }, updates)

const runCase = async (label, updates) => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	bus.on('reachout-timelock.update', (p) => events.push(`reachout:${p.isActive}`))
	bus.on('message-capping.update', (p) => events.push(`capping:${p.cap ?? 'empty'}`))
	const service = new NotificationsService(port, bus)
	service.start()
	try {
		port.emitNode('notification', mexStanza(`m-${label}`, updates))
		await flush()
		return events
	} finally {
		service.dispose()
	}
}

test('HB-1072 add. 6: a stanza carrying both ops emits both facts in either order', async () => {
	assert.deepEqual(await runCase('reachout-then-capping', [reachoutUpdate(), cappingUpdate(42)]), ['reachout:false', 'capping:42'])
	assert.deepEqual(await runCase('capping-then-reachout', [cappingUpdate(42), reachoutUpdate()]), ['capping:42', 'reachout:false'])
})

test('HB-1072 add. 6: junk of one op cannot starve the other op fact', async () => {
	const events = await runCase('junk-then-capping', [...Array.from({ length: 16 }, junkReachout), cappingUpdate(42)])
	assert.deepEqual(events, ['capping:42'], 'the capping fact survives 16 junk reachout updates')
})

test('HB-1072 add. 6: single-op stanzas still emit exactly their own fact', async () => {
	assert.deepEqual(await runCase('reachout-only', [reachoutUpdate()]), ['reachout:false'])
	assert.deepEqual(await runCase('capping-only', [cappingUpdate(42)]), ['capping:42'])
})
