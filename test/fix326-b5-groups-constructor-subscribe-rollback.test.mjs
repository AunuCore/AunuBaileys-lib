// fix326-b5-groups-constructor-subscribe-rollback.test.mjs — batch 3.0.26 B5
// item 89 (HB-899 addendum 20): a GroupsService constructor
// whose participating-sync subscribe refused left the cache
// listeners live on a service nobody owns. Trials fail
// without the fix; controls pin the healthy construction.

import assert from 'node:assert/strict'
import test from 'node:test'

import { GroupsService } from '../dist/esm/services/groups.js'

const hasCode = (code) => (err) => err && err.code === code

const makeBus = () => {
	const handlers = new Map()
	return {
		handlers,
		on(event, handler) {
			const set = handlers.get(event) ?? new Set()
			set.add(handler)
			handlers.set(event, set)
			return () => set.delete(handler)
		},
		off(event, handler) {
			handlers.get(event)?.delete(handler)
		},
		emit(event, payload) {
			for (const handler of [...(handlers.get(event) ?? [])]) {
				handler(payload)
			}
		},
		count: () => [...handlers.values()].reduce((sum, set) => sum + set.size, 0)
	}
}

const makePort = (extra = {}) => ({
	onNode: () => () => {},
	sendNode: () => {},
	query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
	...extra
})

test('item 89: a refused participating-sync subscribe rolls the cache listeners back', () => {
	const bus = makeBus()
	const port = makePort({ onParticipatingSync: 42 })
	assert.throws(() => new GroupsService(port, bus), hasCode('service/invalid-request'))
	assert.equal(bus.count(), 0, 'no orphan handler survives the failed construction')
	let payloadReads = 0
	const payload = {}
	Object.defineProperty(payload, 'groups', {
		enumerable: true,
		get() {
			payloadReads += 1
			return []
		}
	})
	bus.emit('groups.update', payload)
	assert.equal(payloadReads, 0, 'the orphaned handler never reads a payload')
})

test('item 89 control: a healthy construction keeps both cache listeners', () => {
	const bus = makeBus()
	const groups = new GroupsService(makePort(), bus)
	assert.equal(bus.count(), 2)
	groups.dispose()
	assert.equal(bus.count(), 0, 'dispose releases both')
})
