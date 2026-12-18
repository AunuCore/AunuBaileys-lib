// fix328-fix1200 — HB-729 addendum 48: chatModify with
// {delete:true, clear:true} sent the deleteChat patch,
// emitted chats.delete, then sent clearChat and emitted
// chats.update {cleared:true} for the chat it had just
// deleted. The contradictory combination now refuses at
// the boundary, before any patch or event.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ChatsService } from '../dist/esm/services/chats.js'

const CHAT = '628111@s.whatsapp.net'

const makeChats = () => {
	const patches = []
	const events = []
	const bus = new TypedBus()
	bus.on('chats.update', (p) => events.push(`update:${JSON.stringify(p.chats)}`))
	bus.on('chats.delete', (p) => events.push(`delete:${JSON.stringify(p.ids)}`))
	const patcher = {
		applyPatch: async (spec) => {
			patches.push(spec.index.join('/'))
		},
		dispose: () => {}
	}
	const svc = new ChatsService({ query: async () => ({}) }, bus, patcher)
	return { svc, patches, events }
}

test('HB-729 add. 48: delete+clear refuses before any patch or event', async () => {
	const { svc, patches, events } = makeChats()
	await assert.rejects(
		() => svc.chatModify(CHAT, { delete: true, clear: true }),
		(err) => err !== null && typeof err === 'object' && err.code === 'service/invalid-request'
	)
	assert.deepEqual(patches, [], 'no patch departed for the contradictory combination')
	assert.deepEqual(events, [], 'no event announced a deleted-then-cleared chat')
})

test('HB-729 add. 48 control: clear alone still applies and announces', async () => {
	const { svc, patches, events } = makeChats()
	await svc.chatModify(CHAT, { clear: true })
	assert.deepEqual(patches, [`clearChat/${CHAT}/1/0`])
	assert.deepEqual(events, [`update:${JSON.stringify([{ id: CHAT, cleared: true }])}`])
})

test('HB-729 add. 48 control: delete alone still applies and announces', async () => {
	const { svc, patches, events } = makeChats()
	await svc.chatModify(CHAT, { delete: true })
	assert.deepEqual(patches, [`deleteChat/${CHAT}/1`])
	assert.deepEqual(events, [`delete:${JSON.stringify([CHAT])}`])
})

test('HB-729 add. 48 control: delete:false with clear:true still clears', async () => {
	const { svc, patches, events } = makeChats()
	await svc.chatModify(CHAT, { delete: false, clear: true })
	assert.deepEqual(patches, [`clearChat/${CHAT}/1/0`])
	assert.deepEqual(events, [`update:${JSON.stringify([{ id: CHAT, cleared: true }])}`])
})
