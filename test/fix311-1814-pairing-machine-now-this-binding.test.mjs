// fix1814 (HB-775 addendum 14): PairingMachine called the host
// clock unbound — a method clock reading its state from options
// threw on every read and silently degraded to the wall clock.
// The clock is called with the options object as `this`.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PairingMachine } from '../dist/esm/kernel/session/pairing.js'

test('fix1814: the pairing clock runs with the host options as this', () => {
	const options = {
		now() {
			this.nows = (this.nows ?? 0) + 1
			return this.t ?? 1_000_000
		}
	}
	const machine = new PairingMachine(options)
	machine.dispatch('begin')
	machine.dispatch('attempt-failed')
	assert.ok(options.nows >= 1, 'the clock counted on options')
	assert.equal(machine.snapshotAttemptWindow().windowStartedAt, 1_000_000, 'the window stamp is the host clock reading')
})
