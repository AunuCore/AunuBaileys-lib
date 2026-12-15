// Fix 3.0.24 regression tests — HB-1004 addendum 268
// (history + privacy slices): both services validated the
// bus emit slot at construction and then read it live per
// operation. A throwing/rejecting emit escaped after the
// operation had already landed — a history chunk was
// consumed (its isLatest latch stands before the emit) yet
// reported failed, and a privacy write already applied on
// the server reported failure. The emit slot is now
// snapshotted at construction and isolated from the
// operation's verdict. Fully offline.

import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { HistorySyncService } from '../dist/esm/services/history-pipeline.js'
import { PrivacyService } from '../dist/esm/services/privacy.js'

const recentDoc = (progress) => {
	const writer = new ProtoWriter().varintField(1, 3).varintField(6, progress)
	return writer.finish()
}
const inlineNotification = (doc) => ({
	notification: { syncType: 3, initialHistBootstrapInlinePayload: deflateSync(doc) },
	fromMe: true
})

test('HB-1004 add. 268: a throwing history emit loses the event, not the chunk verdict', async () => {
	let emits = 0
	const bus = {
		emit() {
			emits += 1
			throw new Error('host bus exploded')
		}
	}
	const service = new HistorySyncService({ bus, pausedTimeoutMs: 30 })
	try {
		assert.equal(await service.handleNotification(inlineNotification(recentDoc(80))), true, 'the chunk counts as handled')
		assert.equal(await service.handleNotification(inlineNotification(recentDoc(100))), true)
		assert.ok(emits >= 2, 'the set emits were attempted through the snapshot')
	} finally {
		service.dispose()
	}
})

test('HB-1004 add. 268: a rejecting history emit orphans nothing', async () => {
	const orphans = []
	const onOrphan = (err) => orphans.push(err)
	process.on('unhandledRejection', onOrphan)
	const bus = {
		emit: async () => {
			throw new Error('async host bus exploded')
		}
	}
	const service = new HistorySyncService({ bus, pausedTimeoutMs: 30 })
	try {
		assert.equal(await service.handleNotification(inlineNotification(recentDoc(100))), true)
		await new Promise((resolve) => setTimeout(resolve, 50))
		assert.equal(orphans.length, 0, 'no unhandled rejection escapes the emit')
	} finally {
		process.off('unhandledRejection', onOrphan)
		service.dispose()
	}
})

test('HB-1004 add. 268: swapping bus.emit after construction does not reach the service', async () => {
	const seen = []
	const bus = {
		emit(event, payload) {
			seen.push({ event, payload })
		}
	}
	const service = new HistorySyncService({ bus, pausedTimeoutMs: 30 })
	try {
		bus.emit = () => {
			throw new Error('swapped emit must never run')
		}

		assert.equal(await service.handleNotification(inlineNotification(recentDoc(100))), true)
		assert.equal(seen.filter((entry) => entry.event === 'messaging-history.set').length, 1, 'the construction snapshot received the set')
		assert.equal(seen[0].payload.isLatest, true)
	} finally {
		service.dispose()
	}
})

const privacyPort = () => {
	const queries = []
	return {
		queries,
		query: async (node) => {
			queries.push(node)
			return { tag: 'iq', attrs: { type: 'result' }, content: [] }
		}
	}
}

test('HB-1004 add. 268: a throwing privacy emit does not fail a landed write', async () => {
	const port = privacyPort()
	const bus = {
		emit() {
			throw new Error('host bus exploded')
		}
	}
	const privacy = new PrivacyService(port, bus)
	await privacy.setPrivacy('last', 'none')
	assert.equal(port.queries.length, 1, 'the iq landed')
})

test('HB-1004 add. 268: a rejecting privacy emit orphans nothing', async () => {
	const orphans = []
	const onOrphan = (err) => orphans.push(err)
	process.on('unhandledRejection', onOrphan)
	const port = privacyPort()
	const bus = {
		emit: async () => {
			throw new Error('async host bus exploded')
		}
	}
	const privacy = new PrivacyService(port, bus)
	try {
		await privacy.setPrivacy('last', 'none')
		await new Promise((resolve) => setTimeout(resolve, 50))
		assert.equal(orphans.length, 0)
	} finally {
		process.off('unhandledRejection', onOrphan)
	}
})

test('HB-1004 add. 268: swapping privacy bus.emit after construction does not reach the service', async () => {
	const port = privacyPort()
	const seen = []
	const bus = {
		emit(event, payload) {
			seen.push({ event, payload })
		}
	}
	const privacy = new PrivacyService(port, bus)
	bus.emit = () => {
		throw new Error('swapped emit must never run')
	}

	await privacy.setPrivacy('profile', 'contacts')
	assert.deepEqual(seen, [{ event: 'settings.update', payload: { category: 'profile', value: 'contacts' } }])
})
