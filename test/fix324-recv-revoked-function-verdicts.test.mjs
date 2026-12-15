// Fix 3.0.24 regression tests — HB-1004 addendum 242:
// `typeof === 'function'` answers 'function' for a
// revoked callable proxy, so the history-recv and
// anti-delete verdicts accepted seams that could never
// be called: the download route exploded raw at its call
// site, and the predicate/handler facets died silently
// from construction. The verdicts now probe liveness
// beside typeof, and a live downloader's raw failure
// takes a structured verdict at the fetch boundary.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { AntiDeleteWatcher } from '../dist/esm/services/anti-delete.js'
import { HistorySyncService } from '../dist/esm/services/history-pipeline.js'

const revokedCallable = () => {
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	revoke()
	return proxy
}

const assertStructured = (err, code, label) => {
	assert.ok(err instanceof KernelError, `${label}: expected a structured KernelError, got ${err}`)
	assert.equal(err.code, code, label)
}

test('HB-1004 add. 242: a revoked bus emit refuses structured at construction', () => {
	assert.throws(() => new HistorySyncService({ bus: { emit: revokedCallable() } }), (err) => {
		assertStructured(err, 'service/invalid-request', 'busEmit verdict')
		return true
	})
})

test('HB-1004 add. 242: a revoked downloadMedia refuses structured at construction', () => {
	assert.throws(
		() => new HistorySyncService({ bus: new TypedBus(), downloader: { downloadMedia: revokedCallable() } }),
		(err) => {
			assertStructured(err, 'service/invalid-request', 'downloadMedia verdict')
			return true
		}
	)
})

test('HB-1004 add. 242: a revoked shouldSyncHistoryMessage refuses structured at construction', () => {
	assert.throws(
		() => new HistorySyncService({ bus: new TypedBus(), shouldSyncHistoryMessage: revokedCallable() }),
		(err) => {
			assertStructured(err, 'service/invalid-request', 'predicate verdict')
			return true
		}
	)
})

test('HB-1004 add. 242: a live downloader throwing raw takes a structured verdict', async () => {
	const service = new HistorySyncService({
		bus: new TypedBus(),
		downloader: {
			downloadMedia: async () => {
				throw new Error('socket exploded')
			}
		}
	})
	try {
		await assert.rejects(
			service.handleNotification({ notification: { syncType: 3, directPath: '/mms/x' }, fromMe: true }),
			(err) => {
				assertStructured(err, 'service/history-sync-download-failed', 'download failure')
				return true
			}
		)
	} finally {
		service.dispose()
	}
})

test('HB-1004 add. 242: a structured downloader failure passes through as itself', async () => {
	const service = new HistorySyncService({
		bus: new TypedBus(),
		downloader: {
			downloadMedia: async () => {
				throw new KernelError('media/download-failed', 'the media download failed')
			}
		}
	})
	try {
		await assert.rejects(
			service.handleNotification({ notification: { syncType: 3, directPath: '/mms/x' }, fromMe: true }),
			(err) => {
				assertStructured(err, 'media/download-failed', 'structured passthrough')
				return true
			}
		)
	} finally {
		service.dispose()
	}
})

test('HB-1004 add. 242: a revoked anti-delete handler refuses structured at construction', () => {
	const messages = { onContent: undefined }
	assert.throws(() => new AntiDeleteWatcher(messages, revokedCallable()), (err) => {
		assertStructured(err, 'runtime/anti-delete-invalid-options', 'handler verdict')
		return true
	})
})

test('HB-1004 add. 242: a live anti-delete handler still delivers (control)', () => {
	const messages = { onContent: undefined }
	const seen = []
	const watcher = new AntiDeleteWatcher(messages, (info) => seen.push(info))
	try {
		messages.onContent({
			message: { id: 'M1', chatId: '628222@s.whatsapp.net', from: '628222@s.whatsapp.net', fromMe: false, content: { text: 'hi' }, timestamp: 1 },
			parsed: { content: { text: 'hi' } }
		})
		messages.onContent({
			message: { id: 'M2', chatId: '628222@s.whatsapp.net', from: '628222@s.whatsapp.net', fromMe: false, content: {}, timestamp: 2 },
			parsed: { content: { delete: { key: { chat: '628222@s.whatsapp.net', id: 'M1' } } } }
		})
		assert.equal(seen.length, 1)
		assert.equal(seen[0].message?.content?.text, 'hi')
	} finally {
		watcher.stop()
	}
})
