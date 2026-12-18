// fix329-fix1308 — batch 3.0.29 item 41 (HB-729 addendum 52):
// chatModify refused delete+clear at the boundary (addendum
// 48) but let delete+star through — the star patch ran after
// the delete and announced a chats.update on a chat the same
// call had deleted. The combination now refuses up front,
// before any patch or event.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { ChatsService } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		return node('iq', { type: 'result' }, [])
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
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

const CHAT = '628111@s.whatsapp.net'

const makeChats = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	bus.on('chats.update', (payload) => events.push({ name: 'chats.update', payload }))
	bus.on('chats.delete', (payload) => events.push({ name: 'chats.delete', payload }))
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const chats = new ChatsService(port, bus, patcher)
	return { port, events, chats }
}

const isInvalidRequest = (err) => err instanceof KernelError && err.code === 'service/invalid-request'

test('fix1308: delete+star refuses at the boundary with nothing applied', async () => {
	const { port, events, chats } = makeChats()
	await assert.rejects(() => chats.chatModify(CHAT, { delete: true, star: { messageId: 'M1', starred: true } }), isInvalidRequest)
	assert.equal(port.queries.length, 0, 'no patch reached the wire')
	assert.deepEqual(events, [], 'no delete or update was announced')
})

test('fix1308 control: delete alone and star alone still apply', async () => {
	const first = makeChats()
	await first.chats.chatModify(CHAT, { delete: true })
	assert.ok(first.events.some((event) => event.name === 'chats.delete'))

	const second = makeChats()
	await second.chats.chatModify(CHAT, { star: { messageId: 'M1', starred: true } })
	assert.ok(second.events.some((event) => event.name === 'chats.update'))
})

test('fix1308 control: delete+clear still refuses (addendum 48 intact)', async () => {
	const { chats } = makeChats()
	await assert.rejects(() => chats.chatModify(CHAT, { delete: true, clear: true }), isInvalidRequest)
})
