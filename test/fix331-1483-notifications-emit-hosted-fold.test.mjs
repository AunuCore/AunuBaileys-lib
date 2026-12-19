// fix331-1483 — HB-795 addendum 105: notification emit
// ids kept the hosted server verbatim, so one sender
// stated hosted then plain produced two chats.update
// ids and two contacts.update ids for one chat/contact.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const flush = async (rounds = 6) => {
	for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve))
}

class FakePort {
	constructor() {
		this.handlers = new Map()
		this.me = { id: '628999@s.whatsapp.net', name: 'Tester' }
	}
	sendNode() {}
	async query() {
		return node('iq', { type: 'result' }, [])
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

test('fix1483: hosted and plain senders emit one folded chat/contact id', async () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const chatIds = []
	const contactIds = []
	bus.on('chats.update', (payload) => chatIds.push(...payload.chats.map((chat) => chat.id)))
	bus.on('contacts.update', (payload) => contactIds.push(...payload.contacts.map((contact) => contact.id)))
	const service = new NotificationsService(port, bus)
	service.start()
	port.emitNode('notification', node('notification', { from: '628111@hosted', id: 'N1', t: '1700000000', type: 'w:chat' }, []))
	port.emitNode('notification', node('notification', { from: '628111@s.whatsapp.net', id: 'N2', t: '1700000000', type: 'w:chat' }, []))
	port.emitNode('notification', node('notification', { from: '628111@hosted', id: 'N3', t: '1700000000', type: 'picture' }, [node('set', { id: 'pic1' })]))
	port.emitNode('notification', node('notification', { from: '628111@s.whatsapp.net', id: 'N4', t: '1700000000', type: 'picture' }, [node('set', { id: 'pic1' })]))
	await flush()
	assert.deepEqual(chatIds, ['628111@s.whatsapp.net', '628111@s.whatsapp.net'], 'one folded chat id for both spellings')
	assert.deepEqual(contactIds, ['628111@s.whatsapp.net', '628111@s.whatsapp.net'], 'one folded contact id for both spellings')
	service.dispose()
})

test('fix1483: a hosted.lid sender folds to the lid form', async () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const chatIds = []
	bus.on('chats.update', (payload) => chatIds.push(...payload.chats.map((chat) => chat.id)))
	const service = new NotificationsService(port, bus)
	service.start()
	port.emitNode('notification', node('notification', { from: '999@hosted.lid', id: 'N1', t: '1700000000', type: 'w:chat' }, []))
	await flush()
	assert.deepEqual(chatIds, ['999@lid'])
	service.dispose()
})
