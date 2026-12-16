// fix326-b8-pairing-unknown-option.test.mjs — HB-729
// addendum 31 (batch 3.0.26 item 65): the PairingMachine
// constructor silently ignored unknown option keys — a
// `maxAttempt: 2` typo ran on the default budget of 5 with
// no signal. Unknown keys now refuse with
// bad-pairing-config. Fails when the fix is neutralized
// (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { PairingMachine } from '../dist/esm/kernel/session/index.js'

test('HB-729 add.31: a typo option key is refused, not defaulted', () => {
	assert.throws(
		() => new PairingMachine({ maxAttempt: 2 }),
		(error) => error?.code === 'session/bad-pairing-config'
	)
})

test('HB-729 add.31 control: the written keys construct normally', () => {
	const machine = new PairingMachine({ maxAttempts: 2, attemptWindowMs: 60_000, now: () => Date.now() })
	assert.equal(machine.state, 'idle')
})
