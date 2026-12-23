// fix1967 (HB-1028 addendum 6): chargeChallengeReissue passed
// its public observedNow snapshot to pruneWindow raw — a
// future value shifted the attempt window and refunded a
// failed machine, a seconds-unit value clamped the window
// start into the distant past with the same refund at the
// next observation, and NaN/string values were accepted
// silently. The snapshot now takes the epoch-millisecond
// domain of a clock reading, an earlier-than-window value
// never prunes, and a window-shifting value is judged
// against the machine's own clock. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PairingMachine } from '../dist/esm/kernel/session/pairing.js'

const T = 1_700_000_000_000
const WINDOW_MS = 1000

const makeFailedMachine = () => {
	let nowMs = T
	const machine = new PairingMachine({ maxAttempts: 2, attemptWindowMs: WINDOW_MS, now: () => nowMs })
	machine.restoreAttemptWindow({ attempts: 2, windowStartedAt: T })
	assert.equal(machine.state, 'failed')
	assert.equal(machine.attempts, 2)
	return { machine, advance: (ms) => { nowMs += ms } }
}

for (const observedNow of [Number.NaN, '1700000000000', Number.POSITIVE_INFINITY, -1, T + 0.5, 4_102_444_800_001, null, true, []]) {
	test(`fix1967: an out-of-domain observedNow (${String(observedNow)}) refuses bad-observed-now and charges nothing`, () => {
		const { machine } = makeFailedMachine()
		assert.throws(() => machine.chargeChallengeReissue('code', observedNow), (err) => err.code === 'session/bad-observed-now')
		assert.equal(machine.attempts, 2, 'the spent budget stands')
		assert.equal(machine.state, 'failed')
		assert.equal(machine.snapshotAttemptWindow().windowStartedAt, T)
	})
}

test('fix1967: a foreign future observedNow cannot refund a failed machine', () => {
	const { machine } = makeFailedMachine()
	machine.chargeChallengeReissue('code', T + WINDOW_MS + 1)
	assert.equal(machine.attempts, 2, 'the window did not shift on a foreign snapshot')
	assert.equal(machine.state, 'failed')
	assert.equal(machine.snapshotAttemptWindow().windowStartedAt, T)
})

test('fix1967: a seconds-unit observedNow cannot clamp the window start backwards', () => {
	const { machine } = makeFailedMachine()
	machine.chargeChallengeReissue('code', Math.floor(T / 1000))
	assert.equal(machine.attempts, 2, 'no refund at the next observation either')
	assert.equal(machine.snapshotAttemptWindow().windowStartedAt, T)
})

test('fix1967 control: a valid observedNow at the machine clock still charges', () => {
	const { machine } = makeFailedMachine()
	machine.chargeChallengeReissue('code', T)
	machine.chargeChallengeReissue('code', T)
	assert.equal(machine.codeReissues, 1)
	assert.equal(machine.attempts, 2)
})

test('fix1967 control: a genuinely elapsed window still shifts and refunds', () => {
	const { machine, advance } = makeFailedMachine()
	advance(WINDOW_MS)
	machine.chargeChallengeReissue('code', T + WINDOW_MS)
	assert.equal(machine.attempts, 0, 'the machine clock agrees the window elapsed')
})
