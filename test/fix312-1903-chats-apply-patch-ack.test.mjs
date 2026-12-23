// fix1903 (HB-676 addendum 185): ChatsService.apply discarded
// the patcher ack, so a patcher answering false/null emitted
// chats.update and resolved over a patch that never landed.
// A false/null ack now throws app-state-provider-failed before
// any emit; a void ack stays lawful. Fully offline.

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

for (const ack of [false, null]) {
	test(`fix1903: an applyPatch ack of ${String(ack)} refuses with no emit`, async () => {
		const { chats, emits } = makeChats(ack)
		await assert.rejects(chats.archiveChat(CHAT, true), (err) => err.code === 'service/app-state-provider-failed')
		assert.equal(emits.length, 0, 'no chats.update over a refused patch')
		chats.dispose()
	})
}

test('fix1903 control: a void applyPatch ack still archives and emits', async () => {
	const { chats, emits } = makeChats(undefined)
	await chats.archiveChat(CHAT, true)
	assert.equal(emits.length, 1)
	chats.dispose()
})
