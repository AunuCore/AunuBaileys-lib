// Fix 3.0.26 regression tests — HB-992 addendum 2 (item 52):
// the anti-ban dangerous-close streak had no cap and was never
// reset after a cooldown: under a frozen clock the array grew
// without bound (re-filtered quadratically), and with a
// cooldown shorter than the window the first dangerous close
// after the cooldown re-triggered a full cooldown on its own
// (effective threshold one). safeNow also accepted any finite
// value as an epoch. The streak is now capped at the
// threshold, cleared once a cooldown settles it, future-dated
// entries prune, and the clock reading must sit in the
// epoch-ms domain. Fully offline.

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

test('HB-992 add. 2: a frozen clock cannot grow the streak past the threshold, and the cooldown resets it', async () => {
	const waitingInfos = []
	const sockets = []
	const FROZEN = 1_700_000_000_000
	const manager = createReconnectManager({
		connect: async () => {
			const socket = makeSocket()
			sockets.push(socket)
			return socket
		},
		onWaiting: (info) => waitingInfos.push(info),
		antiBan: { codes: [503], threshold: 3, windowMs: 600_000, cooldownMs: 1_000 },
		now: () => FROZEN,
		sleep: instantSleep
	})
	try {
		await manager.start()
		const close503 = async (index) => {
			await waitFor(() => sockets.length > index, `socket ${index + 1}`)
			sockets[index].emitClose({ code: 503, unexpected: true })
		}

		await close503(0)
		await close503(1)
		await close503(2)
		await waitFor(() => waitingInfos.length === 1, 'the first cooldown')
		assert.equal(waitingInfos[0].dangerousCloses, 3)
		// The cooldown settled the streak: the next dangerous
		// close starts a fresh count instead of re-triggering
		// a cooldown on its own.
		await close503(3)
		await waitFor(() => sockets.length > 4, 'the socket after the fourth close')
		assert.equal(waitingInfos.length, 1, 'one post-cooldown 503 must not re-trigger the cooldown')
		await close503(4)
		await close503(5)
		await waitFor(() => waitingInfos.length === 2, 'the second cooldown')
		assert.equal(waitingInfos[1].dangerousCloses, 3, 'the streak is capped at the threshold, never 4, 5, 6 under a frozen clock')
	} finally {
		await manager.dispose()
	}
})

test('HB-992 add. 2: an out-of-domain clock reading falls back to the real epoch', async () => {
	const waitingInfos = []
	const sockets = []
	const manager = createReconnectManager({
		connect: async () => {
			const socket = makeSocket()
			sockets.push(socket)
			return socket
		},
		onWaiting: (info) => waitingInfos.push(info),
		antiBan: { codes: [503], threshold: 1, windowMs: 600_000, cooldownMs: 1_000 },
		now: () => -5,
		sleep: instantSleep
	})
	try {
		await manager.start()
		await waitFor(() => sockets.length > 0, 'the first socket')
		const before = Date.now()
		sockets[0].emitClose({ code: 503, unexpected: true })
		await waitFor(() => waitingInfos.length === 1, 'the cooldown')
		assert.ok(waitingInfos[0].resumesAt >= before + 1_000, 'resumesAt rides the real epoch, not the -5 reading')
		assert.ok(waitingInfos[0].resumesAt <= Date.now() + 1_000)
	} finally {
		await manager.dispose()
	}
})
