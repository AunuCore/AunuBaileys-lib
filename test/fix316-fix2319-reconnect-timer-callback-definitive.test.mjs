// fix2319 (HB-930 addendum 5): a lawful ReconnectTimer
// callback carrying a definitive failure field was accepted
// and scheduled. It now refuses transport/bad-options at
// construction, like a non-function callback. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ReconnectTimer } from '../dist/esm/kernel/transport/transport.js'

const isBadOptions = (err) => err instanceof KernelError && err.code === 'transport/bad-options'
const withFields = (value, fields) => Object.assign(value, fields)

test('fix2319 control: a lawful callback constructs and schedules', () => {
	const timer = new ReconnectTimer({}, () => {})
	try {
		assert.equal(timer.schedule(), 1000)
		assert.equal(timer.pending, true)
	} finally {
		timer.stop()
	}
	// Legacy no-data fields stay lawful in this domain.
	const legacy = new ReconnectTimer({}, withFields(() => {}, { error: 0, errors: [] }))
	try {
		assert.equal(legacy.schedule(), 1000)
	} finally {
		legacy.stop()
	}
})

for (const [label, fields] of [
	['error', { error: 'refused' }],
	['errors', { errors: ['refused'] }],
	['acknowledged-false', { acknowledged: false }]
]) {
	test(`fix2319: a callback with ${label} refuses construction`, () => {
		assert.throws(() => new ReconnectTimer({}, withFields(() => {}, fields)), isBadOptions)
	})
}

test('fix2319 contrast: a non-function callback refuses the same way', () => {
	assert.throws(() => new ReconnectTimer({}, 'refused'), isBadOptions)
})
