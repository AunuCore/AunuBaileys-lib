// fix1928 (HB-676 addendum 196): GroupsService discarded
// the onParticipatingSync unsubscribe ack, so a false/null
// release dropped the handle and a restart stacked a second
// participating handler. The handle is now retained and
// restart refuses until it releases. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { GroupsService } from '../dist/esm/services/groups.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

const makeGroups = (ackRef) => {
	const busHandlers = new Map()
	const bus = {
		on(event, handler) {
			const set = busHandlers.get(event) ?? new Set()
			set.add(handler)
			busHandlers.set(event, set)
			return () => { set.delete(handler) } // fix1992: void ack (delete boolean is a refused primitive ack)
		},
		off(event, handler) {
			busHandlers.get(event)?.delete(handler)
		},
		emit() {}
	}
	const participating = new Set()
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onParticipatingSync: (handler) => {
			participating.add(handler)
			return () => {
				const ack = ackRef.current
				if (ack === undefined) participating.delete(handler)
				return ack
			}
		}
	}
	return { groups: new GroupsService(port, bus), participating }
}

for (const ack of [false, null]) {
	test(`fix1928: a participating unsubscribe ack of ${String(ack)} retains the handle`, () => {
		const ackRef = { current: ack }
		const { groups, participating } = makeGroups(ackRef)
		assert.equal(participating.size, 1)
		groups.dispose()
		assert.throws(() => groups.start(), (err) => err.code === 'service/invalid-request')
		assert.equal(participating.size, 1, 'no second participating handler stacked')
		ackRef.current = undefined
		groups.start()
		assert.equal(participating.size, 1, 'the retained handle released and one fresh handler stands')
		groups.dispose()
		assert.equal(participating.size, 0)
	})
}

test('fix1928: an async false ack retains the handle after settlement', async () => {
	const ackRef = { current: Promise.resolve(false) }
	const { groups, participating } = makeGroups(ackRef)
	groups.dispose()
	await tick()
	assert.throws(() => groups.start(), (err) => err.code === 'service/invalid-request')
	assert.equal(participating.size, 1)
	await tick()
	ackRef.current = undefined
	groups.start()
	groups.dispose()
})

test('fix1928 control: a void ack releases and restart is clean', () => {
	const ackRef = { current: undefined }
	const { groups, participating } = makeGroups(ackRef)
	groups.dispose()
	assert.equal(participating.size, 0)
	groups.start()
	assert.equal(participating.size, 1)
	groups.dispose()
})
