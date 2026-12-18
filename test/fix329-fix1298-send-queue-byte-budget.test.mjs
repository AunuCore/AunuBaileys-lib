// fix1298 (HB-615 addendum 1): the send queue capped
// entry count only — 500 snapshots at the 16 MiB
// per-entry cap retained gigabytes while pacing
// drained. The queue now holds an aggregate
// retained-byte budget (maxQueueBytes, default
// 32 MiB): a send whose snapshot would pass it takes
// the same send-queue-full verdict as the count
// ceiling, and bytes release as entries settle.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createSendQueue } from '../dist/esm/services/send-queue.js'

const PEER = '628111@s.whatsapp.net'
const codeOf = (e) => (e && typeof e === 'object' && typeof e.code === 'string' ? e.code : String(e))
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('fix1298: send queue refuses entries past its aggregate retained-byte budget', async () => {
	let releasePort
	const blocked = new Promise((resolve) => {
		releasePort = resolve
	})
	const queue = createSendQueue(async () => {
		await blocked
		return 'ok'
	}, {})
	try {
		const bigText = 'x'.repeat(4_000_000)
		const outcomes = []
		const pendingPs = []
		for (let i = 0; i < 20; i += 1) {
			pendingPs.push(queue.send(PEER, { text: bigText }).then(() => outcomes.push('resolved'), (e) => outcomes.push(codeOf(e))))
		}
		await sleep(200)
		const refused = outcomes.filter((o) => o === 'runtime/send-queue-full')
		assert.ok(refused.length >= 1, `entries past the byte budget must refuse, saw ${JSON.stringify(outcomes)}`)
		assert.ok(queue.pendingBytes <= 32 * 1024 * 1024, `retained bytes stay within the budget, saw ${queue.pendingBytes}`)
		assert.ok(queue.pendingBytes > 0, 'accepted entries retain their snapshot bytes')
		releasePort()
		await Promise.allSettled(pendingPs)
		assert.equal(queue.pendingBytes, 0, 'bytes release as entries settle')
		assert.equal(queue.pending, 0)
	} finally {
		releasePort()
		queue.dispose()
	}
})

test('fix1298: a small configured budget refuses the second retained entry', async () => {
	let releasePort
	const blocked = new Promise((resolve) => {
		releasePort = resolve
	})
	const queue = createSendQueue(
		async () => {
			await blocked
			return 'ok'
		},
		{ maxQueueBytes: 40 }
	)
	try {
		const first = queue.send(PEER, { text: 'x' }).then(() => 'resolved', (e) => codeOf(e))
		const second = queue.send(PEER, { text: 'y' }).then(() => 'resolved', (e) => codeOf(e))
		assert.equal(await second, 'runtime/send-queue-full')
		releasePort()
		assert.equal(await first, 'resolved')
		assert.equal(queue.pendingBytes, 0)
	} finally {
		releasePort()
		queue.dispose()
	}
})

test('fix1298: an invalid byte budget is refused at construction (control)', () => {
	assert.throws(() => createSendQueue(async () => 'ok', { maxQueueBytes: 0 }), (e) => /send-queue-invalid-options/.test(codeOf(e)))
	assert.throws(() => createSendQueue(async () => 'ok', { maxQueueBytes: 1.5 }), (e) => /send-queue-invalid-options/.test(codeOf(e)))
})

test('fix1298: ordinary sends under the budget resolve and release (control)', async () => {
	const queue = createSendQueue(async () => 'ok', {})
	try {
		await queue.send(PEER, { text: 'halo' })
		await queue.send(PEER, { text: 'lagi' })
		assert.equal(queue.pendingBytes, 0)
		assert.equal(queue.pending, 0)
	} finally {
		queue.dispose()
	}
})
