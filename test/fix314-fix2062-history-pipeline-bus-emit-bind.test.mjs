// fix2062 (HB-775 addendum 36): a live bus emit whose bind
// throws escaped the HistorySyncService constructor raw, with
// no structured code. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { HistorySyncService } from '../dist/esm/services/history-pipeline.js'

test('fix2062: a bind-throwing bus emit refuses service/invalid-request', () => {
	const emit = () => {}
	Object.defineProperty(emit, 'bind', {
		value: () => {
			throw new Error('bind boom')
		}
	})
	assert.throws(
		() => new HistorySyncService({ bus: { emit } }),
		(err) => err.code === 'service/invalid-request'
	)
})

test('fix2062 control: a plain bus constructs; a non-function emit keeps the same verdict', () => {
	assert.ok(new HistorySyncService({ bus: { emit: () => {} } }))
	assert.throws(
		() => new HistorySyncService({ bus: { emit: 'nope' } }),
		(err) => err.code === 'service/invalid-request'
	)
})
