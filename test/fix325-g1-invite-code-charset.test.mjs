// fix325-g1-invite-code-charset.test.mjs — batch 3.0.25 G1
// item 200 (HB-939 addendum 1): invite codes carried no charset binding — a code with /, ? or # was returned and emitted verbatim
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const GROUP = '120363000000000111@g.us'
const hasCode = (code) => (err) => err && err.code === code
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

const makeGroups = (code) => {
	let queries = 0
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => {
			queries += 1
			return node('iq', { type: 'result' }, [node('invite', { code })])
		}
	}
	return { groups: new GroupsService(port, new TypedBus()), queries: () => queries }
}

test('item 200: a malformed response code is not returned', async () => {
	const { groups } = makeGroups('a/b?x#y%2e')
	await assert.rejects(() => groups.inviteCode(GROUP), hasCode('groups/invalid-response'))
	groups.dispose()
})

test('item 200 control: a recorded-charset code returns', async () => {
	const { groups } = makeGroups('AbC_123-xyz')
	assert.equal(await groups.inviteCode(GROUP), 'AbC_123-xyz')
	groups.dispose()
})

test('item 200: a malformed outbound code refuses before any query', async () => {
	const { groups, queries } = makeGroups('AbC123')
	await assert.rejects(() => groups.acceptInvite('a/b'), hasCode('service/invalid-request'))
	await assert.rejects(() => groups.getInviteInfo('a?x#y'), hasCode('service/invalid-request'))
	assert.equal(queries(), 0)
	groups.dispose()
	const communities = new CommunitiesService(
		{ onNode: () => () => {}, sendNode: () => {}, query: async () => node('iq', { type: 'result' }, []) },
		new TypedBus()
	)
	await assert.rejects(() => communities.communityAcceptInvite('a/b'), hasCode('service/invalid-request'))
	communities.dispose()
})

test('item 200: a malformed notification code emits nothing', async () => {
	const handlers = new Map()
	const port = {
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode: () => {}
	}
	const bus = new TypedBus()
	const updates = []
	bus.on('groups.update', (payload) => updates.push(payload))
	const service = new NotificationsService(port, bus)
	service.start()
	const emitInvite = async (code, id) => {
		handlers.get('notification')?.(
			node('notification', { type: 'w:gp2', from: GROUP, id, t: '1700000002' }, [node('invite', code === undefined ? {} : { code })])
		)
		await tick()
	}
	await emitInvite('a/b?x', 'N1')
	assert.equal(updates.length, 0, 'present-but-malformed states no code')
	await emitInvite('AbC123', 'N2')
	assert.equal(updates.length, 1, 'control: a recorded code emits')
	assert.equal(updates[0].groups[0].inviteCode, 'AbC123')
	await emitInvite(undefined, 'N3')
	assert.equal(updates.length, 2)
	assert.equal(updates[1].groups[0].inviteCode, null, 'control: an absent code still revokes')
	service.dispose()
})
