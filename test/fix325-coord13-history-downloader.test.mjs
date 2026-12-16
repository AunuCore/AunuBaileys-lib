// fix325-coord13-history-downloader.test.mjs — COORD13 (batch 3.0.25)
//
// Item 376 (HB-1043 addendum 25): the history pipeline
//   awaited its media downloader with no time bound and
//   no dispose settlement — a downloader that never
//   settled parked handleNotification forever and
//   dispose() woke nothing. The download now races a
//   bound (downloadTimeoutMs) and a dispose waiter that
//   removes itself as the wait settles.
//
// Fully offline: fake bus + fake downloaders only.

import assert from 'node:assert/strict'
import test from 'node:test'
import { deflateSync } from 'node:zlib'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { HistorySyncService } from '../dist/esm/services/history-pipeline.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const KEY = new Uint8Array(32).fill(9)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const within = (promise, ms = 1000) =>
	Promise.race([promise, sleep(ms).then(() => 'hung')])

const historyDoc = () => new ProtoWriter().varintField(1, 3).varintField(5, 1).varintField(6, 50).finish()

const makeService = (options = {}) => {
	const bus = new TypedBus()
	const sets = []
	bus.on('messaging-history.set', (payload) => sets.push(payload))
	const service = new HistorySyncService({ bus, ...options })
	return { sets, service }
}

const notification = { syncType: 3, chunkOrder: 1, directPath: '/hist', mediaKey: KEY }

test('item 376 (HB-1043 add. 25): a downloader that never settles times out structured', async () => {
	const { service } = makeService({
		downloader: { downloadMedia: () => new Promise(() => {}) },
		downloadTimeoutMs: 30
	})
	const outcome = await within(
		service.handleNotification({ notification, fromMe: true }).then(
			() => 'resolved',
			(err) => err
		)
	)
	assert.notEqual(outcome, 'hung', 'handleNotification must settle at the download bound')
	assert.ok(hasCode('service/history-sync-download-timeout')(outcome), `got ${outcome}`)
	service.dispose()
})

test('item 376 (HB-1043 add. 25): dispose settles an in-flight download at once', async () => {
	const { sets, service } = makeService({
		downloader: { downloadMedia: () => new Promise(() => {}) }
	})
	const pending = service.handleNotification({ notification, fromMe: true })
	await sleep(10)
	service.dispose()
	const outcome = await within(pending.then((value) => value, (err) => err))
	assert.equal(outcome, false, 'the disposed in-flight notification settles refused, not parked')
	assert.deepEqual(sets, [], 'nothing is emitted for the disposed chunk')
})

test('item 376 control: a settling downloader still processes the chunk', async () => {
	const { sets, service } = makeService({
		downloader: { downloadMedia: async () => deflateSync(historyDoc()) },
		downloadTimeoutMs: 1000
	})
	const ok = await within(service.handleNotification({ notification, fromMe: true }))
	assert.equal(ok, true)
	assert.equal(sets.length, 1)
	service.dispose()
})

test('item 376 control: a downloader failure keeps its structured verdict', async () => {
	const { service } = makeService({
		downloader: {
			downloadMedia: async () => {
				throw new Error('host down')
			}
		},
		downloadTimeoutMs: 1000
	})
	await assert.rejects(
		() => service.handleNotification({ notification, fromMe: true }),
		hasCode('service/history-sync-download-failed')
	)
	service.dispose()
})
