// fix325-g1-focus4-unknown-keys.test.mjs — batch 3.0.25 G1
// item 73 (HB-729 addendum 21): typo keys on the remaining focus-4 object surfaces were dropped silently — a dirty callback never registered, a fresh typo served cache, an expiration vanished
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
const groupResult = (subject) =>
	node('iq', { type: 'result' }, [node('group', { id: '120363000000000111', subject, size: '1' }, [node('participant', { jid: '628111@s.whatsapp.net' })])])

const makePort = () => {
	let queries = 0
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => {
			queries += 1
			return groupResult('Subjek')
		}
	}
	return { port, queries: () => queries }
}

test('item 73: a typo GroupsService option key refuses at construction', () => {
	const { port } = makePort()
	assert.throws(() => new GroupsService(port, new TypedBus(), { metadataCacheSise: 10 }), hasCode('service/invalid-request'))
	const groups = new GroupsService(port, new TypedBus(), { metadataCacheSize: 10 })
	groups.dispose()
})

test('item 73: a typo fresh key refuses instead of serving cache', async () => {
	const { port, queries } = makePort()
	const groups = new GroupsService(port, new TypedBus())
	await groups.getGroupMetadata(GROUP)
	assert.equal(queries(), 1)
	await assert.rejects(() => groups.getGroupMetadata(GROUP, { fres: true }), hasCode('service/invalid-request'))
	const fresh = await groups.getGroupMetadata(GROUP, { fresh: true })
	assert.equal(fresh.subject, 'Subjek', 'control: the recorded key fetches fresh')
	assert.equal(queries(), 2)
	groups.dispose()
})

test('item 73: a typo NotificationsService option key refuses at construction', () => {
	const port = { onNode: () => () => {}, sendNode: () => {} }
	assert.throws(() => new NotificationsService(port, new TypedBus(), { onAppStateDiry: () => {} }), hasCode('service/invalid-request'))
	const service = new NotificationsService(port, new TypedBus(), { onAppStateDirty: () => {} })
	service.dispose()
})

test('item 73: a typo inviteMessage key refuses before any query', async () => {
	const { port, queries } = makePort()
	const communities = new CommunitiesService(port, new TypedBus())
	await assert.rejects(
		() =>
			communities.communityAcceptInviteV4(
				{ chat: '628111@s.whatsapp.net' },
				{ groupJid: GROUP, inviteCode: 'AbC123', inviteExpiraton: 1700000000 }
			),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		() =>
			communities.communityAcceptInviteV4(
				{ chat: '628111@s.whatsapp.net', partcipant: '628222@s.whatsapp.net' },
				{ groupJid: GROUP, inviteCode: 'AbC123' }
			),
		hasCode('service/invalid-request')
	)
	assert.equal(queries(), 0, 'no accept departs')
	communities.dispose()
})
