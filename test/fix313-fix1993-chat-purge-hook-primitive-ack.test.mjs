// fix1993 (HB-676 addendum 207): the purge hook ack was
// judged only for false/null, so any other primitive/array
// ack resolved clearChat over secrets still on disk. Every
// primitive/array ack now refuses service/store-failed;
// void and object acks stay lawful. Fully offline.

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

for (const [label, ack] of [['zero', 0], ['empty-string', ''], ['err-string', 'ERR'], ['true', true], ['nan', NaN], ['array', []], ['false', false], ['null', null]]) {
	test(`fix1993: a purge hook ack of ${label} refuses store-failed`, async () => {
		const { chats } = makeChats(ack)
		await assert.rejects(chats.clearChat(CHAT), (err) => err.code === 'service/store-failed')
		chats.dispose()
	})
}

for (const [label, ack] of [['void', undefined], ['object', {}]]) {
	test(`fix1993 control: a ${label} purge hook ack still clears`, async () => {
		const { chats, emits } = makeChats(ack)
		await chats.clearChat(CHAT)
		assert.equal(emits.length, 1)
		chats.dispose()
	})
}
