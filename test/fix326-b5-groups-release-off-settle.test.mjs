// fix326-b5-groups-release-off-settle.test.mjs — batch 3.0.26 B5
// item 96 (HB-676 addendum 151): releaseCacheSubscription
// discarded the bus off() result — an async off() rejection
// escaped dispose() as an unhandled rejection. Trials fail
// without the fix; controls pin the synchronous off().

import assert from 'node:assert/strict'
import test from 'node:test'

import { GroupsService } from '../dist/esm/services/groups.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 20))

const makeBus = (offImpl) => {
	const handlers = new Map()
	return {
		on(event, handler) {
			const set = handlers.get(event) ?? new Set()
			set.add(handler)
			handlers.set(event, set)
			return () => set.delete(handler)
		},
		off: offImpl,
		emit() {}
	}
}

const port = {
	onNode: () => () => {},
	sendNode: () => {},
	query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
}

test('item 96: a rejecting async off() is settled, never unhandled', async () => {
	const unhandled = []
	const listener = (reason) => unhandled.push(reason)
	process.on('unhandledRejection', listener)
	try {
		const bus = makeBus(() => Promise.reject(new Error('off boom')))
		const groups = new GroupsService(port, bus)
		groups.dispose()
		await tick()
		assert.deepEqual(unhandled, [], 'the off() rejection was settled by dispose')
	} finally {
		process.off('unhandledRejection', listener)
	}
})

test('item 96 control: a synchronous off() disposes cleanly', async () => {
	const unhandled = []
	const listener = (reason) => unhandled.push(reason)
	process.on('unhandledRejection', listener)
	try {
		const bus = makeBus(() => {})
		const groups = new GroupsService(port, bus)
		groups.dispose()
		await tick()
		assert.deepEqual(unhandled, [])
	} finally {
		process.off('unhandledRejection', listener)
	}
})
