// Massive Update event-wiring tests: every service event lit up in
// this session must be proven to fire from its real path — an outbound
// iq/app-state/Mex call that succeeded, or an inbound stanza of the
// recorded shape — against a fake SessionPort, fully offline. Dispose
// must remove every subscription: a stanza or client event arriving
// after dispose produces no new service event.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { CallsService } from '../dist/esm/services/calls.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { ClientEventBridge } from '../dist/esm/services/event-bridge.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'

// ---- fake SessionPort -------------------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
		this.signal = undefined
		this.identity = new IdentityMap()
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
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

	handlerCount(tag) {
		return this.handlers.get(tag)?.size ?? 0
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: this.me, registrationId: 42 }
	}
}

const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

const collect = (bus, names) => {
	const events = []
	for (const name of names) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	return events
}

const testKeys = () => {
	const seed = (label) => new Uint8Array(createHash('sha256').update(label).digest())
	return {
		keyId: new Uint8Array(Buffer.from('a2V5LWlk', 'base64')),
		indexKey: seed('index'),
		valueEncryptionKey: seed('enc'),
		valueMacKey: seed('vmac'),
		snapshotMacKey: seed('smac'),
		patchMacKey: seed('pmac')
	}
}

const mexResponder = (payloadByPath) => (queryNode) => {
	const queryChild = queryNode.content[0]
	const queryId = queryChild.attrs.query_id
	return iqResult([node('result', {}, JSON.stringify({ data: payloadByPath[queryId] }))])
}

const CHAT = '628222@s.whatsapp.net'
const GROUP = '12345@g.us'
const CHANNEL = '999@newsletter'

// ---- chats ------------------------------------------------------------------

test('chats.delete fires from the deleteChat app-state patch, chats.update from archive', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const bus = new TypedBus()
	const events = collect(bus, ['chats.delete', 'chats.update'])
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const chats = new ChatsService(port, bus, patcher)

	await chats.deleteChat(CHAT)
	assert.deepEqual(events, [{ name: 'chats.delete', payload: { ids: [CHAT] } }])

	await chats.archiveChat(CHAT, true)
	assert.deepEqual(events[1], { name: 'chats.update', payload: { chats: [{ id: CHAT, archived: true }] } })
})

// ---- contacts / blocklist -----------------------------------------------------

test('contacts.upsert fires after a successful contact patch', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const bus = new TypedBus()
	const events = collect(bus, ['contacts.upsert'])
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const contacts = new ContactsService(port, bus, patcher)

	await contacts.addOrEditContact(CHAT, { fullName: 'Budi Contoh', firstName: 'Budi' })
	assert.deepEqual(events, [
		{ name: 'contacts.upsert', payload: { contacts: [{ jid: CHAT, name: 'Budi Contoh', firstName: 'Budi' }] } }
	])
})

test('blocklist.set fires with the whole list from fetchBlocklist', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([node('list', {}, [node('item', { jid: '628333@s.whatsapp.net' }), node('item', { jid: '628444@s.whatsapp.net' })])])
	const bus = new TypedBus()
	const events = collect(bus, ['blocklist.set'])
	const contacts = new ContactsService(port, bus)

	const list = await contacts.fetchBlocklist()
	assert.deepEqual(list, ['628333@s.whatsapp.net', '628444@s.whatsapp.net'])
	assert.deepEqual(events, [{ name: 'blocklist.set', payload: { blocklist: ['628333@s.whatsapp.net', '628444@s.whatsapp.net'] } }])
})

// ---- groups -------------------------------------------------------------------

const groupResponse = () =>
	iqResult([
		node('group', { id: GROUP, subject: 'Grup Baru', creator: '628111@s.whatsapp.net', creation: '1700000000', size: '1' }, [
			node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' })
		])
	])

test('groups.upsert fires from createGroup with the parsed metadata', async () => {
	const port = new FakePort()
	port.responder = () => groupResponse()
	const bus = new TypedBus()
	const events = collect(bus, ['groups.upsert'])
	const groups = new GroupsService(port, bus)

	const meta = await groups.createGroup('Grup Baru', ['628111@s.whatsapp.net'])
	assert.equal(events.length, 1)
	assert.equal(events[0].name, 'groups.upsert')
	assert.equal(events[0].payload.groups[0].id, GROUP)
	assert.equal(events[0].payload.groups[0].subject, 'Grup Baru')
	assert.equal(meta.id, GROUP)
})

test('groups.update fires from updateSubject and settingUpdate', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const bus = new TypedBus()
	const events = collect(bus, ['groups.update'])
	const groups = new GroupsService(port, bus)

	await groups.updateSubject(GROUP, 'Topik Baru')
	assert.deepEqual(events, [{ name: 'groups.update', payload: { groups: [{ id: GROUP, subject: 'Topik Baru' }] } }])

	await groups.settingUpdate(GROUP, { announce: true })
	assert.deepEqual(events[1], { name: 'groups.update', payload: { groups: [{ id: GROUP, announce: true }] } })
})

test('group-participants.update fires from participantsUpdate with server outcomes', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([node('add', {}, [node('participant', { jid: CHAT }), node('participant', { jid: '628333@s.whatsapp.net', error: '403' })])])
	const bus = new TypedBus()
	const events = collect(bus, ['group-participants.update'])
	const groups = new GroupsService(port, bus)

	const outcomes = await groups.participantsUpdate(GROUP, [CHAT, '628333@s.whatsapp.net'], 'add')
	assert.equal(outcomes[1].status, '403')
	// HB-852 add. 2 (3.0.10): the event names only the participants
	// the server applied — the 403-rejected jid stays in the
	// outcomes but is no longer claimed in the update event.
	assert.deepEqual(events, [
		{ name: 'group-participants.update', payload: { id: GROUP, participants: [CHAT], action: 'add' } }
	])
})

// ---- newsletter -----------------------------------------------------------------

test('newsletter.reaction fires after the reaction stanza is accepted', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const bus = new TypedBus()
	const events = collect(bus, ['newsletter.reaction'])
	const newsletter = new NewsletterService(port, bus)

	await newsletter.reactToMessage(CHANNEL, 'MSG-1', 'love')
	assert.deepEqual(events, [{ name: 'newsletter.reaction', payload: { jid: CHANNEL, messageId: 'MSG-1', reaction: 'love' } }])
})

test('newsletter.view fires from fetchMessages with the fetched count', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node('message_updates', {}, [node('message', { server_id: '10', id: 'a' }), node('message', { server_id: '11', id: 'b' })])
		])
	const bus = new TypedBus()
	const events = collect(bus, ['newsletter.view'])
	const newsletter = new NewsletterService(port, bus)

	const refs = await newsletter.fetchMessages(CHANNEL, 2)
	assert.equal(refs.length, 2)
	assert.deepEqual(events, [{ name: 'newsletter.view', payload: { jid: CHANNEL, count: 2 } }])
})

test('newsletter-settings.update fires from a metadata update without leaking picture bytes', async () => {
	const port = new FakePort()
	port.responder = mexResponder({ '24250201037901610': { xwa2_newsletter_update: {} } })
	const bus = new TypedBus()
	const events = collect(bus, ['newsletter-settings.update'])
	const newsletter = new NewsletterService(port, bus)

	await newsletter.updateNewsletterName(CHANNEL, 'Nama Baru')
	assert.deepEqual(events, [{ name: 'newsletter-settings.update', payload: { jid: CHANNEL, settings: { name: 'Nama Baru' } } }])

	await newsletter.updateNewsletterPicture(CHANNEL, new Uint8Array([1, 2, 3]))
	assert.deepEqual(events[1].payload.settings, { picture: 'updated' })
})

test('newsletter.status fires on create and delete', async () => {
	const port = new FakePort()
	port.responder = mexResponder({
		'8823471724422422': {
			xwa2_newsletter_create: { id: CHANNEL, thread_metadata: { name: { text: 'Kanal' } } }
		},
		'30062808666639665': { xwa2_newsletter_delete_v2: {} }
	})
	const bus = new TypedBus()
	const events = collect(bus, ['newsletter.status'])
	const newsletter = new NewsletterService(port, bus)

	await newsletter.createNewsletter('Kanal')
	assert.deepEqual(events, [{ name: 'newsletter.status', payload: { jid: CHANNEL, status: 'created' } }])

	await newsletter.deleteNewsletter(CHANNEL)
	assert.deepEqual(events[1], { name: 'newsletter.status', payload: { jid: CHANNEL, status: 'deleted' } })
})

// ---- calls ----------------------------------------------------------------------

test('call fires from an inbound offer stanza; dispose removes the subscription', async () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = collect(bus, ['call'])
	const calls = new CallsService(port, bus)
	calls.start()
	assert.equal(port.handlerCount('call'), 1)

	port.emitNode('call', node('call', { from: CHAT, id: 'S1' }, [node('offer', { 'call-id': 'CALL-1' }, [node('video', {})])]))
	assert.deepEqual(events, [{ name: 'call', payload: { from: CHAT, callId: 'CALL-1', video: true, status: 'offer' } }])

	// A child without a call-id is not an event.
	port.emitNode('call', node('call', { from: CHAT, id: 'S2' }, [node('terminate', {})]))
	assert.equal(events.length, 1)

	calls.dispose()
	assert.equal(port.handlerCount('call'), 0)
	port.emitNode('call', node('call', { from: CHAT, id: 'S3' }, [node('offer', { 'call-id': 'CALL-2' }, [])]))
	assert.equal(events.length, 1)
})

test('call fires with status reject after a successful rejectCall', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const bus = new TypedBus()
	const events = collect(bus, ['call'])
	const calls = new CallsService(port, bus)

	await calls.rejectCall(CHAT, 'CALL-9')
	assert.deepEqual(events, [{ name: 'call', payload: { from: CHAT, callId: 'CALL-9', status: 'reject' } }])
})

// ---- messages: receipts, reactions, deletes, lid mapping -------------------------

class StubSignal {
	constructor(plaintext) {
		this.plaintext = plaintext
	}

	async decryptFromPeer() {
		return this.plaintext
	}

	async decryptFromGroup() {
		return this.plaintext
	}

	// HB-789 add. 2: the MessagesService constructor refuses a
	// provider without the send surface.
	async encryptForPeer(_peerId, protoBytes) {
		return { kind: 'msg', body: protoBytes }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 42 }
	}

	async processPeerBundle() {}

	// HB-789 add. 3: the constructor now requires the full
	// receive surface too, not only the send surface; the stub
	// is completed so construction reaches the behaviour under
	// test. Assertions are unchanged.
	async processGroupDistribution() {}

	async resetPeer() {}

	async ownPreKeyBundle() {
		const pub = (fill) => {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(fill, 1)
			return out
		}

		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}

	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}
}

const makeMessages = (plaintext) => {
	const port = new FakePort()
	port.signal = new StubSignal(plaintext)
	const bus = new TypedBus()
	const events = collect(bus, ['message-receipt.update', 'messages.reaction', 'messages.delete', 'lid-mapping.update', 'messages.upsert'])
	const service = new MessagesService(port, bus, { sleep: async () => {} })
	service.start()
	return { port, bus, events, service }
}

const inboundMessage = (attrs, plaintextMarker) =>
	node('message', { from: CHAT, id: 'IN-1', ...attrs }, [node('enc', { v: '2', type: 'msg' }, new Uint8Array([7, 7, 7]))])

test('message-receipt.update fires from a non-retry receipt stanza', async () => {
	const { port, events } = makeMessages(buildMessageProto({ text: 'halo' }))
	port.emitNode('receipt', node('receipt', { from: CHAT, id: 'M-9', type: 'read' }))
	await flush()
	assert.deepEqual(events, [
		{ name: 'message-receipt.update', payload: { receipts: [{ chatId: CHAT, messageId: 'M-9', type: 'read' }] } }
	])
})

test('messages.reaction fires from an inbound reaction protocol message', async () => {
	const plaintext = buildMessageProto({ reaction: { key: { chat: CHAT, id: 'TARGET-1' }, text: 'setuju' } })
	const { port, events } = makeMessages(plaintext)
	port.emitNode('message', inboundMessage({}))
	await flush()
	const reaction = events.find((entry) => entry.name === 'messages.reaction')
	assert.ok(reaction)
	assert.equal(reaction.payload.reactions[0].text, 'setuju')
	assert.equal(reaction.payload.reactions[0].key.id, 'TARGET-1')
	assert.ok(events.some((entry) => entry.name === 'messages.upsert'))
})

test('messages.delete fires from an inbound delete protocol message', async () => {
	const plaintext = buildMessageProto({ delete: { key: { chat: CHAT, id: 'TARGET-2', fromMe: false } } })
	const { port, events } = makeMessages(plaintext)
	port.emitNode('message', inboundMessage({}))
	await flush()
	const deletion = events.find((entry) => entry.name === 'messages.delete')
	assert.ok(deletion)
	assert.equal(deletion.payload.keys[0].id, 'TARGET-2')
	assert.equal(deletion.payload.keys[0].chat, CHAT)
})

test('lid-mapping.update fires when participant_alt links a lid to the sender', async () => {
	const { port, events } = makeMessages(buildMessageProto({ text: 'halo' }))
	port.emitNode('message', inboundMessage({ participant_alt: '628222999@lid' }))
	await flush()
	assert.deepEqual(events.filter((entry) => entry.name === 'lid-mapping.update'), [
		{ name: 'lid-mapping.update', payload: { mappings: [{ lid: '628222999@lid', pn: CHAT }] } }
	])
})

test('messages dispose removes every port subscription; later stanzas emit nothing', async () => {
	const { port, events, service } = makeMessages(buildMessageProto({ text: 'halo' }))
	service.dispose()
	assert.equal(port.handlerCount('message'), 0)
	assert.equal(port.handlerCount('receipt'), 0)
	port.emitNode('receipt', node('receipt', { from: CHAT, id: 'M-10', type: 'read' }))
	port.emitNode('message', inboundMessage({}))
	await flush()
	assert.deepEqual(events, [])
})

// ---- client event bridge -----------------------------------------------------------

test('bridge forwards connection and creds to connection.update / creds.update; dispose stops forwarding', () => {
	const clientBus = new TypedBus()
	const serviceBus = new TypedBus()
	const events = collect(serviceBus, ['connection.update', 'creds.update'])
	const bridge = new ClientEventBridge(clientBus, serviceBus)
	bridge.start()

	clientBus.emit('connection', { state: 'open' })
	assert.deepEqual(events, [{ name: 'connection.update', payload: { connection: 'open', isOnline: true } }])

	clientBus.emit('creds', { creds: { registrationId: 42 } })
	assert.deepEqual(events[1], { name: 'creds.update', payload: {} })

	clientBus.emit('close', { unexpected: true, reason: 'transport closed' })
	assert.deepEqual(events[2], {
		name: 'connection.update',
		payload: { connection: 'closed', isOnline: false, reason: 'transport closed' }
	})

	bridge.dispose()
	assert.equal(clientBus.listenerCount(), 0)
	clientBus.emit('connection', { state: 'open' })
	clientBus.emit('creds', { creds: { registrationId: 42 } })
	assert.equal(events.length, 3)
})
