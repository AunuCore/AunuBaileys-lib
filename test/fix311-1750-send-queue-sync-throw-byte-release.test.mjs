// fix311-1750 — HB-615 addendum 2: a send port that throws
// synchronously never produced the promise the retained-byte
// release rides, so each throw leaked its snapshot bytes until
// the queue wedged full forever. The sync throw now becomes the
// rejected promise the release settles on. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createSendQueue } from '../dist/esm/services/send-queue.js'

const PEER = '628111@s.whatsapp.net'
const codeOf = (e) => (e && typeof e === 'object' && typeof e.code === 'string' ? e.code : String(e))

test('fix1750: synchronous port throws release their retained bytes', async () => {
	let mode = 'sync-throw'
	const queue = createSendQueue(
		() => {
			if (mode === 'sync-throw') throw new Error('port exploded synchronously')
			if (mode === 'async-reject') return Promise.reject(new Error('port rejected'))
			return Promise.resolve('ok')
		},
		{ maxQueueBytes: 400 }
	)
	try {
		for (let i = 0; i < 6; i += 1) {
			await assert.rejects(queue.send(PEER, { text: 'x'.repeat(50) }), /port exploded synchronously/)
			assert.equal(queue.pendingBytes, 0, `bytes release after sync throw ${i + 1}`)
		}

		mode = 'async-reject'
		await assert.rejects(queue.send(PEER, { text: 'y'.repeat(50) }), /port rejected/)
		assert.equal(queue.pendingBytes, 0, 'async rejection still releases (control)')

		mode = 'ok'
		assert.equal(await queue.send(PEER, { text: 'halo' }), 'ok', 'the queue is not wedged full')
		assert.equal(queue.pendingBytes, 0)
		assert.notEqual(codeOf(new Error('x')), 'runtime/send-queue-full')
	} finally {
		queue.dispose()
	}
})
