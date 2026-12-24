// fix2211 (HB-907 addendum 6): an attempt-window snapshot
// carrying a definitive refusal field was restored anyway
// and spent pairing budget from a snapshot declared
// failed. It now refuses with bad-pairing-window, state
// untouched, like the error-only snapshot already did.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { PairingMachine } from '../dist/esm/kernel/session/pairing.js'

const isCode = (code) => (err) => err instanceof KernelError && err.code === code
const NOW = 1_700_000_000_000
const machine = () => new PairingMachine({ now: () => NOW })

for (const [label, snapshot] of [
	['spent window error', { attempts: 5, windowStartedAt: NOW, error: 'refused' }],
	['partial window acknowledged-false', { attempts: 2, windowStartedAt: NOW, acknowledged: false }],
	['error-only contrast', { error: 'refused' }]
]) {
	test(`fix2211: a ${label} snapshot refuses restore, state untouched`, () => {
		const m = machine()
		assert.throws(() => m.restoreAttemptWindow(snapshot), isCode('session/bad-pairing-window'))
		assert.equal(m.state, 'idle')
		assert.equal(m.attempts, 0)
	})
}

test('fix2211: a refused restore leaves a prior window in place', () => {
	const m = machine()
	m.restoreAttemptWindow({ attempts: 2, windowStartedAt: NOW })
	assert.throws(
		() => m.restoreAttemptWindow({ attempts: 5, windowStartedAt: NOW, error: 'refused' }),
		isCode('session/bad-pairing-window')
	)
	assert.equal(m.state, 'idle')
	assert.equal(m.attempts, 2)
})

test('fix2211 control: lawful snapshots restore, spent and partial', () => {
	const spent = machine()
	spent.restoreAttemptWindow({ attempts: 5, windowStartedAt: NOW, acknowledged: true, error: null })
	assert.equal(spent.state, 'failed')
	assert.equal(spent.attempts, 5)

	const partial = machine()
	partial.restoreAttemptWindow({ attempts: 2, windowStartedAt: NOW, error: '' })
	assert.equal(partial.state, 'idle')
	assert.equal(partial.attempts, 2)
})
