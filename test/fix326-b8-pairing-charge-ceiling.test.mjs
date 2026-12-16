// fix326-b8-pairing-charge-ceiling.test.mjs — HB-516
// addendum 1 (batch 3.0.26 item 64): PairingMachine
// chargeAttempt() incremented without a ceiling or a state
// guard — a window restored at the 1000 cap plus one charge
// snapshot 1001, a shape the stores refuse, so the budget
// never persisted; charging a closed/failed machine also
// moved the counter. The charge now clamps at
// MAX_PAIRING_ATTEMPTS and no-ops in terminal states.
// Fails when the fix is neutralized (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { PairingMachine } from '../dist/esm/kernel/session/index.js'

test('HB-516 add.1: a charge at the restored cap never snapshots past it', () => {
	const machine = new PairingMachine({ maxAttempts: 1000 })
	machine.dispatch('begin')
	// Restore lands the counter on the written cap while
	// the machine is active: one more charge must clamp,
	// not snapshot a window the stores refuse.
	machine.restoreAttemptWindow({ attempts: 1000, windowStartedAt: Date.now() })
	assert.equal(machine.chargeAttempt(), true)
	assert.equal(machine.snapshotAttemptWindow().attempts, 1000)
})

test('HB-516 add.1: charging a closed machine spends nothing', () => {
	const machine = new PairingMachine()
	machine.dispatch('close')
	assert.equal(machine.state, 'closed')
	machine.chargeAttempt()
	assert.equal(machine.snapshotAttemptWindow().attempts, 0)
})

test('HB-516 add.1: charging a failed machine spends nothing', () => {
	const machine = new PairingMachine({ maxAttempts: 1 })
	machine.restoreAttemptWindow({ attempts: 1, windowStartedAt: Date.now() })
	assert.equal(machine.state, 'failed')
	machine.chargeAttempt()
	assert.equal(machine.snapshotAttemptWindow().attempts, 1)
})

test('HB-516 add.1 control: an active charge still spends and reports exhaustion', () => {
	const machine = new PairingMachine({ maxAttempts: 2 })
	machine.dispatch('begin')
	assert.equal(machine.chargeAttempt(), false)
	assert.equal(machine.chargeAttempt(), true)
	assert.equal(machine.snapshotAttemptWindow().attempts, 2)
})
