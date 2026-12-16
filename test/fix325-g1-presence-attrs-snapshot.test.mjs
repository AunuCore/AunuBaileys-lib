// fix325-g1-presence-attrs-snapshot.test.mjs — batch 3.0.25 G1
// item 163 (HB-1004 addendum 292): presence read node.attrs repeatedly — sender, type and participant came from different maps under a flipping getter
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { PresenceService } from '../dist/esm/services/presence.js'

const USER = '628111@s.whatsapp.net'
const USER2 = '628222@s.whatsapp.net'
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
	return { presence, events, handlers }
}

test('item 163: presence type and sender come from one attrs snapshot', () => {
	const { presence, events, handlers } = makeService()
	let reads = 0
	const stanza = { tag: 'presence', content: undefined }
	Object.defineProperty(stanza, 'attrs', {
		get() {
			reads += 1
			return reads === 1 ? { from: USER, type: 'unavailable', last: '1700000000' } : { from: USER2, type: 'available' }
		}
	})
	handlers.get('presence')?.(stanza)
	assert.equal(events.length, 1)
	assert.equal(events[0].id, USER, 'the emitted sender is the snapshot sender')
	assert.equal(events[0].presences[USER].lastKnownPresence, 'unavailable')
	assert.equal(events[0].presences[USER].lastSeen, 1_700_000_000_000)
	presence.dispose()
})

test('item 163: chatstate actor comes from the same snapshot as its sender', () => {
	const { presence, events, handlers } = makeService()
	let reads = 0
	const stanza = { tag: 'chatstate', content: [node('composing', {})] }
	Object.defineProperty(stanza, 'attrs', {
		get() {
			reads += 1
			return reads === 1
				? { from: '120363000000000111@g.us', participant: USER }
				: { from: '120363000000000111@g.us', participant: USER2 }
		}
	})
	handlers.get('chatstate')?.(stanza)
	assert.equal(events.length, 1)
	// HB-752 addendum 4: the chat slot names the group;
	// the presences key names the snapshot actor.
	assert.equal(events[0].id, '120363000000000111@g.us')
	assert.equal(events[0].presences[USER].lastKnownPresence, 'composing', 'the actor never flips to the second map')
	assert.equal(events[0].presences[USER2], undefined)
	presence.dispose()
})
