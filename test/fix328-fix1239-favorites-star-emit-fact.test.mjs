// fix1239 (HB-672 add. 10): outbound favorites and star emits dropped
// the fact that landed — add/remove and star/unstar were identical on
// the bus. The emits now carry the applied direction/fact.
import assert from 'node:assert/strict'
import test from 'node:test'
import { ChatsService } from '../dist/esm/services/chats.js'

const A = '628111@s.whatsapp.net'
const setup = () => {
	const events = []
	const bus = { events, on: () => () => {}, emit: (event, payload) => { events.push([event, payload]) } }
	const patcher = { applyPatch: async () => {} }
	const port = { query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) }
	const svc = new ChatsService(port, bus, patcher)
	svc.start()
	return { svc, events }
}
const lastChats = (events) => events.at(-1)[1].chats

test('fix1239: favorites add and remove emit distinguishable facts', async () => {
	const { svc, events } = setup()
	try {
		await svc.addToFavorites([A])
		assert.deepEqual(lastChats(events), [{ id: A, favorite: true }])
		await svc.removeFromFavorites([A])
		assert.deepEqual(lastChats(events), [{ id: A, favorite: false }])
	} finally { svc.dispose() }
})

test('fix1239: star and unstar emit the message fact', async () => {
	const { svc, events } = setup()
	try {
		await svc.starMessage(A, 'MSG1', true)
		assert.deepEqual(lastChats(events), [{ id: A, star: { messageId: 'MSG1', starred: true, fromMe: false } }])
		await svc.starMessage(A, 'MSG1', false, true)
		assert.deepEqual(lastChats(events), [{ id: A, star: { messageId: 'MSG1', starred: false, fromMe: true } }])
	} finally { svc.dispose() }
})

test('fix1239 control: archive still carries its fact', async () => {
	const { svc, events } = setup()
	try {
		await svc.archiveChat(A, true)
		assert.deepEqual(lastChats(events), [{ id: A, archived: true }])
	} finally { svc.dispose() }
})
