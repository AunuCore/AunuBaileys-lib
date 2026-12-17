// fix327-c5-history.test.mjs — batch 3.0.27 cluster
// C5-recv: HB-1086 add.1 (coalesce key collisions +
// missing fromMe/progress), HB-1059 add.8 (chain depth
// cap), HB-729 add.46 (strict options).

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { deflateSync } from 'node:zlib'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { HistorySyncService } from '../dist/esm/services/history-pipeline.js'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const buildDoc = (chunkOrder, progress) =>
	new ProtoWriter().varintField(1, 3).varintField(5, chunkOrder).varintField(6, progress).finish()

const makeService = (downloadMedia, options = {}) => {
	const bus = new TypedBus()
	const sets = []
	bus.on('messaging-history.set', (payload) => sets.push(payload))
	const service = new HistorySyncService({ bus, downloader: { downloadMedia }, ...options })
	return { bus, sets, service }
}

test('HB-1086 add.1: separator-bearing session ids do not collide with session+path pairs', async () => {
	let downloads = 0
	const { bus, sets, service } = makeService(async () => {
		downloads += 1
		await sleep(40)
		return deflateSync(buildDoc(1, 100))
	})
	try {
		const a = service.handleNotification({
			fromMe: false,
			notification: { syncType: 3, chunkOrder: 1, peerDataRequestSessionId: 'x|path:/p', progress: 100 }
		})
		const b = service.handleNotification({
			fromMe: true,
			notification: { syncType: 3, chunkOrder: 1, peerDataRequestSessionId: 'x', directPath: '/p', progress: 100 }
		})
		const [verdictA, verdictB] = await Promise.all([a, b])
		assert.equal(verdictA, false, 'the non-fromMe copy is refused on its own')
		assert.equal(verdictB, true, 'the genuine chunk processes on its own, not coalesced onto the refusal')
		assert.equal(downloads, 1)
		assert.equal(sets.length, 1)
	} finally {
		service.dispose()
		bus.dispose()
	}
})

test('HB-1086 add.1: progress distinguishes coalesce keys; true duplicates still coalesce', async () => {
	let downloads = 0
	const { bus, sets, service } = makeService(async () => {
		downloads += 1
		await sleep(40)
		return deflateSync(buildDoc(1, 100))
	})
	try {
		const base = { syncType: 3, chunkOrder: 1, directPath: '/p' }
		const [p50, p100, dup100] = await Promise.all([
			service.handleNotification({ fromMe: true, notification: { ...base, progress: 50 } }),
			service.handleNotification({ fromMe: true, notification: { ...base, progress: 100 } }),
			service.handleNotification({ fromMe: true, notification: { ...base, progress: 100 } })
		])
		assert.equal(p50, true)
		assert.equal(p100, true)
		assert.equal(dup100, true)
		assert.equal(downloads, 2, 'progress-50 and progress-100 are distinct chunks; the exact duplicate coalesces')
		assert.equal(sets.length, 2)
	} finally {
		service.dispose()
		bus.dispose()
	}
})

test('HB-1059 add.8: the serialization chain refuses past its depth cap', async () => {
	let release
	const gate = new Promise((resolve) => {
		release = resolve
	})
	let downloads = 0
	const { bus, service } = makeService(async () => {
		downloads += 1
		await gate
		return deflateSync(buildDoc(1, 100))
	})
	const keepalive = setInterval(() => {}, 25)
	try {
		const pending = []
		for (let index = 0; index < 80; index += 1) {
			// Wrap at once: queue-full rejections land
			// during the loop, before any allSettled could
			// attach.
			pending.push(
				service
					.handleNotification({
						fromMe: true,
						notification: { syncType: 3, chunkOrder: index + 1, directPath: `/p-${index}`, progress: 100 }
					})
					.then(
						(value) => ({ status: 'fulfilled', value }),
						(reason) => ({ status: 'rejected', reason })
					)
			)
		}
		await sleep(60)
		release()
		const settled = await Promise.all(pending)
		const refused = settled.filter(
			(entry) => entry.status === 'rejected' && entry.reason instanceof KernelError && entry.reason.code === 'service/history-sync-queue-full'
		)
		assert.ok(refused.length > 0, 'calls past the depth cap take the structured queue-full verdict')
		assert.ok(downloads <= 64, `queued work stays bounded, saw ${downloads} downloads`)
	} finally {
		clearInterval(keepalive)
		service.dispose()
		bus.dispose()
	}
})

test('HB-729 add.46: invalid timeout values and unknown option keys are refused', () => {
	const bus = new TypedBus()
	try {
		for (const options of [
			{ pausedTimeoutMs: 'x' },
			{ downloadTimeoutMs: Number.NaN },
			{ pausedTimeoutMs: 0 },
			{ downloadTimeoutMs: -5 },
			{ pausedTimeoutMS: 5 }
		]) {
			assert.throws(
				() => new HistorySyncService({ bus, ...options }),
				(error) => error instanceof KernelError && error.code === 'service/invalid-request',
				JSON.stringify(options)
			)
		}
		// Controls: valid options construct.
		const service = new HistorySyncService({ bus, pausedTimeoutMs: 1000, downloadTimeoutMs: 2000 })
		service.dispose()
	} finally {
		bus.dispose()
	}
})
