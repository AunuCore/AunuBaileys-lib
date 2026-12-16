// fix325-g1-presence-last-seen.test.mjs — batch 3.0.25 G1
// item 202 (HB-752 addendum 3): presence unavailable ignored the last attribute — lastSeen was fabricated as now, including for last=deny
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
	const emit = (attrs) => handlers.get('presence')?.(node('presence', { from: USER, ...attrs }))
	return { presence, events, emit }
}

test('item 202: an unavailable last stamp surfaces as lastSeen', () => {
	const { presence, events, emit } = makeService()
	emit({ type: 'unavailable', last: '1700000000' })
	assert.equal(events[0].presences[USER].lastSeen, 1_700_000_000_000)
	presence.dispose()
})

test('item 202: last=deny and garbage stamps omit lastSeen', () => {
	const { presence, events, emit } = makeService()
	emit({ type: 'unavailable', last: 'deny' })
	assert.equal(events[0].presences[USER].lastKnownPresence, 'unavailable')
	assert.equal('lastSeen' in events[0].presences[USER], false, 'deny hides the stamp — never fabricate seen-now')
	emit({ type: 'unavailable', last: 'abc' })
	assert.equal('lastSeen' in events[1].presences[USER], false)
	emit({ type: 'unavailable', last: '99999999999999' })
	assert.equal('lastSeen' in events[2].presences[USER], false, 'a stamp past the epoch ceiling states nothing')
	presence.dispose()
})

test('item 202 control: absent last keeps the receipt time; available is unaffected', () => {
	const { presence, events, emit } = makeService()
	const before = Date.now()
	emit({ type: 'unavailable' })
	assert.ok(events[0].presences[USER].lastSeen >= before)
	emit({ type: 'available' })
	assert.equal(events[1].presences[USER].lastKnownPresence, 'available')
	assert.equal(typeof events[1].presences[USER].lastSeen, 'number')
	presence.dispose()
})
