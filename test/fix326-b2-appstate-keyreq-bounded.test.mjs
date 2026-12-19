// Fix 3.0.26 regression tests — HB-1035 addendum 42 (item
// 18): appStateKeyRequested had no cap and was never cleared
// on transport close, so server-named missing key ids
// accumulated for the client's whole life and a mark
// surviving a reconnect suppressed the next session's fetch
// for that id forever. The set is now FIFO-capped and
// cleared with the session. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { makeClient, makeRig, missingKeyScript, registeredRaw, waitFor } from './helpers/fix326-b2-rig.mjs'

const idsOf = (batch) => batch.map((keyId) => Buffer.from(keyId).toString('utf8'))

test('HB-1035 add. 42: marks evict FIFO past the cap, so evicted ids request again', async () => {
	const rig = makeRig()
	let currentIds = []
	rig.script = missingKeyScript(ProtoWriter, () => currentIds)
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		const requested = []
		client.session.onAppStateKeyRequest((keyIds) => requested.push(...idsOf(keyIds)))
		const runPass = async (ids) => {
			currentIds = ids
			const before = requested.length
			const off = client.session.onAppStateKeyRequest(() => {})
			await waitFor(() => requested.length > before, `pass requesting ${ids[0]}`)
			off()
		}

		// 17 passes × 16 ids = 272 marks against a 256 cap:
		// the first pass's ids evict.
		for (let pass = 0; pass < 17; pass++) {
			await runPass(Array.from({ length: 16 }, (_, i) => `key-${pass}-${i}`))
		}

		assert.equal(requested.length, 272)
		// Replay the evicted first pass: its ids request
		// again instead of staying suppressed forever.
		await runPass(Array.from({ length: 16 }, (_, i) => `key-0-${i}`))
		assert.equal(requested.length, 288, 'evicted ids are requested again')
		// Replay a recent pass: still marked, no re-request.
		currentIds = Array.from({ length: 16 }, (_, i) => `key-16-${i}`)
		const before = requested.length
		const off = client.session.onAppStateKeyRequest(() => {})
		await new Promise((resolve) => setTimeout(resolve, 400))
		off()
		assert.equal(requested.length, before, 'recently marked ids stay deduped')
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-1035 add. 42: marks clear on transport close, so the next session requests again', async () => {
	const rig = makeRig()
	rig.script = missingKeyScript(ProtoWriter, () => ['key-session'])
	const { client, holder } = makeClient(rig, {
		initialCreds: registeredRaw(),
		reconnect: { enabled: true, backoff: { baseMs: 50, factor: 1, maxMs: 50 } }
	})
	try {
		await client.connect()
		const requested = []
		client.session.onAppStateKeyRequest((keyIds) => requested.push(...idsOf(keyIds)))
		await waitFor(() => requested.length >= 1, 'the first session requests the key')
		holder.transport.drop()
		await waitFor(() => holder.transports.length >= 2, 'the reconnect transport')
		await waitFor(() => client.session.state() === 'registered', 'the second session registers')
		// HB-1035 addendum 59: the fetch rides the dirty
		// mark, so the second session's request follows the
		// server's mark, not registration alone.
		holder.transport.sendNode({
			tag: 'ib',
			attrs: {},
			content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: '222' } }]
		})
		await waitFor(() => requested.length >= 2, 'the second session requests the key again')
		assert.deepEqual(requested, ['key-session', 'key-session'])
	} finally {
		await client.end().catch(() => {})
	}
})
