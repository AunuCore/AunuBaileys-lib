// fix2104 (HB-676 addendum 245): an emit result record
// carrying acknowledged:false or a non-empty error field
// read as delivered, burning the deaf/recovered report for
// the episode with no retry. It now re-arms like false/null;
// lawful record acks stay delivered. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'

const tick = () => new Promise((resolve) => setImmediate(resolve))
const DEFINITIVE = [
	['acknowledged-false', { acknowledged: false }],
	['error-record', { error: 'bus down' }]
]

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

for (const [label, ack] of DEFINITIVE) {
	test(`fix2104: a deaf emit ${label} record re-arms the episode`, async () => {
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

	test(`fix2104: a recovered emit ${label} record re-arms for a retry`, async () => {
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

test('fix2104 control: lawful emit record acks deliver once per episode', async () => {
	for (const ack of [undefined, {}, { acknowledged: true, error: null }, Object.defineProperty({}, 'acknowledged', { get() { throw new Error('boom') } })]) {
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
