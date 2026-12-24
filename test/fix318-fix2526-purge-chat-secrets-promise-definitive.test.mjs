// fix2526 (HB-676 addendum 279): a lawful ack inside a
// purgeChatSecrets hook Promise carrying a definitive
// refusal field was accepted — clear resolved over secrets
// the hook stated it failed to purge. The ack record was
// judged (fix1902/fix2114), the Promise carrying it was
// not; it now takes the same service/store-failed verdict.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ChatsService } from '../dist/esm/services/chats.js'

const CHAT = '628111@s.whatsapp.net'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const port = { query: async () => node('iq', { type: 'result' }, []) }
const definitive = (value, extra) => Object.assign(Promise.resolve(value), extra)

const makeChats = (purgeChatSecrets) => {
	const bus = new TypedBus()
	const emits = []
	bus.on('chats.update', (payload) => emits.push(payload))
	const chats = new ChatsService(port, bus, { applyPatch: async () => {} }, { purgeChatSecrets })
	return { chats, emits }
}

test('fix2526 control: a purge hook Promise with empty error spellings clears', async () => {
	const { chats, emits } = makeChats(() => definitive(undefined, { error: 0, errors: [] }))
	await chats.clearChat(CHAT)
	assert.equal(emits.length, 1)
	chats.dispose()
})

test('fix2526: a definitive purge hook Promise refuses store-failed', async () => {
	for (const extra of [{ error: 'not purged' }, { acknowledged: false }, { errors: ['not purged'] }]) {
		const { chats } = makeChats(() => definitive(undefined, extra))
		await assert.rejects(chats.clearChat(CHAT), (err) => err.code === 'service/store-failed', JSON.stringify(extra))
		chats.dispose()
	}
})

test('fix2526 contrast: a definitive ack record refuses the same way', async () => {
	const { chats } = makeChats(async () => ({ error: 'not purged' }))
	await assert.rejects(chats.clearChat(CHAT), (err) => err.code === 'service/store-failed')
	chats.dispose()
})
