// fix2114 (HB-676 addendum 247): a purge hook answering a
// definitive record ({acknowledged:false} / non-empty error)
// read as purged, resolving clear/delete over message secrets
// still on disk. It now refuses service/store-failed, so the
// caller can retry the idempotent purge. Fully offline.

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
	const chats = new ChatsService(port, bus, { applyPatch: async () => {} }, { purgeChatSecrets: async () => ack })
	return { chats, emits }
}

for (const [label, ack] of [['acknowledged-false', { acknowledged: false }], ['error', { error: 'not purged' }]]) {
	test(`fix2114: a purge hook ${label} record refuses store-failed`, async () => {
		const { chats } = makeChats(ack)
		await assert.rejects(chats.clearChat(CHAT), (err) => err.code === 'service/store-failed')
		chats.dispose()
	})
}

for (const [label, ack] of [['void', undefined], ['plain object', {}], ['acknowledged-true', { acknowledged: true }]]) {
	test(`fix2114 control: a ${label} purge hook ack still clears`, async () => {
		const { chats, emits } = makeChats(ack)
		await chats.clearChat(CHAT)
		assert.equal(emits.length, 1)
		chats.dispose()
	})
}
