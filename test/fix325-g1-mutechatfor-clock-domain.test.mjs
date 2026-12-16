// fix325-g1-mutechatfor-clock-domain.test.mjs — batch 3.0.25 G1
// item 205 (HB-897 addendum 11): muteChatFor accepted nowSeconds=0 — a mute ending in 1970 was emitted as a success
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { ChatsService } from '../dist/esm/services/chats.js'

const CHAT = '628111@s.whatsapp.net'
const hasCode = (code) => (err) => err && err.code === code
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const makeChats = () => {
	let patches = 0
	const bus = new TypedBus()
	const events = []
	bus.on('chats.update', (payload) => events.push(payload))
	const chats = new ChatsService(
		{ onNode: () => () => {}, sendNode: () => {}, query: async () => node('iq', { type: 'result' }, []) },
		bus,
		{
			applyPatch: async () => {
				patches += 1
			}
		}
	)
	return { chats, events, patches: () => patches }
}

test('item 205: nowSeconds=0 refuses before any patch or emit', async () => {
	const { chats, events, patches } = makeChats()
	await assert.rejects(() => chats.muteChatFor(CHAT, 3600, 0), hasCode('service/invalid-request'))
	assert.equal(patches(), 0)
	assert.equal(events.length, 0)
	chats.dispose()
})

test('item 205: a now past the epoch ceiling refuses', async () => {
	const { chats, patches } = makeChats()
	await assert.rejects(() => chats.muteChatFor(CHAT, 3600, 8_640_000_000_001), hasCode('service/invalid-request'))
	assert.equal(patches(), 0)
	chats.dispose()
})

test('item 205 control: a sane clock mutes', async () => {
	const { chats, patches } = makeChats()
	await chats.muteChatFor(CHAT, 3600, 1_700_000_000)
	assert.equal(patches(), 1)
	chats.dispose()
})
