// fix2012 (HB-676 addendum 220): a primitive/array watchdog
// emit ack burned the deaf episode and the recovered report.
// It now re-arms like false/null at both sites; void/object
// acks stay delivered. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))

const makeWatchdog = (emit) => {
	let now = 1_000_000
	const watchdog = new SessionWatchdogService({
		bus: { emit },
		quietAfterMs: 1000,
		checkIntervalMs: 60_000,
		now: () => now
	})
	return { watchdog, advance: (ms) => { now += ms } }
}

for (const ack of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix2012: a deaf emit ack of ${String(ack)} re-arms the episode`, async () => {
		let emits = 0
		const { watchdog, advance } = makeWatchdog(async () => {
			emits += 1
			return ack
		})
		try {
			advance(2000)
			assert.equal(watchdog.checkNow(), true)
			await tick()
			assert.equal(watchdog.checkNow(), true, 'the refused report is retried')
			await tick()
			assert.equal(emits, 2)
		} finally {
			watchdog.dispose()
		}
	})

	test(`fix2012: a recovered emit ack of ${String(ack)} re-arms for a retry`, async () => {
		const states = []
		const { watchdog, advance } = makeWatchdog(async (_event, payload) => {
			states.push(payload.state)
			return payload.state === 'recovered' ? ack : undefined
		})
		try {
			advance(2000)
			assert.equal(watchdog.checkNow(), true)
			await tick()
			watchdog.markInbound()
			await tick()
			watchdog.markInbound()
			await tick()
			assert.deepEqual(states, ['deaf', 'recovered', 'recovered'])
		} finally {
			watchdog.dispose()
		}
	})
}

test('fix2012 control: void and object emit acks deliver once per episode', async () => {
	for (const ack of [undefined, { id: 'x' }]) {
		const states = []
		const { watchdog, advance } = makeWatchdog(async (_event, payload) => {
			states.push(payload.state)
			return ack
		})
		try {
			advance(2000)
			assert.equal(watchdog.checkNow(), true)
			await tick()
			assert.equal(watchdog.checkNow(), false)
			watchdog.markInbound()
			await tick()
			assert.deepEqual(states, ['deaf', 'recovered'])
		} finally {
			watchdog.dispose()
		}
	}
})
