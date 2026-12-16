// Fix 3.0.26 regression tests — HB-891 addendum 8 (item 6):
// the client's tracked-send chain had no depth cap — a
// slow-but-settling transport write accumulated one chain
// link and pendingSends entry per sendNodeTracked call
// without refusal. Past the ceiling a tracked send now
// refuses session/send-queue-full before registering. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeClient, makeRig, registeredRaw, waitFor } from './helpers/fix326-b2-rig.mjs'

test('HB-891 add. 8: tracked sends past the queue ceiling refuse queue-full', async () => {
	const rig = makeRig()
	let releaseGate
	rig.trackedGate = new Promise((resolve) => {
		releaseGate = resolve
	})
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		const node = { tag: 'iq', attrs: { type: 'get', to: 's.whatsapp.net' }, content: [{ tag: 'ping', attrs: {} }] }
		const pending = []
		for (let i = 0; i < 1000; i++) {
			pending.push(client.session.sendNodeTracked(node))
		}

		await assert.rejects(
			client.session.sendNodeTracked(node),
			(err) => err !== null && typeof err === 'object' && err.code === 'session/send-queue-full'
		)
		releaseGate()
		await Promise.all(pending)
		await waitFor(() => rig.trackedWrites >= 1000, 'every queued write lands after the gate opens')
		// The queue drained: a fresh tracked send registers
		// and settles normally.
		await client.session.sendNodeTracked(node)
	} finally {
		releaseGate()
		await client.end().catch(() => {})
	}
})
