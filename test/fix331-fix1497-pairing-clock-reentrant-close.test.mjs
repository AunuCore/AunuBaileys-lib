// fix1497 — HB-676 addendum 157: a reentrant host clock
// in the PairingMachine charge path resurrected a closed
// machine. The charge stamp read the clock after the
// transition was found, so a clock dispatching `close`
// reentrantly saw the outer frame write its stale
// transition over `closed` (closed-attempt-failed->
// recovering). The clock snapshot is now taken before
// any state judgement in dispatch and chargeAttempt.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PairingMachine } from '../dist/esm/kernel/session/index.js'

const T = 1_700_000_000_000

test('reentrant clock close during dispatch charge does not resurrect the machine', () => {
	let armed = false
	let machine
	const now = () => {
		if (armed) {
			armed = false
			machine.dispatch('close')
		}

		return T
	}
	machine = new PairingMachine({ now })
	machine.dispatch('begin')
	armed = true
	assert.throws(
		() => machine.dispatch('attempt-failed'),
		(err) => err?.code === 'session/illegal-transition'
	)
	assert.equal(machine.state, 'closed')
	assert.equal(machine.attempts, 0)
	assert.deepEqual(
		machine.transitions.map((t) => `${t.from}-${t.event}->${t.to}`),
		['idle-begin->connecting', 'connecting-close->closed']
	)
})

test('control: plain clock dispatch charges and transitions normally', () => {
	const machine = new PairingMachine({ now: () => T })
	machine.dispatch('begin')
	const result = machine.dispatch('attempt-failed')
	assert.equal(result.state, 'recovering')
	assert.equal(machine.attempts, 1)
})

test('reentrant clock close during chargeAttempt spends nothing on the closed machine', () => {
	let armed = false
	let machine
	const now = () => {
		if (armed) {
			armed = false
			machine.dispatch('close')
		}

		return T
	}
	machine = new PairingMachine({ now })
	machine.dispatch('begin')
	machine.dispatch('transport-open')
	machine.dispatch('handshake-done-code')
	armed = true
	const exhausted = machine.chargeAttempt()
	assert.equal(machine.state, 'closed')
	assert.equal(machine.attempts, 0)
	assert.equal(exhausted, false)
})
