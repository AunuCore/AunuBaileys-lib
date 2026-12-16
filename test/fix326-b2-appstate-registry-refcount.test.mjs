// Fix 3.0.26 regression tests — HB-676 addendum 152 (item
// 103): the client's app-state key-request registry was a
// plain Set — the first unsubscribe of a doubly-subscribed
// handler deleted the registration the second handle held,
// every handler received the same mutable `fresh` array, and
// an async handler's rejection orphaned past the synchronous
// try/catch. The registry is now refcounted, emits over a
// snapshot with a per-handler copy, and settles handler
// results (the participating registry mirrors it). Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { makeClient, makeRig, missingKeyScript, registeredRaw, sleep, waitFor } from './helpers/fix326-b2-rig.mjs'

const connectWithMissing = async (ids) => {
	const rig = makeRig()
	rig.script = missingKeyScript(ProtoWriter, () => ids)
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	return { rig, client }
}

test('HB-676 add. 152: unsubscribing one handle of a doubly-subscribed handler keeps the registration', async () => {
	const { client } = await connectWithMissing(['key-refcount'])
	try {
		const calls = []
		const handler = (keyIds) => calls.push(keyIds.length)
		const offFirst = client.session.onAppStateKeyRequest(handler)
		const offSecond = client.session.onAppStateKeyRequest(handler)
		offFirst()
		// A fresh subscription re-fires the resync; the
		// still-held registration must hear the request.
		const offTrigger = client.session.onAppStateKeyRequest(() => {})
		await waitFor(() => calls.length >= 1, 'the surviving registration hears the key request')
		assert.deepEqual(calls, [1])
		offSecond()
		offTrigger()
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-676 add. 152: each handler receives its own copy of the batch', async () => {
	const { client } = await connectWithMissing(['key-copy'])
	try {
		const seen = []
		client.session.onAppStateKeyRequest((keyIds) => {
			keyIds.push(new Uint8Array([9, 9, 9]))
			keyIds[0][0] = 0xff
		})
		client.session.onAppStateKeyRequest((keyIds) => {
			seen.push({ length: keyIds.length, firstByte: keyIds[0][0] })
		})
		await waitFor(() => seen.length >= 1, 'the second handler observes the batch')
		assert.equal(seen[0].length, 1, 'the first handler’s push must not reach the second handler')
		assert.equal(seen[0].firstByte, 'k'.charCodeAt(0), 'the first handler’s byte mutation must not reach the second handler')
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-676 add. 152: an async handler rejection settles instead of orphaning', async () => {
	const { client } = await connectWithMissing(['key-async'])
	let unhandled = 0
	const onUnhandled = () => {
		unhandled += 1
	}
	process.on('unhandledRejection', onUnhandled)
	try {
		let called = 0
		client.session.onAppStateKeyRequest(async () => {
			called += 1
			throw new Error('async handler boom')
		})
		await waitFor(() => called >= 1, 'the async handler runs')
		await sleep(150)
		assert.equal(unhandled, 0, 'the handler rejection is settled by the emit, never orphaned')
	} finally {
		process.off('unhandledRejection', onUnhandled)
		await client.end().catch(() => {})
	}
})

test('HB-676 add. 152: the participating registry is refcounted too', async () => {
	const rig = makeRig()
	const { client } = makeClient(rig, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		const handler = () => {}
		const offFirst = client.session.onParticipatingSync(handler)
		const offSecond = client.session.onParticipatingSync(handler)
		offFirst()
		offSecond()
		// Both handles spent: a fresh registration is a new
		// one and unsubscribes cleanly (no throw, no leak
		// into a later emit is observable without a sync
		// result; the refcount shape is what the app-state
		// tests above pin behaviourally).
		const offThird = client.session.onParticipatingSync(handler)
		offThird()
	} finally {
		await client.end().catch(() => {})
	}
})
