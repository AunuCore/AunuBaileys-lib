// fix1779 (HB-676 addendum 162): dispatch('challenge-reissued')
// snapshotted the clock before the transition lookup, but
// chargeChallengeReissue -> pruneWindow() read the host clock a
// second time after the lookup. A reentrant clock dispatching
// 'close' on that second read left the machine closed, and the
// outer frame overwrote it with the stale awaiting-scan transition.
// The dispatch snapshot is threaded through the charge instead.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PairingMachine } from '../dist/esm/kernel/session/pairing.js'

test('fix1779: challenge-reissued reads the host clock once and cannot resurrect a closed machine', () => {
	let machine
	let armed = false
	let readsWhileArmed = 0
	machine = new PairingMachine({
		now: () => {
			if (armed) {
				readsWhileArmed += 1
				if (readsWhileArmed === 2) {
					machine.dispatch('close')
				}
			}

			return 1_000_000
		}
	})
	machine.dispatch('begin')
	machine.dispatch('transport-open')
	machine.dispatch('handshake-done')
	assert.equal(machine.state, 'awaiting-scan')
	armed = true
	machine.dispatch('challenge-reissued')
	assert.equal(readsWhileArmed, 1, 'the reissue charge spends the dispatch clock snapshot')
	assert.equal(machine.state, 'awaiting-scan')
	assert.ok(
		machine.transitions.every((entry) => entry.from !== 'closed'),
		'no illegal closed -> awaiting-scan transition is recorded'
	)
})
