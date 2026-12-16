// fix315-m-groups.test.mjs — 3.0.15 regression tests (heartbeat
// run-2564, groups/chats/notifications focus):
// - HB-851 add. 3: updateSubject / participantsUpdate /
//   acceptInvite guards were length-only, so whitespace-only
//   subject/participant/code departed verbatim and resolved.
// - HB-849 add. 5: normalizeGroupId / normalizeId accepted any
//   '@'-carrying id — wrong domain or multi-@ departed as a
//   group query and keyed the cache with an unmatchable id.
// - HB-1018 add. 2: participantIdOf returned whitespace-only
//   jid/lid verbatim, so a ghost participant was emitted and
//   entered the roster.
// Fully offline; fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService, parseGroupNode } from '../dist/esm/services/groups.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const hasCode = (code) => (error) => error?.code === code
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

const makeHarness = (responder) => {
	const queries = []
	const handlers = new Map()
	const port = {
		query: async (node) => {
			queries.push(node)
			return responder ? responder(node) : { tag: 'iq', attrs: {} }
		},
		onNode: (tag, fn) => {
			handlers.set(tag, fn)
			return () => handlers.delete(tag)
		},
		sendNode: (node) => {
			queries.push(node)
		}
	}
	return { queries, handlers, port, bus: new TypedBus() }
}

test('HB-851 add. 3: whitespace-only subject/participant/invite code are refused before any query', async () => {
	const h = makeHarness()
	const groups = new GroupsService(h.port, h.bus)
	await assert.rejects(() => groups.updateSubject('111@g.us', ' '), hasCode('service/invalid-request'))
	await assert.rejects(
		() => groups.participantsUpdate('111@g.us', [' '], 'add'),
		hasCode('service/invalid-request')
	)
	await assert.rejects(() => groups.acceptInvite(' '), hasCode('service/invalid-request'))
	assert.equal(h.queries.length, 0, 'no stanza departed')
	// Controls: the createGroup/community guards already refused.
	await assert.rejects(() => groups.createGroup(' ', ['6281281@s.whatsapp.net']), hasCode('service/invalid-request'))
	const communities = new CommunitiesService(h.port, h.bus)
	await assert.rejects(
		() => communities.communityUpdateSubject('111@g.us', ' '),
		hasCode('service/invalid-request')
	)
})

test('HB-849 add. 5: wrong-domain and multi-@ group/community ids are refused; bare ids still normalize', async () => {
	const h = makeHarness()
	const groups = new GroupsService(h.port, h.bus)
	await assert.rejects(() => groups.updateSubject('123@newsletter', 'Hi'), hasCode('service/invalid-request'))
	await assert.rejects(() => groups.leaveGroup('123@g.us@evil.example'), hasCode('service/invalid-request'))
	const communities = new CommunitiesService(h.port, h.bus)
	await assert.rejects(
		() => communities.communityUpdateSubject('6281281@s.whatsapp.net', 'Hi'),
		hasCode('service/invalid-request')
	)
	assert.equal(h.queries.length, 0, 'no stanza departed')
	// Control: a bare id still keys as the full @g.us jid.
	await groups.updateSubject('123', 'Hi')
	assert.equal(h.queries.at(-1).attrs.to, '123@g.us')
})

test('HB-1018 add. 2: whitespace-only participant attributes name no participant', async () => {
	const h = makeHarness()
	const events = []
	h.bus.on('group-participants.update', (payload) => events.push(payload))
	h.bus.on('group.join-request', (payload) => events.push(payload))
	const notifications = new NotificationsService(h.port, h.bus)
	notifications.start()
	await h.handlers.get('notification')({
		tag: 'notification',
		attrs: { from: '111@g.us', id: 'n1', type: 'w:gp2', participant: '6281281@s.whatsapp.net' },
		content: [
			{ tag: 'add', attrs: {}, content: [{ tag: 'participant', attrs: { jid: ' ' } }] },
			{ tag: 'request', attrs: { jid: '  ' } }
		]
	})
	await tick()
	assert.deepEqual(events, [], 'no ghost participant emitted')
	const meta = parseGroupNode({
		tag: 'group',
		attrs: { id: '111@g.us', subject: 'G' },
		content: [
			{ tag: 'participant', attrs: { jid: ' ' } },
			{ tag: 'participant', attrs: { lid: ' ' } },
			{ tag: 'participant', attrs: { jid: '6281281@s.whatsapp.net' } }
		]
	})
	assert.deepEqual(
		meta.participants.map((participant) => participant.id),
		['6281281@s.whatsapp.net']
	)
	// Control: a real participant is still emitted.
	await h.handlers.get('notification')({
		tag: 'notification',
		attrs: { from: '111@g.us', id: 'n2', type: 'w:gp2', participant: '6281281@s.whatsapp.net' },
		content: [{ tag: 'add', attrs: {}, content: [{ tag: 'participant', attrs: { jid: '6282282@s.whatsapp.net' } }] }]
	})
	await tick()
	assert.equal(events.length, 1)
	notifications.dispose()
})
