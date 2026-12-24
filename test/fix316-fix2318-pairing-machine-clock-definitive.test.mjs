// fix2318 (HB-907 addendum 7): a lawful PairingMachine clock
// carrying a definitive failure field was accepted and really
// used by chargeAttempt. It now refuses
// session/bad-pairing-config at construction, like a
// non-function clock. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { PairingMachine } from '../dist/esm/kernel/session/pairing.js'

const isBadConfig = (err) => err instanceof KernelError && err.code === 'session/bad-pairing-config'
const withFields = (value, fields) => Object.assign(value, fields)
const clock = () => 1_700_000_000_000

test('fix2318 control: a lawful clock constructs and charges', () => {
	const machine = new PairingMachine({ now: clock })
	machine.chargeAttempt()
	assert.deepEqual(machine.snapshotAttemptWindow(), { attempts: 1, windowStartedAt: 1_700_000_000_000 })
	// Legacy no-data fields stay lawful in the session domain.
	const legacy = new PairingMachine({ now: withFields(clock, { error: 0, errors: [] }) })
	legacy.chargeAttempt()
	assert.equal(legacy.attempts, 1)
})

for (const [label, fields] of [
	['error', { error: 'refused' }],
	['errors', { errors: ['refused'] }],
	['acknowledged-false', { acknowledged: false }]
]) {
	test(`fix2318: a clock with ${label} refuses construction`, () => {
		assert.throws(() => new PairingMachine({ now: withFields(clock, fields) }), isBadConfig)
	})
}

test('fix2318 contrast: a non-function clock refuses the same way', () => {
	assert.throws(() => new PairingMachine({ now: 'refused' }), isBadConfig)
})
