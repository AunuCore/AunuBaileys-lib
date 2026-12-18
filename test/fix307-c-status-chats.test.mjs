// fix307-c-status-chats.test.mjs — Batch C regression tests: the
// status store's entry guards and the chats service's JID guards
// (src/services/status-store.ts, src/services/chats.ts).
//
// HB-818: makeStatusStore().saveStatus(null | undefined) threw a
//   raw TypeError from the 'content' in input discriminator, and
//   fetchStatuses(null | 42) threw a raw TypeError from the
//   for..of over a non-iterable.
// HB-855: saveStatus's discriminator checked only that the
//   content KEY exists — content: undefined was stored verbatim,
//   an entry violating the StatusEntry interface.
// HB-857: addToFavorites(['']) sent an empty-id favorite patch,
//   resolved, and emitted chats.update {id: ''}.
// HB-858: chatModify('') sent an empty-id app-state patch and
//   resolved, for every derived method (archive/pin/mute/
//   markRead/delete/clear/star).
//
// Fully offline, against a fake SessionPort.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { makeStatusStore, STATUS_BROADCAST_JID } from '../dist/esm/services/status-store.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const isInvalidRequest = hasCode('service/invalid-request')

// ---- HB-818 / HB-855: the status store ------------------------------------------------

test('HB-818: saveStatus reads non-object input as not-a-status-post', () => {
	const store = makeStatusStore()
	assert.equal(store.saveStatus(null), undefined)
	assert.equal(store.saveStatus(undefined), undefined)
	assert.equal(store.saveStatus(42), undefined)
	assert.equal(store.saveStatus('status'), undefined)
	assert.equal(store.size, 0)
})

test('HB-818: fetchStatuses reads a non-iterable batch as an empty batch', () => {
	const store = makeStatusStore()
	assert.deepEqual(store.fetchStatuses(null), [])
	assert.deepEqual(store.fetchStatuses(42), [])
	assert.deepEqual(store.fetchStatuses(undefined), [])
	// Control: a real batch still flows through the extractor.
	const saved = store.fetchStatuses([
		{ id: 's1', chatId: STATUS_BROADCAST_JID, from: '628111@s.whatsapp.net', timestamp: 5, content: { text: 'hi' } }
	])
	assert.equal(saved.length, 1)
	assert.equal(store.size, 1)
})

test('HB-855: saveStatus refuses a direct entry whose content is not a content object', () => {
	// Batch 3.0.26 item 114 (HB-974 addendum 63) binds the
	// direct author to the user domain — the fixture author is
	// a user address now; the content-object verdicts are the
	// recorded HB-855 ones.
	const store = makeStatusStore()
	const author = '628111@s.whatsapp.net'
	assert.throws(() => store.saveStatus({ id: 'x', author, timestamp: 5, content: undefined }), isInvalidRequest)
	assert.throws(() => store.saveStatus({ id: 'x', author, timestamp: 5, content: null }), isInvalidRequest)
	assert.throws(() => store.saveStatus({ id: 'x', author, timestamp: 5, content: 'text' }), isInvalidRequest)
	assert.throws(() => store.saveStatus({ id: 'x', author, timestamp: 5, content: {} }), isInvalidRequest)
	assert.equal(store.size, 0, 'no corrupt entry was stored')
	// Control: a valid direct entry saves and reads back intact.
	const entry = store.saveStatus({ id: 'x', author, timestamp: 5, content: { text: 'hi' } })
	assert.equal(entry.id, 'x')
	assert.deepEqual(store.getStatuses(author)[0].content, { text: 'hi' })
	// Control: the recorded id/author guard is unchanged.
	assert.throws(() => store.saveStatus({ id: '', author, timestamp: 5, content: { text: 'hi' } }), hasCode('runtime/status-invalid-entry'))
})

// ---- HB-857 / HB-858: chats JID guards -----------------------------------------------------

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

const makeChats = () => {
	const port = new FakePort()
	port.responder = () => node('iq', { type: 'result' }, [])
	const bus = new TypedBus()
	const events = []
	bus.on('chats.update', (payload) => events.push(payload))
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const chats = new ChatsService(port, bus, patcher)
	return { port, events, chats }
}

test('HB-857: favorites refuse an empty or non-string chat id before any patch is built', async () => {
	const { port, events, chats } = makeChats()
	await assert.rejects(() => chats.addToFavorites(['']), isInvalidRequest)
	await assert.rejects(() => chats.addToFavorites(['628222@s.whatsapp.net', '']), isInvalidRequest)
	await assert.rejects(() => chats.removeFromFavorites([null]), isInvalidRequest)
	assert.equal(port.queries.length, 0, 'no patch reached the wire')
	assert.deepEqual(events, [], 'no chats.update was emitted')
	// Control: a valid id patches and emits exactly as before.
	await chats.addToFavorites(['628222@s.whatsapp.net'])
	assert.equal(port.queries.length, 1)
	assert.deepEqual(events, [{ chats: [{ id: '628222@s.whatsapp.net', favorite: true }] }])
})

test('HB-858: chatModify and every derived method refuse an empty chat JID', async () => {
	const { port, events, chats } = makeChats()
	await assert.rejects(() => chats.chatModify('', { archive: true }), isInvalidRequest)
	await assert.rejects(() => chats.archiveChat('', true), isInvalidRequest)
	await assert.rejects(() => chats.pinChat('', true), isInvalidRequest)
	await assert.rejects(() => chats.muteChat('', null), isInvalidRequest)
	await assert.rejects(() => chats.markChatRead('', true), isInvalidRequest)
	await assert.rejects(() => chats.deleteChat(''), isInvalidRequest)
	await assert.rejects(() => chats.clearChat(''), isInvalidRequest)
	await assert.rejects(() => chats.starMessage('', 'm1', true), isInvalidRequest)
	assert.equal(port.queries.length, 0, 'no patch reached the wire')
	assert.deepEqual(events, [], 'no chats.update was emitted')
	// Control: a valid JID modifies exactly as before.
	await chats.archiveChat('628222@s.whatsapp.net', true)
	assert.equal(port.queries.length, 1)
	assert.deepEqual(events, [{ chats: [{ id: '628222@s.whatsapp.net', archived: true }] }])
})
