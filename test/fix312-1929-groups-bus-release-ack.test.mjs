// fix1929 (HB-676 addendum 197): both cache-subscription
// release paths (unsubscribe handle and bus.off) discarded
// their ack, so false/null answers dropped both handles
// and a restart stacked a fresh pair over the leaked one.
// The pair is now retained and restart refuses until it
// releases. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { GroupsService } from '../dist/esm/services/groups.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

const makeGroups = (ackRef) => {
	const handlers = new Map()
	const bus = {
		on(event, handler) {
			const set = handlers.get(event) ?? new Set()
			set.add(handler)
			handlers.set(event, set)
			return () => {
				const ack = ackRef.current
				if (ack === undefined) set.delete(handler)
				return ack
			}
		},
		off(event, handler) {
			const ack = ackRef.current
			if (ack === undefined) handlers.get(event)?.delete(handler)
			return ack
		},
		emit() {},
		count: () => [...handlers.values()].reduce((sum, set) => sum + set.size, 0)
	}
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	return { groups: new GroupsService(port, bus), bus }
}

for (const ack of [false, null]) {
	test(`fix1929: bus release acks of ${String(ack)} retain the cache pair`, () => {
		const ackRef = { current: ack }
		const { groups, bus } = makeGroups(ackRef)
		assert.equal(bus.count(), 2)
		groups.dispose()
		assert.throws(() => groups.start(), (err) => err.code === 'service/invalid-request')
		assert.equal(bus.count(), 2, 'no second pair stacked over the leaked handlers')
		ackRef.current = undefined
		groups.start()
		assert.equal(bus.count(), 2, 'the retained pair released and one fresh pair stands')
		groups.dispose()
		assert.equal(bus.count(), 0)
	})
}

test('fix1929: async false acks retain the pair after settlement', async () => {
	const ackRef = { current: Promise.resolve(false) }
	const { groups, bus } = makeGroups(ackRef)
	groups.dispose()
	await tick()
	assert.throws(() => groups.start(), (err) => err.code === 'service/invalid-request')
	assert.equal(bus.count(), 2)
	await tick()
	ackRef.current = undefined
	groups.start()
	groups.dispose()
})

test('fix1929 control: void acks release and restart is clean', () => {
	const ackRef = { current: undefined }
	const { groups, bus } = makeGroups(ackRef)
	groups.dispose()
	assert.equal(bus.count(), 0)
	groups.start()
	assert.equal(bus.count(), 2)
	groups.dispose()
})
