// fix1874 (HB-775 addendum 25): createBugLogs snapshotted
// sink/now bare, so method sink/clock keeping audit state
// on `this` wrote onto undefined/module scope instead of
// the host's options. Both bind to the options object.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createBugLogs } from '../dist/esm/diagnostics/bug-logs.js'

test('fix1874: method sink/now run against the options object', async () => {
	const options = {
		sink() {
			this.sinks = (this.sinks ?? 0) + 1
		},
		now() {
			this.nows = (this.nows ?? 0) + 1
			return 1700000000000
		}
	}
	const target = {
		async boom() {
			throw new Error('kaput')
		}
	}
	const logs = createBugLogs(target, options)
	await assert.rejects(logs.target.boom(), /kaput/)
	assert.equal(logs.recent().length, 1)
	assert.equal(logs.recent()[0].at, 1700000000000)
	assert.equal(options.sinks, 1, 'sink state lands on options')
	assert.equal(options.nows, 1, 'now state lands on options')
})

test('fix1874 control: closure sink/now work as before', async () => {
	let sinks = 0
	const logs = createBugLogs(
		{
			async boom() {
				throw new Error('kaput')
			}
		},
		{
			sink: () => {
				sinks += 1
			},
			now: () => 42
		}
	)
	await assert.rejects(logs.target.boom(), /kaput/)
	assert.equal(sinks, 1)
	assert.equal(logs.recent()[0].at, 42)
})
