// fix332-fix1588 — batch 3.0.32 item 20 (HB-676 addendum 160,
// run-3072): a tracked send settled by a transport close took a
// bare transport-closed verdict even when its frame had already
// been handed to sendTracked — the frame may have landed before
// the close, and the unmarked verdict invited a duplicating
// retry, the exact hazard the timeout verdict's mayStillDeliver
// exists to prevent. Handed-off sends now carry the mark on the
// close verdict; sends still queued behind the chain do not.
// Fully offline against the fake-server rig.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { makeClient, makeRig, registeredRaw, sleep, waitFor } from './helpers/fix326-b2-rig.mjs'

const startRegistered = async (rig, extra = {}) => {
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), ...extra })
	let prekeySeen = false
	const off = client.events.on('prekeys.upload', () => {
		prekeySeen = true
	})
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	await waitFor(() => prekeySeen, 'the post-connect pre-key pass settled', 30_000)
	off()
	return { client, holder }
}

const outcomeOf = (promise) =>
	promise.then(
		() => ({ ok: true }),
		(err) => ({ ok: false, err })
	)

test('fix1588: a close during a handed-off write marks mayStillDeliver', async () => {
	const keepalive = setInterval(() => {}, 1000)
	const rig = makeRig()
	let releaseGate
	rig.trackedGate = new Promise((resolve) => {
		releaseGate = resolve
	})
	const { client, holder } = await startRegistered(rig, { sendTimeoutMs: 30_000 })
	try {
		const pending = outcomeOf(client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'fix1588-close', type: 'get' } }))
		await waitFor(() => rig.trackedWrites >= 1, 'the write was handed to sendTracked')
		holder.transport.drop()
		const outcome = await pending
		assert.equal(outcome.ok, false)
		assert.ok(outcome.err instanceof KernelError)
		assert.equal(outcome.err.code, 'session/transport-closed')
		assert.equal(outcome.err.context?.mayStillDeliver, true, 'the handed-off frame may have landed before the close')
	} finally {
		releaseGate()
		clearInterval(keepalive)
		await client.end().catch(() => {})
	}
})

test('fix1588: a queued send never handed off takes the unmarked close verdict', async () => {
	const keepalive = setInterval(() => {}, 1000)
	const rig = makeRig()
	let releaseGate
	rig.trackedGate = new Promise((resolve) => {
		releaseGate = resolve
	})
	const { client, holder } = await startRegistered(rig, { sendTimeoutMs: 30_000 })
	try {
		const first = outcomeOf(client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'fix1588-first', type: 'get' } }))
		await waitFor(() => rig.trackedWrites >= 1, 'the first write was handed off')
		const second = outcomeOf(client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'fix1588-second', type: 'get' } }))
		await sleep(50)
		assert.equal(rig.trackedWrites, 1, 'the second send is still queued behind the chain')
		holder.transport.drop()
		const firstOutcome = await first
		const secondOutcome = await second
		assert.equal(firstOutcome.err.code, 'session/transport-closed')
		assert.equal(firstOutcome.err.context?.mayStillDeliver, true)
		assert.equal(secondOutcome.err.code, 'session/transport-closed')
		assert.equal(secondOutcome.err.context?.mayStillDeliver, undefined, 'a frame never handed off cannot have delivered')
	} finally {
		releaseGate()
		clearInterval(keepalive)
		await client.end().catch(() => {})
	}
})

test('fix1588 control: the timeout verdict keeps its mayStillDeliver mark', async () => {
	const keepalive = setInterval(() => {}, 1000)
	const rig = makeRig()
	let releaseGate
	rig.trackedGate = new Promise((resolve) => {
		releaseGate = resolve
	})
	const { client } = await startRegistered(rig, { sendTimeoutMs: 100 })
	try {
		const pending = outcomeOf(client.session.sendNodeTracked({ tag: 'iq', attrs: { id: 'fix1588-timeout', type: 'get' } }))
		await waitFor(() => rig.trackedWrites >= 1, 'the write was handed off')
		const outcome = await pending
		assert.equal(outcome.err.code, 'session/send-timeout')
		assert.equal(outcome.err.context?.mayStillDeliver, true)
	} finally {
		releaseGate()
		clearInterval(keepalive)
		await client.end().catch(() => {})
	}
})
