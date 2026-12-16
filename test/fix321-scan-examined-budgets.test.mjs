// fix321-scan-examined-budgets.test.mjs — 3.0.21 regression tests
// (item 11, HB-982 addendum 98): five response/stanza scans ran
// without the examined budget their sibling branches carry, so a
// valid candidate behind 20.000 junk children was still processed
// (and, for create, fully parsed per junk candidate). The budget
// counts every child examined, whatever its tag. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)
const hasCode = (code) => (error) => error?.code === code
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

const JUNK_COUNT = 20_000
const junk = (count) => Array.from({ length: count }, () => node('junk', {}))

const groupNode = (id, subject) =>
	node('group', { id, subject, creator: '628111@s.whatsapp.net', creation: '1700000000', size: '1' }, [
		node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' })
	])

const groupsWith = (content) =>
	new GroupsService({
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => iqResult(content)
	})

test('HB-982 add. 98: metadata response scan stops at the examined budget', async () => {
	const groups = groupsWith([...junk(JUNK_COUNT), groupNode('12345', 'TailMeta')])
	await assert.rejects(() => groups.getGroupMetadata('12345@g.us'), hasCode('groups/invalid-response'))
	groups.dispose()

	const control = groupsWith([...junk(100), groupNode('12345', 'NearMeta')])
	assert.equal((await control.getGroupMetadata('12345@g.us')).subject, 'NearMeta')
	control.dispose()
})

test('HB-982 add. 98: invite code scan stops at the examined budget', async () => {
	const groups = groupsWith([...junk(JUNK_COUNT), node('invite', { code: 'TAILCODE' })])
	await assert.rejects(() => groups.inviteCode('12345@g.us'), hasCode('groups/invalid-response'))
	groups.dispose()

	const control = groupsWith([...junk(100), node('invite', { code: 'NEARCODE' })])
	assert.equal(await control.inviteCode('12345@g.us'), 'NEARCODE')
	control.dispose()
})

test('HB-982 add. 98: acceptInvite scans stop at the examined budget', async () => {
	const groups = groupsWith([...junk(JUNK_COUNT), node('group', { jid: '12345@g.us' })])
	await assert.rejects(() => groups.acceptInvite('CODE1'), hasCode('groups/invalid-response'))
	await assert.rejects(() => groups.acceptInviteWithStatus('CODE1'), hasCode('groups/invalid-response'))
	groups.dispose()

	const pending = groupsWith([...junk(JUNK_COUNT), node('membership_approval_request', { jid: '12345@g.us' })])
	await assert.rejects(() => pending.acceptInviteWithStatus('CODE1'), hasCode('groups/invalid-response'))
	pending.dispose()

	const control = groupsWith([...junk(100), node('group', { jid: '12345@g.us' })])
	assert.equal(await control.acceptInvite('CODE1'), '12345@g.us')
	control.dispose()
})

const notify = async (stanza) => {
	const bus = new TypedBus()
	const events = []
	for (const name of ['groups.upsert', 'chats.upsert', 'message-capping.update']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}
	let handler
	const port = {
		onNode: (tag, fn) => {
			handler = fn
			return () => {}
		},
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: {} })
	}
	const service = new NotificationsService(port, bus)
	service.start()
	handler(stanza)
	await tick()
	service.dispose()
	return events
}

test('HB-982 add. 98: create candidate scan stops at the examined budget', async () => {
	const stanza = (children) => ({
		tag: 'notification',
		attrs: { from: 's.whatsapp.net', id: '1', type: 'w:gp2' },
		content: [{ tag: 'create', attrs: {}, content: children }]
	})
	const tail = await notify(stanza([...junk(JUNK_COUNT), groupNode('999', 'Tail')]))
	assert.deepEqual(tail, [], 'the tail group behind the budget is not upserted')

	const control = await notify(stanza([...junk(100), groupNode('999', 'Near')]))
	assert.equal(control.length, 2, 'a group within the budget still upserts')
	assert.ok(JSON.stringify(control[0].payload).includes('999@g.us'))
})

test('HB-982 add. 98: mex update scan stops at the examined budget', async () => {
	const capping = {
		tag: 'update',
		attrs: { op_name: 'MessageCappingInfoNotification' },
		content: JSON.stringify({ data: { xwa2_notify_new_chat_messages_capping_info_update: { total_quota: 7 } } })
	}
	const stanza = (children) => ({
		tag: 'notification',
		attrs: { from: 's.whatsapp.net', id: '1', type: 'mex' },
		content: children
	})
	const foreign = Array.from({ length: JUNK_COUNT }, () => ({ tag: 'update', attrs: { op_name: 'Other' }, content: '{}' }))
	const tail = await notify(stanza([...foreign, capping]))
	assert.deepEqual(tail, [], 'the capping update behind the budget is not emitted')

	const control = await notify(stanza([...foreign.slice(0, 100), capping]))
	assert.deepEqual(control, [{ name: 'message-capping.update', payload: { cap: 7 } }])
})
