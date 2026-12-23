// fix1994 (HB-676 addendum 208): ChatsService.apply judged
// the patcher ack only for false/null, so any other
// primitive/array ack emitted chats.update over a patch
// that never landed. Every primitive/array ack now refuses
// app-state-provider-failed before any emit; void and
// object acks stay lawful. Fully offline.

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
	const chats = new ChatsService(port, bus, { applyPatch: async () => ack })
	return { chats, emits }
}

for (const [label, ack] of [['zero', 0], ['empty-string', ''], ['err-string', 'ERR'], ['true', true], ['nan', NaN], ['array', []], ['false', false], ['null', null]]) {
	test(`fix1994: an applyPatch ack of ${label} refuses with no emit`, async () => {
		const { chats, emits } = makeChats(ack)
		await assert.rejects(chats.archiveChat(CHAT, true), (err) => err.code === 'service/app-state-provider-failed')
		assert.equal(emits.length, 0, 'no chats.update over a refused patch')
		chats.dispose()
	})
}

for (const [label, ack] of [['void', undefined], ['object', {}]]) {
	test(`fix1994 control: a ${label} applyPatch ack still archives and emits`, async () => {
		const { chats, emits } = makeChats(ack)
		await chats.archiveChat(CHAT, true)
		assert.equal(emits.length, 1)
		chats.dispose()
	})
}
