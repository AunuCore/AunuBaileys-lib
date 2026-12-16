// fix326-b8-history-concurrent.test.mjs — HB-1086 (batch
// 3.0.26 item 156): handleNotification ran concurrently
// with itself — two calls for one notification both
// downloaded the blob and emitted 'messaging-history.set'
// twice, and two different chunks could emit out of order.
// Processing is now serialized per instance, and a
// duplicate of an in-flight notification coalesces onto
// the same verdict with no second download or emit.
// Fails when the fix is neutralized (toggle-verified).

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deflateSync } from 'node:zlib'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { HistorySyncService } from '../dist/esm/services/history-pipeline.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const buildDoc = (chunkOrder, progress) =>
	new ProtoWriter().varintField(1, 3).varintField(5, chunkOrder).varintField(6, progress).finish()

const makeService = (downloadMedia) => {
	const bus = new TypedBus()
	const sets = []
	bus.on('messaging-history.set', (payload) => sets.push(payload))
	const service = new HistorySyncService({ bus, downloader: { downloadMedia } })
	return { bus, sets, service }
}

test('HB-1086: concurrent duplicates download and emit once', async () => {
	let downloads = 0
	const { bus, sets, service } = makeService(async () => {
		downloads += 1
		await sleep(60)
		return deflateSync(buildDoc(1, 40))
	})
	const input = {
		fromMe: true,
		notification: { syncType: 3, chunkOrder: 1, directPath: '/mms/hist-1', progress: 40 }
	}
	const [first, second] = await Promise.all([service.handleNotification(input), service.handleNotification(input)])
	assert.equal(first, true)
	assert.equal(second, true)
	assert.equal(downloads, 1)
	assert.equal(sets.length, 1)
	service.dispose()
	bus.dispose()
})

test('HB-1086: different chunks emit in arrival order, not download order', async () => {
	const { bus, sets, service } = makeService(async (request) => {
		if (request.directPath === '/mms/hist-slow') {
			await sleep(80)
			return deflateSync(buildDoc(1, 40))
		}

		return deflateSync(buildDoc(2, 100))
	})
	const slow = service.handleNotification({
		fromMe: true,
		notification: { syncType: 3, chunkOrder: 1, directPath: '/mms/hist-slow', progress: 40 }
	})
	const fast = service.handleNotification({
		fromMe: true,
		notification: { syncType: 3, chunkOrder: 2, directPath: '/mms/hist-fast', progress: 100 }
	})
	await Promise.all([slow, fast])
	assert.deepEqual(
		sets.map((payload) => payload.chunkOrder),
		[1, 2]
	)
	service.dispose()
	bus.dispose()
})
