// fix325-coord12-presence-group-chatstate.test.mjs — batch 3.0.25
// COORD12 item 367 (HB-752 addendum 4): a group chatstate emitted
// presence.update with id = participant, so the chat context was
// lost and the same typer in two groups produced two identical
// payloads. The recorded shape keeps two slots: id = group,
// presences key = participant.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { PresenceService } from '../dist/esm/services/presence.js'

const USER = '628111@s.whatsapp.net'
const GROUP_A = '120363000000000111@g.us'
const GROUP_B = '120363000000000222@g.us'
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

test('item 367: a group chatstate names the group in id and the typer in presences', () => {
	const { presence, events, chatstate } = makeService()
	chatstate(GROUP_A, USER)
	assert.equal(events.length, 1)
	assert.equal(events[0].id, GROUP_A)
	assert.equal(events[0].presences[USER].lastKnownPresence, 'composing')
	assert.equal(events[0].presences[GROUP_A], undefined)
	presence.dispose()
})

test('item 367: the same typer in two groups yields two distinguishable payloads', () => {
	const { presence, events, chatstate } = makeService()
	chatstate(GROUP_A, USER)
	chatstate(GROUP_B, USER)
	assert.equal(events.length, 2)
	assert.equal(events[0].id, GROUP_A)
	assert.equal(events[1].id, GROUP_B)
	assert.notDeepEqual(events[0], events[1])
	presence.dispose()
})

test('item 367 control: a 1:1 chatstate keeps id = sender', () => {
	const { presence, events, chatstate } = makeService()
	chatstate(USER)
	assert.equal(events.length, 1)
	assert.equal(events[0].id, USER)
	assert.equal(events[0].presences[USER].lastKnownPresence, 'composing')
	presence.dispose()
})

test('item 367 control: a group chatstate without a participant still emits nothing (HB-752)', () => {
	const { presence, events, chatstate } = makeService()
	chatstate(GROUP_A)
	chatstate(GROUP_A, '')
	assert.deepEqual(events, [])
	presence.dispose()
})
