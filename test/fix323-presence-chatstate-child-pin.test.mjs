// fix323-presence-chatstate-child-pin.test.mjs — batch 3.0.23
// item 21 (HB-1004 addendum 210): a hostile chatstate child used
// to throw out of the raw child loop (its tag was re-read per
// branch), dropping the valid child behind it. The walk now pins
// each tag once and drops only the hostile child. Trials fail
// without the fix; controls pin the ordinary mapping.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PresenceService } from '../dist/esm/services/presence.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'

const makeHarness = () => {
	const handlers = new Map()
	const events = []
	const port = {
		onNode(tag, fn) {
			handlers.set(tag, fn)
			return () => handlers.delete(tag)
		},
		sendNode() {},
		creds() {
			return { me: { id: ME, name: 'Tester' } }
		}
	}
	const bus = {
		emit(name, payload) {
			events.push([name, payload])
		}
	}
	const service = new PresenceService(port, bus)
	service.start()
	const dispatch = (content) => {
		handlers.get('chatstate')({ tag: 'chatstate', attrs: { from: PEER, to: ME }, content })
	}
	const presences = () => events.map(([, payload]) => payload.presences[PEER].lastKnownPresence)
	return { service, dispatch, presences }
}

const composing = (media) => ({ tag: 'composing', attrs: media ? { media } : {} })
const paused = () => ({ tag: 'paused', attrs: {} })

test('item 21: a child whose tag getter throws drops only itself', () => {
	const { service, dispatch, presences } = makeHarness()
	const hostile = {}
	Object.defineProperty(hostile, 'tag', {
		get() {
			throw new Error('hostile tag')
		}
	})
	dispatch([hostile, composing()])
	assert.deepEqual(presences(), ['composing'])
	service.dispose()
})

test('item 21: the tag is pinned once — a flipping tag cannot validate one state and emit another', () => {
	const { service, dispatch, presences } = makeHarness()
	let reads = 0
	const flipping = { attrs: {} }
	Object.defineProperty(flipping, 'tag', {
		get() {
			reads += 1
			return reads === 1 ? 'junk' : 'composing'
		}
	})
	dispatch([flipping, paused()])
	assert.deepEqual(presences(), ['paused'], 'the pinned junk tag skips the child; the paused child behind it counts')
	service.dispose()
})

test('item 21: a revoked entry and an attrs-hostile composing child drop only themselves', () => {
	const { service, dispatch, presences } = makeHarness()
	const { proxy: revokedEntry, revoke } = Proxy.revocable({}, {})
	revoke()
	const attrsHostile = { tag: 'composing' }
	Object.defineProperty(attrsHostile, 'attrs', {
		get() {
			throw new Error('hostile attrs')
		}
	})
	dispatch([revokedEntry, attrsHostile, paused()])
	assert.deepEqual(presences(), ['paused'])
	service.dispose()
})

test('item 21 control: ordinary chatstates still map, and a revoked content array stays silent', () => {
	const { service, dispatch, presences } = makeHarness()
	dispatch([composing('audio')])
	dispatch([paused()])
	assert.deepEqual(presences(), ['recording', 'paused'])
	const { proxy: revokedContent, revoke } = Proxy.revocable([], {})
	revoke()
	dispatch(revokedContent)
	assert.deepEqual(presences(), ['recording', 'paused'], 'no emit and no throw from a revoked content array')
	service.dispose()
})
