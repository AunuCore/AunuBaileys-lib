// fix1532 — HB-676 addendum 159: pruneWindow read the
// injected clock up to three times per observation
// (future check, clamp, shift test), so a flipping
// clock clamped the window start to its first answer
// and measured the shift against its second, refunding
// the attempt budget inside one observation. One
// snapshot now judges the whole observation.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PairingMachine } from '../dist/esm/kernel/session/index.js'

test('flipping clock cannot clamp then shift in one prune observation', () => {
	const sequence = [0, 10000, 610000]
	let reads = 0
	const machine = new PairingMachine({ now: () => sequence[Math.min(reads++, sequence.length - 1)], maxAttempts: 5 })
	// restoreAttemptWindow ends in a prune observation:
	// the single snapshot (0) clamps the future start to
	// 0 and measures no elapsed window against itself,
	// so the spent budget stands.
	machine.restoreAttemptWindow({ attempts: 5, windowStartedAt: 10000 })
	assert.equal(machine.attempts, 5)
})

test('control: steady clock keeps the spent budget', () => {
	const machine = new PairingMachine({ now: () => 10000, maxAttempts: 5 })
	machine.restoreAttemptWindow({ attempts: 5, windowStartedAt: 10000 })
	assert.equal(machine.attempts, 5)
})

test('a genuinely shifted window still refunds the budget', () => {
	const machine = new PairingMachine({ now: () => 610000, maxAttempts: 5 })
	machine.restoreAttemptWindow({ attempts: 5, windowStartedAt: 10000 })
	assert.equal(machine.attempts, 0)
})
