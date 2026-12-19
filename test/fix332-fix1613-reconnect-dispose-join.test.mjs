// fix332-fix1613 — batch 3.0.32 item 45 (HB-681 addendum 1,
// run-3073): a second concurrent ReconnectManager.dispose()
// resolved immediately on the disposed flag while the first
// caller's socket end was still running — a successor could
// start over a socket still being ended. Concurrent dispose
// callers now join the one disposal promise.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

test('fix1613: the second concurrent dispose resolves only after end() settles', async () => {
	let releaseEnd
	let endStarted = false
	const endGate = new Promise((resolve) => {
		releaseEnd = resolve
	})
	const handlers = { close: new Set(), connection: new Set() }
	const socket = {
		events: {
			on: (event, handler) => {
				handlers[event].add(handler)
				return () => handlers[event].delete(handler)
			}
		},
		connect: async () => {},
		end: () => {
			endStarted = true
			return endGate
		}
	}
	const manager = createReconnectManager({
		connect: () => socket,
		sleep: async () => {}
	})
	try {
		await manager.start()
		await sleep(10)

		let firstResolved = false
		let secondResolved = false
		const first = manager.dispose().then(() => {
			firstResolved = true
		})
		const second = manager.dispose().then(() => {
			secondResolved = true
		})
		await sleep(30)
		assert.equal(endStarted, true, 'the first dispose is ending the socket')
		assert.equal(firstResolved, false)
		assert.equal(secondResolved, false, 'the second dispose joins instead of resolving early')
		releaseEnd()
		await Promise.all([first, second])
		assert.equal(firstResolved, true)
		assert.equal(secondResolved, true)
	} finally {
		releaseEnd()
		await manager.dispose()
	}
})

test('fix1613: dispose after disposal completed stays a clean no-op', async () => {
	const handlers = { close: new Set(), connection: new Set() }
	const socket = {
		events: {
			on: (event, handler) => {
				handlers[event].add(handler)
				return () => handlers[event].delete(handler)
			}
		},
		connect: async () => {},
		end: async () => {}
	}
	const manager = createReconnectManager({ connect: () => socket, sleep: async () => {} })
	await manager.start()
	await manager.dispose()
	await manager.dispose()
})
