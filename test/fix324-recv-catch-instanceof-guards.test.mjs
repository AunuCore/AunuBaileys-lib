// Fix 3.0.24 regression tests — HB-1004 addendum 240:
// `instanceof` inside catch blocks runs getPrototypeOf on
// the caught value; a host getter throwing a REVOKED
// proxy made the catch itself throw a raw TypeError,
// replacing the structured verdict the catch exists to
// produce. The retry/history-recv catches (pdo-resend
// snapshot/length/walk, history-pipeline hostRead) now
// ask the prototype question under a guard. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { HistorySyncService } from '../dist/esm/services/history-pipeline.js'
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

test('HB-1004 add. 240: a targetId getter throwing a revoked proxy refuses structured', () => {
	const input = {}
	Object.defineProperty(input, 'targetId', {
		get() {
			throw revokedValue()
		}
	})
	assert.throws(() => buildPdoResendKeys(input), (err) => {
		assertStructured(err, 'pdo-resend/invalid-input', 'snapshot catch')
		return true
	})
})

test('HB-1004 add. 240: an ownJids length getter throwing a revoked proxy refuses structured', () => {
	const ownJids = new Proxy(['628111@s.whatsapp.net'], {
		get(target, prop) {
			if (prop === 'length') {
				throw revokedValue()
			}

			return Reflect.get(target, prop)
		}
	})
	assert.throws(() => buildPdoResendKeys({ targetId: 'M1', ownJids }), (err) => {
		assertStructured(err, 'pdo-resend/invalid-input', 'length-pin catch')
		return true
	})
})

test('HB-1004 add. 240: an ownJids element getter throwing a revoked proxy refuses structured', () => {
	const ownJids = ['628111@s.whatsapp.net']
	Object.defineProperty(ownJids, '0', {
		get() {
			throw revokedValue()
		}
	})
	assert.throws(() => buildPdoResendKeys({ targetId: 'M1', ownJids }), (err) => {
		assertStructured(err, 'pdo-resend/invalid-input', 'element-walk catch')
		return true
	})
})

test('HB-1004 add. 240: a plain Error throw still takes the same structured verdict (control)', () => {
	const input = {}
	Object.defineProperty(input, 'targetId', {
		get() {
			throw new Error('boom')
		}
	})
	assert.throws(() => buildPdoResendKeys(input), (err) => {
		assertStructured(err, 'pdo-resend/invalid-input', 'plain throw control')
		return true
	})
})

test('HB-1004 add. 240: a history bus getter throwing a revoked proxy refuses structured', () => {
	const options = {}
	Object.defineProperty(options, 'bus', {
		get() {
			throw revokedValue()
		}
	})
	assert.throws(() => new HistorySyncService(options), (err) => {
		assertStructured(err, 'service/invalid-request', 'hostRead catch')
		return true
	})
})

test('HB-1004 add. 240: a notification field getter throwing a revoked proxy refuses structured', async () => {
	const service = new HistorySyncService({ bus: new TypedBus() })
	try {
		const notification = { syncType: 3 }
		Object.defineProperty(notification, 'initialHistBootstrapInlinePayload', {
			get() {
				throw revokedValue()
			}
		})
		await assert.rejects(service.handleNotification({ notification, fromMe: true }), (err) => {
			assertStructured(err, 'service/invalid-history-sync', 'notification hostRead')
			return true
		})
	} finally {
		service.dispose()
	}
})
