// fix329-fix1341 — HB-1055 addendum 7: the anti-ban
// dangerous-close streak was stamped on the wall
// clock, so a wall correction forward aged the
// streak out of its window and the cooldown never
// engaged, and one backward kept stale closes in
// the window. The streak now measures monotonic
// time; the host-facing resumesAt stays epoch.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

const runAntiBanScenario = async (jumpMs) => {
	const clock = { t: 1_000_000 }
	const waits = []
	let waitingCalls = 0
	let currentClose = undefined
	const manager = createReconnectManager({
		connect: () => {
			let closeHandler
			return {
				events: {
					on: (event, handler) => {
						if (event === 'close') {
							closeHandler = handler
							currentClose = () => closeHandler({ unexpected: true, code: 503 })
						}
						return () => {}
					}
				},
				connect: async () => {},
				end: async () => {}
			}
		},
		sleep: async (ms) => {
			waits.push(ms)
			await new Promise((resolve) => setImmediate(resolve))
		},
		now: () => clock.t,
		antiBan: { codes: [503], threshold: 3, windowMs: 600_000, cooldownMs: 900_000 },
		onWaiting: () => { waitingCalls += 1 }
	})
	const started = manager.start()
	await flush()
	currentClose()
	await flush()
	await flush()
	clock.t += 1_000
	currentClose()
	await flush()
	await flush()
	clock.t += jumpMs
	currentClose()
	await flush()
	await flush()
	await flush()
	const result = { waitingCalls, waits: [...waits] }
	await sleep(20)
	await manager.dispose()
	await started.catch(() => {})
	return result
}

test('HB-1055 add. 7: a wall jump forward before the third close does not age out the streak', async () => {
	const fwd = await runAntiBanScenario(700_000)
	assert.ok(fwd.waits.includes(900_000), `the anti-ban cooldown engaged despite the forward jump (waits=${fwd.waits.join(',')})`)
})

test('HB-1055 add. 7: a wall jump backward keeps the same verdict', async () => {
	const back = await runAntiBanScenario(-700_000)
	assert.ok(back.waits.includes(900_000), `the anti-ban cooldown engaged despite the backward jump (waits=${back.waits.join(',')})`)
})

test('HB-1055 add. 7: without a jump the streak still engages the cooldown', async () => {
	const control = await runAntiBanScenario(0)
	assert.ok(control.waits.includes(900_000), `the control cooldown engaged (waits=${control.waits.join(',')})`)
})
