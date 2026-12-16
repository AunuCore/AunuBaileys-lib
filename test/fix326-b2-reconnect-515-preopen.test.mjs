// Fix 3.0.26 regression tests — HB-1053 addendum 5 (item 51):
// a 515 restart-required close landing before the socket opened
// charged the attempt budget with full backoff, while the same
// 515 after a successful connect reset the streak for free. A
// small-budget manager gave up on a healthy post-pairing
// restart purely on timing. Pre-open 515s inside the burst cap
// (3, mirroring the client) no longer raise the failure streak;
// past the cap they charge like any failure. Fully offline.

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

test('HB-1053 add. 5: pre-open 515s inside the burst do not spend the attempt budget', async () => {
	const giveUps = []
	const manager = createReconnectManager({
		connect: async () => makeSocket({ closeOnConnect: { code: 515, unexpected: true }, failConnect: true }),
		onGiveUp: (code) => giveUps.push(code),
		sleep: instantSleep,
		maxAttempts: 2
	})
	try {
		await manager.start()
		await waitFor(() => giveUps.length === 1, 'the budget give-up past the burst')
		// 3 burst-exempt restarts + 2 charged failures.
		assert.equal(manager.attempts, 5, 'the burst of 3 pre-open 515s is free; the budget charges only past it')
		assert.deepEqual(giveUps, [515])
	} finally {
		await manager.dispose()
	}
})

test('HB-1053 add. 5: a pre-open non-515 failure still charges the budget at once', async () => {
	const giveUps = []
	const manager = createReconnectManager({
		connect: async () => makeSocket({ closeOnConnect: { code: 408, unexpected: true }, failConnect: true }),
		onGiveUp: (code) => giveUps.push(code),
		sleep: instantSleep,
		maxAttempts: 2
	})
	try {
		await manager.start()
		await waitFor(() => giveUps.length === 1, 'the budget give-up')
		assert.equal(manager.attempts, 2)
		assert.deepEqual(giveUps, [408])
	} finally {
		await manager.dispose()
	}
})

test('HB-1053 add. 5: post-open 515 restarts keep reconnecting without giving up', async () => {
	const giveUps = []
	const sockets = []
	const manager = createReconnectManager({
		connect: async () => {
			const socket = makeSocket()
			sockets.push(socket)
			return socket
		},
		onGiveUp: (code) => giveUps.push(code),
		sleep: instantSleep,
		maxAttempts: 2
	})
	try {
		await manager.start()
		for (let round = 0; round < 4; round++) {
			await waitFor(() => sockets.length > round, `socket ${round + 1}`)
			sockets[round].emitClose({ code: 515, unexpected: true })
		}

		await waitFor(() => sockets.length >= 5, 'the fifth socket')
		assert.deepEqual(giveUps, [], 'a connected session restart never spends the budget')
		assert.equal(manager.running, true)
	} finally {
		await manager.dispose()
	}
})
