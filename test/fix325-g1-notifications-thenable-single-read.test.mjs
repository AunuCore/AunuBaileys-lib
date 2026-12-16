// fix325-g1-notifications-thenable-single-read.test.mjs — batch 3.0.25 G1
// item 161 (HB-676 addendum 128): invokeCallback pre-read the result then before settleThenable — a flipping then getter defeated the single-read settle and the callback failure vanished
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { NotificationsService } from '../dist/esm/services/notifications.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

test('item 161: a flipping then getter is read once and its rejection settles', async () => {
	let thenAccesses = 0
	let thenCalls = 0
	const flipping = {}
	Object.defineProperty(flipping, 'then', {
		get() {
			thenAccesses += 1
			if (thenAccesses > 1) {
				return undefined
			}

			return (onFulfilled, onRejected) => {
				thenCalls += 1
				onRejected(new Error('callback boom'))
			}
		}
	})
	const unhandled = []
	const onUnhandled = (reason) => unhandled.push(reason)
	process.on('unhandledRejection', onUnhandled)
	try {
		const handlers = new Map()
		const port = {
			onNode(tag, handler) {
				handlers.set(tag, handler)
				return () => handlers.delete(tag)
			},
			sendNode: () => {}
		}
		const service = new NotificationsService(port, new TypedBus(), { onPreKeyCountLow: () => flipping })
		service.start()
		handlers.get('notification')?.(node('notification', { type: 'encrypt', from: 's.whatsapp.net', id: 'E1' }, [node('count', { value: '2' })]))
		await tick()
		assert.equal(thenAccesses, 1, 'the then slot is read exactly once')
		assert.equal(thenCalls, 1, 'the settled then is called')
		assert.deepEqual(unhandled, [], 'the rejection is settled, never orphaned')
		service.dispose()
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})

test('item 161 control: a plain callback result settles silently', async () => {
	let calls = 0
	const handlers = new Map()
	const port = {
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode: () => {}
	}
	const service = new NotificationsService(port, new TypedBus(), {
		onPreKeyCountLow: () => {
			calls += 1
		}
	})
	service.start()
	handlers.get('notification')?.(node('notification', { type: 'encrypt', from: 's.whatsapp.net', id: 'E2' }, [node('count', { value: '2' })]))
	await tick()
	assert.equal(calls, 1)
	service.dispose()
})
