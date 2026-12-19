// fix1606-reissue-charge-prune.test.mjs — batch 3.0.32 item 38
// HB-1028 addendum 5: a shifted attempt window re-arms the
// reissue counters only at prune points. Dispatch pruned;
// chargeChallengeReissue did not, so a direct charge after
// the shift still met the spent budget the window had
// already refunded.

import assert from 'node:assert/strict'
import test from 'node:test'

import { PairingMachine } from '../dist/esm/kernel/session/pairing.js'

const hasCode = (code) => (err) => err && err.code === code

test('HB-1028 add. 5: a direct charge after the window shifts sees the re-armed budget', () => {
	let nowMs = 100_000
	const machine = new PairingMachine({ attemptWindowMs: 1000, now: () => nowMs })
	machine.restoreAttemptWindow({ attempts: 1, windowStartedAt: nowMs })
	// Spend the code budget: initial + 3 reissues.
	machine.chargeChallengeReissue('code')
	machine.chargeChallengeReissue('code')
	machine.chargeChallengeReissue('code')
	machine.chargeChallengeReissue('code')
	assert.throws(() => machine.chargeChallengeReissue('code'), hasCode('session/challenge-reissue-exhausted'))

	// The window shifts; the next direct charge observes it.
	nowMs += 1000
	machine.chargeChallengeReissue('code')
	machine.chargeChallengeReissue('code')
	machine.chargeChallengeReissue('code')
	machine.chargeChallengeReissue('code')
	assert.throws(() => machine.chargeChallengeReissue('code'), hasCode('session/challenge-reissue-exhausted'))
})
