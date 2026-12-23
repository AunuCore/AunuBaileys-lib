// fix1891 (HB-676 addendum 182): the watchdog judged only
// emit rejections, so a bus answering false/null burned the
// deaf episode (and the recovered report) with nothing
// reaching the host. A false/null ack now re-arms exactly
// like a rejection at both emit sites; a void ack stays
// delivered. Fully offline.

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

for (const ack of [false, null]) {
	test(`fix1891: a deaf emit ack of ${String(ack)} re-arms the episode`, async () => {
		let emits = 0
		const { watchdog, advance } = makeWatchdog(async () => {
			emits += 1
			return ack
		})
		try {
			advance(2000)
			assert.equal(watchdog.checkNow(), true, 'the first check fires')
			await tick()
			assert.equal(watchdog.checkNow(), true, 'the refused report is retried, not burned')
			await tick()
			assert.equal(emits, 2)
		} finally {
			watchdog.dispose()
		}
	})

	test(`fix1891: a recovered emit ack of ${String(ack)} re-arms for a retry`, async () => {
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
			assert.deepEqual(states, ['deaf', 'recovered', 'recovered'], 'the refused recovered report is retried')
		} finally {
			watchdog.dispose()
		}
	})
}

test('fix1891 control: void emit acks deliver once per episode', async () => {
	const states = []
	const { watchdog, advance } = makeWatchdog(async (_event, payload) => {
		states.push(payload.state)
	})
	try {
		advance(2000)
		assert.equal(watchdog.checkNow(), true)
		await tick()
		assert.equal(watchdog.checkNow(), false, 'a delivered deaf report is not repeated')
		watchdog.markInbound()
		await tick()
		watchdog.markInbound()
		await tick()
		assert.deepEqual(states, ['deaf', 'recovered'])
	} finally {
		watchdog.dispose()
	}
})
