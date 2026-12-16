// Fix 3.0.26 regression tests — HB-1053 addendum 4 (item 50):
// ReconnectManager treated the tree's terminal server close
// codes (401/403/411/440) as transient unless the host wired an
// isLoggedOutClose predicate, so a revoked session reconnected
// forever — for 440 the companion-replacement ping-pong that
// draws bans. The default verdict is now the terminal set; a
// host predicate replaces it wholesale. Fully offline.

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

const makeSocket = ({ closeOnConnect, failConnect = false } = {}) => {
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
		async connect() {
			if (closeOnConnect !== undefined) {
				handlers.get('close')?.(closeOnConnect)
			}

			if (failConnect) {
				throw new Error('connect refused')
			}
		},
		async end() {},
		emitClose(info) {
			handlers.get('close')?.(info)
		}
	}
}

test('HB-1053 add. 4: a post-open 440 gives up by default without a host predicate', async () => {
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
		sockets[0].emitClose({ code: 440, unexpected: true })
		await waitFor(() => giveUps.length === 1, 'the terminal give-up')
		assert.deepEqual(giveUps, [440])
		assert.equal(manager.attempts, 1, 'a revoked session is never reconnected')
		assert.equal(manager.running, false)
	} finally {
		await manager.dispose()
	}
})

test('HB-1053 add. 4: a pre-open 401 on a failed attempt gives up by default', async () => {
	const giveUps = []
	const manager = createReconnectManager({
		connect: async () => makeSocket({ closeOnConnect: { code: 401, unexpected: true }, failConnect: true }),
		onGiveUp: (code) => giveUps.push(code),
		sleep: instantSleep,
		maxAttempts: 5
	})
	try {
		await manager.start()
		await waitFor(() => giveUps.length === 1, 'the terminal give-up')
		assert.deepEqual(giveUps, [401])
		assert.equal(manager.attempts, 1)
		assert.equal(manager.running, false)
	} finally {
		await manager.dispose()
	}
})

test('HB-1053 add. 4: a transient 408 still reconnects up to the attempt budget', async () => {
	const giveUps = []
	const manager = createReconnectManager({
		connect: async () => makeSocket({ closeOnConnect: { code: 408, unexpected: true }, failConnect: true }),
		onGiveUp: (code) => giveUps.push(code),
		sleep: instantSleep,
		maxAttempts: 3
	})
	try {
		await manager.start()
		await waitFor(() => giveUps.length === 1, 'the budget give-up')
		assert.deepEqual(giveUps, [408])
		assert.equal(manager.attempts, 3, '408 is transient: the budget, not the code, ends the run')
	} finally {
		await manager.dispose()
	}
})

test('HB-1053 add. 4: a host predicate replaces the default verdict wholesale', async () => {
	const giveUps = []
	const manager = createReconnectManager({
		connect: async () => makeSocket({ closeOnConnect: { code: 440, unexpected: true }, failConnect: true }),
		onGiveUp: (code) => giveUps.push(code),
		isLoggedOutClose: () => false,
		sleep: instantSleep,
		maxAttempts: 2
	})
	try {
		await manager.start()
		await waitFor(() => giveUps.length === 1, 'the budget give-up')
		assert.equal(manager.attempts, 2, 'the host predicate said 440 is not logged-out, so the budget decides')
		assert.deepEqual(giveUps, [440])
	} finally {
		await manager.dispose()
	}
})
