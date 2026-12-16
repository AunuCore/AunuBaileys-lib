// Fix 3.0.26 regression tests — HB-671 addendum 2 (item 53):
// a deliberate close ended the reconnect loop with no give-up
// signal and `running` still true — a zombie manager whose
// next start() was refused as already-started, with dispose()
// the only way out. The deliberate-close end is now an
// observable give-up carrying the close code. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const instantSleep = async () => {}

const waitFor = async (condition, label, timeoutMs = 3000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

const makeSocket = () => {
	const handlers = new Map()
	return {
		handlers,
		events: {
			on(event, handler) {
				handlers.set(event, handler)
				return () => {
					if (handlers.get(event) === handler) {
						handlers.delete(event)
					}
				}
			}
		},
		async connect() {},
		async end() {},
		emitClose(info) {
			handlers.get('close')?.(info)
		}
	}
}

test('HB-671 add. 2: a deliberate close ends the run observably instead of zombifying the manager', async () => {
	const giveUps = []
	const sockets = []
	const manager = createReconnectManager({
		connect: async () => {
			const socket = makeSocket()
			sockets.push(socket)
			return socket
		},
		onGiveUp: (code) => giveUps.push(code),
		sleep: instantSleep
	})
	try {
		await manager.start()
		assert.equal(manager.running, true)
		sockets[0].emitClose({ code: 1000, unexpected: false })
		await waitFor(() => giveUps.length === 1, 'the deliberate-close give-up')
		assert.deepEqual(giveUps, [1000])
		assert.equal(manager.running, false, 'the loop end is observable without dispose()')
		assert.equal(manager.attempts, 1, 'a deliberate close is not a reconnect trigger')
	} finally {
		await manager.dispose()
	}
})

test('HB-671 add. 2: an unexpected close still reconnects with no give-up', async () => {
	const giveUps = []
	const sockets = []
	const manager = createReconnectManager({
		connect: async () => {
			const socket = makeSocket()
			sockets.push(socket)
			return socket
		},
		onGiveUp: (code) => giveUps.push(code),
		sleep: instantSleep
	})
	try {
		await manager.start()
		sockets[0].emitClose({ code: 1006, unexpected: true })
		await waitFor(() => sockets.length >= 2, 'the replacement socket')
		assert.deepEqual(giveUps, [])
		assert.equal(manager.running, true)
	} finally {
		await manager.dispose()
	}
})
