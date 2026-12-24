// fix2525 (HB-676 addendum 278): a lawful ack inside an
// applyPatch Promise carrying a definitive refusal field
// was accepted — archive resolved and emitted over a patch
// the patcher stated never landed. The ack record was
// judged (fix1903/fix2115), the Promise carrying it was
// not; it now takes the same app-state-provider-failed
// verdict before any emit. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ChatsService } from '../dist/esm/services/chats.js'

const CHAT = '628111@s.whatsapp.net'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const port = { query: async () => node('iq', { type: 'result' }, []) }
const definitive = (value, extra) => Object.assign(Promise.resolve(value), extra)

const makeChats = (applyPatch) => {
	const bus = new TypedBus()
	const emits = []
	bus.on('chats.update', (payload) => emits.push(payload))
	const chats = new ChatsService(port, bus, { applyPatch })
	return { chats, emits }
}

test('fix2525 control: an applyPatch Promise with empty error spellings archives and emits', async () => {
	const { chats, emits } = makeChats(() => definitive(undefined, { error: 0, errors: [] }))
	await chats.archiveChat(CHAT, true)
	assert.equal(emits.length, 1)
	chats.dispose()
})

test('fix2525: a definitive applyPatch Promise refuses with no emit', async () => {
	for (const extra of [{ error: 'not landed' }, { acknowledged: false }, { errors: ['not landed'] }]) {
		const { chats, emits } = makeChats(() => definitive(undefined, extra))
		await assert.rejects(chats.archiveChat(CHAT, true), (err) => err.code === 'service/app-state-provider-failed', JSON.stringify(extra))
		assert.equal(emits.length, 0, 'no chats.update over a refused patch')
		chats.dispose()
	}
})

test('fix2525 contrast: a definitive ack record refuses the same way', async () => {
	const { chats, emits } = makeChats(async () => ({ error: 'not landed' }))
	await assert.rejects(chats.archiveChat(CHAT, true), (err) => err.code === 'service/app-state-provider-failed')
	assert.equal(emits.length, 0)
	chats.dispose()
})
