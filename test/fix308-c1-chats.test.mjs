// fix308-c1-chats.test.mjs — Batch C1 regression tests for release
// 3.0.8 (src/services/chats.ts):
// - HB-880: chatModify validated each key's value inside its own
//   apply branch, interleaved with the patches and events — a
//   multi-key modification applied and announced its early keys and
//   only then refused a later bad key, so the caller saw a
//   rejection for a call that had already taken effect in part.
//   All key values are now validated at the head, before the first
//   patch or event.
//
// Fully offline, against a fake SessionPort with a real
// AppStatePatcher on throwaway test keys.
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
		this.responder = null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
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
	port.responder = () => node('iq', { type: 'result' }, [])
	const bus = new TypedBus()
	const events = []
	bus.on('chats.update', (payload) => events.push({ name: 'chats.update', payload }))
	bus.on('chats.delete', (payload) => events.push({ name: 'chats.delete', payload }))
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const chats = new ChatsService(port, bus, patcher)
	return { port, events, chats }
}

const isInvalidRequest = (err) => err instanceof KernelError && err.code === 'service/invalid-request'

// ---- HB-880: validation is hoisted ahead of every apply/emit ------------------

test('HB-880: chatModify with a bad mute value after a valid archive key applies nothing and emits nothing', async () => {
	const { port, events, chats } = makeChats()
	await assert.rejects(() => chats.chatModify(CHAT, { archive: true, mute: 'bad' }), isInvalidRequest)
	assert.equal(port.queries.length, 0, 'no patch reached the wire — the archive key was NOT applied before the refusal')
	assert.deepEqual(events, [], 'no chats.update was emitted for a refused call')
})

test('HB-880: a bad boolean or star payload late in the key order also applies nothing', async () => {
	const first = makeChats()
	await assert.rejects(() => first.chats.chatModify(CHAT, { archive: true, pin: true, markRead: 'yes' }), isInvalidRequest)
	assert.equal(first.port.queries.length, 0)
	assert.deepEqual(first.events, [])

	const second = makeChats()
	await assert.rejects(
		() => second.chats.chatModify(CHAT, { pin: true, star: { messageId: '', starred: true } }),
		(err) => isInvalidRequest(err) && /star\.messageId/.test(err.message)
	)
	assert.equal(second.port.queries.length, 0, 'the valid pin key was NOT applied before the star refusal')
	assert.deepEqual(second.events, [])
})

test('HB-880 control: a fully valid multi-key modification still applies every key in order', async () => {
	const { port, events, chats } = makeChats()
	await chats.chatModify(CHAT, { archive: true, pin: true, mute: null, markRead: true, star: { messageId: 'M1', starred: true } })
	assert.ok(port.queries.length > 0, 'patches reached the wire')
	assert.deepEqual(events, [
		{ name: 'chats.update', payload: { chats: [{ id: CHAT, archived: true }] } },
		{ name: 'chats.update', payload: { chats: [{ id: CHAT, pinned: true }] } },
		{ name: 'chats.update', payload: { chats: [{ id: CHAT, muteEnd: null }] } },
		{ name: 'chats.update', payload: { chats: [{ id: CHAT, markRead: true }] } },
		{ name: 'chats.update', payload: { chats: [{ id: CHAT, star: { messageId: 'M1', starred: true, fromMe: false } }] } }
	])
})

test('HB-880 control: { delete: false } alone is a recognised modification that applies nothing', async () => {
	// HB-729 addendum 11: delete:false is recognised (like
	// archive:false) and applies nothing.
	const { port, events, chats } = makeChats()
	await chats.chatModify(CHAT, { delete: false })
	assert.equal(port.queries.length, 0)
	assert.deepEqual(events, [])
})
