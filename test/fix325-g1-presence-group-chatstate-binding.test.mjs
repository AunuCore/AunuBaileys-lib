// fix325-g1-presence-group-chatstate-binding.test.mjs — batch 3.0.25 G1
// item 107 (HB-849 addendum 26): the group chatstate sender was bound by suffix alone — a ghost group fabricated a typing fact for its participant
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { PresenceService } from '../dist/esm/services/presence.js'

const USER = '628111@s.whatsapp.net'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

const makeService = () => {
	const handlers = new Map()
	const port = {
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode: () => {},
		creds: () => ({ me: { id: USER } })
	}
	const bus = new TypedBus()
	const events = []
	bus.on('presence.update', (payload) => events.push(payload))
	const presence = new PresenceService(port, bus)
	presence.start()
	const chatstate = (from, participant) =>
		handlers.get('chatstate')?.(node('chatstate', { from, ...(participant !== undefined ? { participant } : {}) }, [node('composing', {})]))
	return { presence, events, chatstate }
}

test('item 107: ghost group senders state no typing fact', () => {
	const { presence, events, chatstate } = makeService()
	chatstate('abc@g.us', USER)
	chatstate('1-2-3@g.us', USER)
	chatstate(`${'1'.repeat(200)}@g.us`, USER)
	assert.equal(events.length, 0)
	presence.dispose()
})

test('item 107 control: a canonical group sender emits for its participant', () => {
	const { presence, events, chatstate } = makeService()
	chatstate('120363000000000111@g.us', USER)
	assert.equal(events.length, 1)
	// HB-752 addendum 4: the chat slot names the group;
	// the presences key names the typer.
	assert.equal(events[0].id, '120363000000000111@g.us')
	assert.equal(events[0].presences[USER].lastKnownPresence, 'composing')
	chatstate('120363000000000111@g.us', 'abc@s.whatsapp.net')
	assert.equal(events.length, 1, 'a ghost participant still states nothing')
	presence.dispose()
})
