// Fix 3.0.24 regression tests — HB-1004 addendum 241:
// shape probes (Array.isArray / instanceof) and host
// reads outside any guard threw raw TypeErrors on revoked
// proxies across the retry/history-recv surface: the
// pdo-resend ownJids probe, history-pipeline isRecord
// and bytes probes, the message-proto parse entry and
// its build-side bytes twin, anti-delete's options and
// onContent reads, and the history-sync on-demand entry.
// Every site now answers its structured verdict. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { AntiDeleteWatcher } from '../dist/esm/services/anti-delete.js'
import { HistorySyncService, processHistoryDocument } from '../dist/esm/services/history-pipeline.js'
import { buildHistorySyncOnDemandRequest, encodeHistorySyncOnDemandRequest } from '../dist/esm/services/history-sync.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'

const revokedValue = () => {
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	return proxy
}

const assertStructured = (err, code, label) => {
	assert.ok(err instanceof KernelError, `${label}: expected a structured KernelError, got ${err}`)
	assert.equal(err.code, code, label)
}

test('HB-1004 add. 241: a revoked ownJids refuses structured', () => {
	assert.throws(() => buildPdoResendKeys({ targetId: 'M1', ownJids: revokedValue() }), (err) => {
		assertStructured(err, 'pdo-resend/invalid-input', 'ownJids probe')
		return true
	})
})

test('HB-1004 add. 241: a revoked history document refuses structured', () => {
	assert.throws(() => processHistoryDocument(revokedValue()), (err) => {
		assertStructured(err, 'service/invalid-history-sync', 'isRecord probe')
		return true
	})
})

test('HB-1004 add. 241: a revoked inline payload refuses structured', async () => {
	const service = new HistorySyncService({ bus: new TypedBus() })
	try {
		await assert.rejects(
			service.handleNotification({
				notification: { syncType: 3, initialHistBootstrapInlinePayload: revokedValue() },
				fromMe: true
			}),
			(err) => {
				assertStructured(err, 'service/invalid-history-sync', 'inline bytes probe')
				return true
			}
		)
	} finally {
		service.dispose()
	}
})

test('HB-1004 add. 241: a revoked media credential refuses structured', async () => {
	const service = new HistorySyncService({
		bus: new TypedBus(),
		downloader: { downloadMedia: async () => new Uint8Array([1]) }
	})
	try {
		await assert.rejects(
			service.handleNotification({
				notification: { syncType: 3, directPath: '/mms/x', mediaKey: revokedValue() },
				fromMe: true
			}),
			(err) => {
				assertStructured(err, 'service/invalid-history-sync', 'credential bytes probe')
				return true
			}
		)
	} finally {
		service.dispose()
	}
})

test('HB-1004 add. 241: parseMessageProto refuses a revoked value structured', () => {
	assert.throws(() => parseMessageProto(revokedValue()), (err) => {
		assertStructured(err, 'content/empty-message', 'parse entry probe')
		return true
	})
})

test('HB-1004 add. 241: the build-side bytes gate refuses a revoked value structured', () => {
	assert.throws(
		() => buildMessageProto({ senderKeyDistribution: { groupId: '120363001@g.us', distribution: revokedValue() } }),
		(err) => {
			assertStructured(err, 'content/invalid-bytes', 'reqBytes probe')
			return true
		}
	)
})

test('HB-1004 add. 241: anti-delete refuses revoked options structured', () => {
	const messages = { onContent: undefined }
	assert.throws(() => new AntiDeleteWatcher(messages, () => {}, revokedValue()), (err) => {
		assertStructured(err, 'runtime/anti-delete-invalid-options', 'options reads')
		return true
	})
})

test('HB-1004 add. 241: anti-delete refuses a throwing maxMessages getter structured', () => {
	const messages = { onContent: undefined }
	const options = {}
	Object.defineProperty(options, 'maxMessages', {
		get() {
			throw revokedValue()
		}
	})
	assert.throws(() => new AntiDeleteWatcher(messages, () => {}, options), (err) => {
		assertStructured(err, 'runtime/anti-delete-invalid-options', 'maxMessages read')
		return true
	})
})

test('HB-1004 add. 241: anti-delete refuses a throwing onContent getter structured', () => {
	const messages = {}
	Object.defineProperty(messages, 'onContent', {
		get() {
			throw revokedValue()
		}
	})
	assert.throws(() => new AntiDeleteWatcher(messages, () => {}), (err) => {
		assertStructured(err, 'runtime/anti-delete-invalid-options', 'onContent read')
		return true
	})
})

test('HB-1004 add. 241: the on-demand entry refuses a revoked input structured', () => {
	assert.throws(() => buildHistorySyncOnDemandRequest(revokedValue()), (err) => {
		assertStructured(err, 'content/invalid-history-sync-on-demand-request', 'entry probe')
		return true
	})
})

test('HB-1004 add. 241: the on-demand entry refuses a throwing field getter structured', () => {
	const input = {
		chatJid: '628222@s.whatsapp.net',
		onDemandMsgCount: 10,
		accountLid: '628123@lid',
		oldestMsgId: 'M1',
		oldestMsgTimestampMs: 1,
		oldestMsgFromMe: false
	}
	Object.defineProperty(input, 'chatJid', {
		get() {
			throw revokedValue()
		}
	})
	assert.throws(() => buildHistorySyncOnDemandRequest(input), (err) => {
		assertStructured(err, 'content/invalid-history-sync-on-demand-request', 'field read')
		return true
	})
})

test('HB-1004 add. 241: encoding a revoked descriptor refuses structured', () => {
	assert.throws(() => encodeHistorySyncOnDemandRequest(revokedValue()), (err) => {
		assertStructured(err, 'content/history-sync-on-demand-wire-unrecorded', 'descriptor reads')
		return true
	})
})
