// fix324-groups-disposed-latch.test.mjs — batch 3.0.24
// item 55 (HB-631 addendum 4, MEDIUM): group/community/chat
// services kept working after dispose() — queries departed
// and emits published from disposed services, and
// ChatsService never disposed the patcher it owns. The
// disposed latch now refuses every L5 method with
// service/disposed, silences emits, and disposes an owned
// patcher. Trials fail without the fix; controls pin the
// live and restarted lifecycles.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'

const GROUP = '120363000000000111@g.us'
const CHAT = '628111@s.whatsapp.net'
const hasCode = (code) => (err) => err && err.code === code
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const iqResult = (content) => node('iq', { type: 'result' }, content)

const makeQueryPort = () => {
	let queries = 0
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async (stanza) => {
			queries += 1
			const child = stanza.content?.[0]
			if (child?.tag === 'participating') {
				return iqResult([node('groups', {}, []), node('communities', {}, [])])
			}

			return iqResult([])
		}
	}
	return { port, queries: () => queries }
}

test('item 55: groups methods refuse after dispose and depart no query or emit', async () => {
	const { port, queries } = makeQueryPort()
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push(payload))
	const groups = new GroupsService(port, bus)
	await groups.updateSubject(GROUP, 'Live subject')
	assert.equal(queries(), 1)
	assert.equal(events.length, 1)

	groups.dispose()
	const settledQueries = queries()
	await assert.rejects(() => groups.updateSubject(GROUP, 'Disposed subject'), hasCode('service/disposed'))
	await assert.rejects(() => groups.getGroupMetadata(GROUP), hasCode('service/disposed'))
	await assert.rejects(() => groups.fetchAllParticipating(), hasCode('service/disposed'))
	await assert.rejects(() => groups.leaveGroup(GROUP), hasCode('service/disposed'))
	assert.equal(queries(), settledQueries, 'no query departs from a disposed service')
	assert.equal(events.length, 1, 'no emit publishes from a disposed service')

	groups.start()
	await groups.updateSubject(GROUP, 'Restarted subject')
	assert.equal(events.length, 2, 'start() clears the latch')
	groups.dispose()
})

test('item 55: community methods refuse after dispose', async () => {
	const { port, queries } = makeQueryPort()
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push(payload))
	const communities = new CommunitiesService(port, bus)
	await communities.communityUpdateSubject(GROUP, 'Live community')
	const liveQueries = queries()
	assert.ok(liveQueries > 0)

	communities.dispose()
	await assert.rejects(() => communities.communityUpdateSubject(GROUP, 'Disposed'), hasCode('service/disposed'))
	await assert.rejects(() => communities.communityFetchAllParticipating(), hasCode('service/disposed'))
	await assert.rejects(() => communities.communityLeave(GROUP), hasCode('service/disposed'))
	assert.equal(queries(), liveQueries, 'no query departs from a disposed service')
	const settledEvents = events.length

	communities.start()
	await communities.communityUpdateSubject(GROUP, 'Restarted community')
	assert.ok(events.length > settledEvents, 'start() clears the latch')
	communities.dispose()
})

test('item 55: chats refuse after dispose; an injected patcher is not disposed by the service', async () => {
	let applies = 0
	let patcherDisposals = 0
	const patcher = {
		applyPatch: async () => {
			applies += 1
		},
		dispose: () => {
			patcherDisposals += 1
		}
	}
	const bus = new TypedBus()
	const events = []
	bus.on('chats.update', (payload) => events.push(payload))
	const chats = new ChatsService({ onNode: () => () => {}, sendNode: () => {}, query: async () => iqResult([]) }, bus, patcher)
	await chats.archiveChat(CHAT, true)
	assert.equal(applies, 1)
	assert.equal(events.length, 1)

	chats.dispose()
	assert.equal(patcherDisposals, 0, 'a host-injected patcher stays the host lifecycle')
	await assert.rejects(() => chats.archiveChat(CHAT, false), hasCode('service/disposed'))
	await assert.rejects(() => chats.chatModify(CHAT, { pin: true }), hasCode('service/disposed'))
	assert.equal(applies, 1, 'no patch departs from a disposed service')
	assert.equal(events.length, 1, 'no emit publishes from a disposed service')

	chats.start()
	await chats.archiveChat(CHAT, false)
	assert.equal(applies, 2, 'start() clears the latch')
	chats.dispose()
})

test('item 55 control: a live groups service still queries and emits', async () => {
	const { port, queries } = makeQueryPort()
	const groups = new GroupsService(port, new TypedBus())
	await groups.updateSubject(GROUP, 'Control subject')
	assert.equal(queries(), 1)
	groups.dispose()
})
