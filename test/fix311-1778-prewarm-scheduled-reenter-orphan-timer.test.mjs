// fix1778 (HB-496 addendum 4): a 'scheduled' prewarm listener that
// re-enters prewarm() cancels the first job before its timer is
// armed; the outer frame then armed a timer for the cancelled job,
// which no end() could clear. The outer frame must not arm a job
// that is no longer the active scheduled job.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'

const timeoutCount = () => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length

test('fix1778: re-entering prewarm from the scheduled listener leaves no orphan timer after end()', async () => {
	const client = createClient({ url: 'ws://rig.invalid', prewarmDelayMs: 3000, reconnect: { enabled: false } })
	const baseline = timeoutCount()
	let reentered = false
	client.events.on('prewarm', (event) => {
		if (event.status === 'scheduled' && !reentered) {
			reentered = true
			void client.prewarm()
		}
	})
	void client.prewarm()
	assert.equal(reentered, true)
	await client.end()
	assert.equal(timeoutCount(), baseline, 'no timer survives end()')
})
