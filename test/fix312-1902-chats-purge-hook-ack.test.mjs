// fix1902 (HB-676 addendum 184): purgeChatSecrets discarded
// the purge hook ack, so a hook answering false/null let
// clearChat resolve over secrets still on disk. A false/null
// ack now takes the throw path (service/store-failed); a void
// ack stays lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ChatsService } from '../dist/esm/services/chats.js'

const CHAT = '628111@s.whatsapp.net'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const port = { query: async () => node('iq', { type: 'result' }, []) }

const makeChats = (ack) => {
	const bus = new TypedBus()
	const emits = []
	bus.on('chats.update', (payload) => emits.push(payload))
	const chats = new ChatsService(port, bus, { applyPatch: async () => {} }, {
		purgeChatSecrets: async () => ack
	})
	return { chats, emits }
}

for (const ack of [false, null]) {
	test(`fix1902: a purge hook ack of ${String(ack)} refuses store-failed`, async () => {
		const { chats } = makeChats(ack)
		await assert.rejects(chats.clearChat(CHAT), (err) => err.code === 'service/store-failed')
		chats.dispose()
	})
}

test('fix1902 control: a void purge hook ack still clears', async () => {
	const { chats, emits } = makeChats(undefined)
	await chats.clearChat(CHAT)
	assert.equal(emits.length, 1)
	chats.dispose()
})
