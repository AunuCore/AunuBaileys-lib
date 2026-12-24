// fix2115 (HB-676 addendum 248): a patcher answering a
// definitive record ({acknowledged:false} / non-empty error)
// read as landed, emitting chats.update over a patch the
// server never took. It now refuses app-state-provider-failed
// before any emit. Fully offline.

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

for (const [label, ack] of [['acknowledged-false', { acknowledged: false }], ['error', { error: 'not landed' }]]) {
	test(`fix2115: an applyPatch ${label} record refuses with no emit`, async () => {
		const { chats, emits } = makeChats(ack)
		await assert.rejects(chats.archiveChat(CHAT, true), (err) => err.code === 'service/app-state-provider-failed')
		assert.equal(emits.length, 0, 'no chats.update over a refused patch')
		chats.dispose()
	})
}

for (const [label, ack] of [['void', undefined], ['plain object', {}], ['acknowledged-true', { acknowledged: true }]]) {
	test(`fix2115 control: a ${label} applyPatch ack still archives and emits`, async () => {
		const { chats, emits } = makeChats(ack)
		await chats.archiveChat(CHAT, true)
		assert.equal(emits.length, 1)
		chats.dispose()
	})
}
