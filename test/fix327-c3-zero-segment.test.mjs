// fix327-c3-zero-segment — batch 3.0.27 item 72
// (HB-849 addendum 34): a group segment of "0" was
// accepted as a canonical id on every surface — the
// parser fabricated metadata for 0@g.us, metadata
// queries departed to the ghost group, chatModify
// indexed patches to it, and a w:gp2 stanza from it
// passed the sender gate and emitted. A "0" segment
// (the group segment or the legacy creator segment)
// now refuses at the group/community choke points and
// their chat/sender mirrors. Trials fail without the
// fix; controls pin ordinary and legacy ids.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService, parseGroupNode } from '../dist/esm/services/groups.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const ACTOR = '628111@s.whatsapp.net'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const iq = (content = []) => node('iq', { type: 'result' }, content)
const groupNode = (id) => node('group', { id, subject: 'S', creator: ACTOR, creation: '1700000000' }, [node('participant', { jid: ACTOR, type: 'superadmin' })])

const structured = (code) => (error) => error instanceof KernelError && error.code === code

class FakeQueryPort {
	constructor(handler) {
		this.handler = handler
		this.queries = []
	}

	async query(queried) {
		this.queries.push(queried)
		return this.handler(queried, this.queries.length)
	}

	onNode() {
		return () => {}
	}

	sendNode() {}

	creds() {
		return { me: { id: '628999@s.whatsapp.net' } }
	}
}

test('item 72: the parser refuses a zero group segment', () => {
	assert.throws(() => parseGroupNode(groupNode('0@g.us')), structured('groups/invalid-response'))
	assert.throws(() => parseGroupNode(groupNode('0-1700000000@g.us')), structured('groups/invalid-response'))
	assert.throws(() => parseGroupNode(groupNode('628111-0@g.us')), structured('groups/invalid-response'))
})

test('item 72: getGroupMetadata refuses 0@g.us before any query departs', async () => {
	const port = new FakeQueryPort(() => iq([groupNode('0@g.us')]))
	const service = new GroupsService(port, new TypedBus())
	await assert.rejects(service.getGroupMetadata('0@g.us'), structured('service/invalid-request'))
	await assert.rejects(service.getGroupMetadata('0'), structured('service/invalid-request'))
	assert.equal(port.queries.length, 0)
	service.dispose()
})

test('item 72: communityMetadata refuses 0@g.us before any query departs', async () => {
	const port = new FakeQueryPort(() => iq([]))
	const service = new CommunitiesService(port, new TypedBus())
	await assert.rejects(service.communityMetadata('0@g.us'), structured('service/invalid-request'))
	assert.equal(port.queries.length, 0)
	service.dispose()
})

test('item 72: chatModify refuses the ghost group chat', async () => {
	let applied = 0
	const chats = new ChatsService(new FakeQueryPort(() => iq([])), new TypedBus(), {
		applyPatch: async () => {
			applied += 1
		}
	})
	await assert.rejects(chats.chatModify('0@g.us', { archive: true }), structured('service/invalid-request'))
	assert.equal(applied, 0)
})

test('item 72: a w:gp2 stanza from 0@g.us emits nothing', () => {
	const handlers = new Map()
	const port = {
		sendNode() {},
		async query() {
			throw new Error('no responder')
		},
		onNode(tag, handler) {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		state: () => 'registered',
		creds: () => ({ me: { id: '628999@s.whatsapp.net' } })
	}
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push(payload))
	const service = new NotificationsService(port, bus, {})
	service.start()
	for (const handler of [...(handlers.get('notification') ?? [])]) {
		handler(node('notification', { from: '0@g.us', id: 'n1', type: 'w:gp2' }, [node('subject', { subject: 'Ghost' })]))
	}

	assert.equal(events.length, 0)
	service.dispose()
})

test('item 72 controls: ordinary and legacy group ids still bind', async () => {
	assert.equal(parseGroupNode(groupNode('123@g.us')).id, '123@g.us')
	assert.equal(parseGroupNode(groupNode('628111-1700000000@g.us')).id, '628111-1700000000@g.us')
	const port = new FakeQueryPort(() => iq([groupNode('123@g.us')]))
	const service = new GroupsService(port, new TypedBus())
	const metadata = await service.getGroupMetadata('123@g.us')
	assert.equal(metadata.id, '123@g.us')
	assert.equal(port.queries.length, 1)
	service.dispose()
	let applied = 0
	const chats = new ChatsService(new FakeQueryPort(() => iq([])), new TypedBus(), {
		applyPatch: async () => {
			applied += 1
		}
	})
	await chats.chatModify('123@g.us', { archive: true })
	assert.equal(applied, 1)
})
