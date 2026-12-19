// fix1431 (HB-1053 addendum 8): ReconnectManager reset
// its failure streak on every post-open 515 without a
// burst cap — a pathological 515 cadence reconnected at
// the base delay forever, maxAttempts never spent and
// onGiveUp never fired. Post-open 515s now count
// against the same burst cap as pre-open ones: inside
// the cap the restart stays free, past it the restart
// charges like any failure, and a session that lived
// past the stability window starts a fresh burst.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (condition, label, timeoutMs = 8000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (condition()) {
			return
		}

		await sleep(2)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const makeRig = (maxAttempts) => {
	const sockets = []
	const delays = []
	const giveUps = []
	const manager = createReconnectManager({
		connect: async () => {
			const handlers = new Map()
			const socket = {
				connected: false,
				events: {
					on(event, handler) {
						handlers.set(event, handler)
						return () => handlers.delete(event)
					}
				},
				async connect() {
					socket.connected = true
				},
				async end() {},
				emitClose(info) {
					handlers.get('close')?.(info)
				}
			}
			sockets.push(socket)
			return socket
		},
		sleep: async (ms) => {
			delays.push(ms)
			await new Promise((resolve) => setImmediate(resolve))
		},
		maxAttempts,
		onGiveUp: (code) => giveUps.push(code)
	})
	return { manager, sockets, delays, giveUps }
}

// Drive one connect cycle: wait for the next socket to
// connect, then close it with the given code. A give-up
// landing while the cycle waits ends the drive instead
// of timing out on a socket that will never come.
const cycle = async (rig, index, code) => {
	await waitFor(
		() => rig.giveUps.length > 0 || (rig.sockets.length > index && rig.sockets[index].connected),
		`socket ${index} connected`
	)
	if (rig.giveUps.length > 0) {
		return
	}

	rig.sockets[index].emitClose({ code, unexpected: true })
}

test('fix1431: consecutive post-open 515s spend the budget past the burst cap and give up', async () => {
	const rig = makeRig(3)
	try {
		await rig.manager.start()
		for (let i = 0; i < 12 && rig.giveUps.length === 0; i += 1) {
			await cycle(rig, i, 515)
		}

		await waitFor(() => rig.giveUps.length === 1, 'give-up')
		assert.equal(rig.giveUps[0], 515)
		// Three free restarts inside the cap, then three
		// charged cycles spend maxAttempts=3.
		assert.equal(rig.manager.attempts, 6)
		assert.equal(rig.manager.running, false)
		assert.ok(rig.delays.at(-1) > rig.delays[0], 'backoff escalates once the burst cap is past')
	} finally {
		await rig.manager.dispose()
	}
})

test('fix1431 control: instant connect-drop cycles still spend the budget at maxAttempts', async () => {
	// A lived session's drop resets the streak by design
	// (HB-985); the budget-spending control is the
	// pure-microtask connect-drop: close lands inside
	// connect(), the wait is instant, the charge stands.
	const giveUps = []
	const manager = createReconnectManager({
		connect: async () => {
			const handlers = new Map()
			return {
				events: {
					on(event, handler) {
						handlers.set(event, handler)
						return () => handlers.delete(event)
					}
				},
				async connect() {
					handlers.get('close')?.({ code: 408, unexpected: true })
				},
				async end() {}
			}
		},
		sleep: async () => {},
		maxAttempts: 3,
		onGiveUp: (code) => giveUps.push(code)
	})
	try {
		await manager.start()
		await waitFor(() => giveUps.length === 1, 'give-up')
		assert.equal(giveUps[0], 408)
		assert.equal(manager.attempts, 3)
	} finally {
		await manager.dispose()
	}
})

test('fix1431: a stable session starts a fresh burst — its 515 stays free after the cap was spent', async () => {
	const rig = makeRig(1)
	const realPerfNow = performance.now.bind(performance)
	let fakeNow = realPerfNow()
	performance.now = () => fakeNow
	try {
		await rig.manager.start()
		// Spend the burst: three unstable 515s.
		for (let i = 0; i < 3; i += 1) {
			await cycle(rig, i, 515)
		}

		// The fourth session lives past the stability
		// window before its 515 — a fresh burst, still
		// free even at maxAttempts=1.
		await waitFor(() => rig.sockets.length > 3 && rig.sockets[3].connected, 'stable socket connected')
		fakeNow += 31_000
		rig.sockets[3].emitClose({ code: 515, unexpected: true })
		await waitFor(() => rig.sockets.length > 4 && rig.sockets[4].connected, 'reconnect after the stable 515')
		assert.equal(rig.giveUps.length, 0, 'the stable 515 did not charge')

		// The fresh burst then caps like any other: two
		// more free, the next charges and spends the
		// single-attempt budget.
		await cycle(rig, 4, 515)
		await cycle(rig, 5, 515)
		await cycle(rig, 6, 515)
		await waitFor(() => rig.giveUps.length === 1, 'give-up past the fresh burst')
		assert.equal(rig.manager.attempts, 7)
	} finally {
		performance.now = realPerfNow
		await rig.manager.dispose()
	}
})
