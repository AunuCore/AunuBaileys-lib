// Fix 3.0.24 regression tests — HB-1004 addendum 269:
// residual raw host reads. (a) History document list
// iteration ran outside the guard, so a throwing iterator
// or element getter escaped processHistoryDocument raw.
// (b) Event-bridge and privacy shape probes
// (Array.isArray / instanceof / typeof) threw raw or
// accepted dead seams on revoked values. (c) The
// event-bridge connection forward read payload.state and
// payload.reason twice, forwarding contradictory facts
// from a flipping getter. Iteration is snapshotted
// inside the guard, probes are guarded/liveness-checked,
// and each forwarded fact is pinned to one read. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ClientEventBridge } from '../dist/esm/services/event-bridge.js'
import { processHistoryDocument } from '../dist/esm/services/history-pipeline.js'
import { PrivacyService } from '../dist/esm/services/privacy.js'

const revokedValue = () => {
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	return proxy
}
const revokedCallable = () => {
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	revoke()
	return proxy
}

const assertStructured = (err, code, label) => {
	assert.ok(err instanceof KernelError, `${label}: expected a structured KernelError, got ${err}`)
	assert.equal(err.code, code, label)
}

const baseDocument = () => ({
	syncType: 3,
	conversations: [],
	statusV3Messages: [],
	pushnames: [],
	pastParticipants: [],
	phoneNumberToLidMappings: []
})

test('HB-1004 add. 269: a throwing mappings iterator refuses structured', () => {
	const document = baseDocument()
	document.phoneNumberToLidMappings = {
		[Symbol.iterator]() {
			throw new Error('iterator exploded')
		}
	}
	assert.throws(() => processHistoryDocument(document), (err) => {
		assertStructured(err, 'service/invalid-history-sync', 'mappings iteration')
		return true
	})
})

test('HB-1004 add. 269: a throwing conversations element getter refuses structured', () => {
	const document = baseDocument()
	document.conversations = new Proxy([{ id: '628222@s.whatsapp.net', messages: [] }], {
		get(target, prop) {
			if (prop === '0') {
				throw revokedValue()
			}

			return Reflect.get(target, prop)
		}
	})
	assert.throws(() => processHistoryDocument(document), (err) => {
		assertStructured(err, 'service/invalid-history-sync', 'conversations iteration')
		return true
	})
})

test('HB-1004 add. 269: a throwing conversation messages iterator refuses structured', () => {
	const document = baseDocument()
	document.conversations = [
		{
			id: '628222@s.whatsapp.net',
			messages: {
				[Symbol.iterator]() {
					throw new Error('iterator exploded')
				}
			}
		}
	]
	assert.throws(() => processHistoryDocument(document), (err) => {
		assertStructured(err, 'service/invalid-history-sync', 'messages iteration')
		return true
	})
})

test('HB-1004 add. 269: the bridge refuses revoked buses structured', () => {
	const serviceBus = { emit() {} }
	assert.throws(() => new ClientEventBridge(revokedValue(), serviceBus), (err) => {
		assertStructured(err, 'service/invalid-request', 'client bus probe')
		return true
	})
	const clientBus = { on: () => () => {} }
	assert.throws(() => new ClientEventBridge(clientBus, revokedValue()), (err) => {
		assertStructured(err, 'service/invalid-request', 'service bus probe')
		return true
	})
})

test('HB-1004 add. 269: the bridge refuses a revoked on/emit slot structured', () => {
	assert.throws(() => new ClientEventBridge({ on: revokedCallable() }, { emit() {} }), (err) => {
		assertStructured(err, 'service/invalid-request', 'on slot verdict')
		return true
	})
	assert.throws(() => new ClientEventBridge({ on: () => () => {} }, { emit: revokedCallable() }), (err) => {
		assertStructured(err, 'service/invalid-request', 'emit slot verdict')
		return true
	})
})

test('HB-1004 add. 269: a subscribe throw of a revoked value refuses structured', () => {
	const clientBus = {
		on() {
			throw revokedValue()
		}
	}
	const bridge = new ClientEventBridge(clientBus, { emit() {} })
	assert.throws(() => bridge.start(), (err) => {
		assertStructured(err, 'service/invalid-request', 'subscribe catch')
		return true
	})
})

test('HB-1004 add. 269: a revoked unsubscribe handle refuses structured', () => {
	const clientBus = { on: () => revokedCallable() }
	const bridge = new ClientEventBridge(clientBus, { emit() {} })
	assert.throws(() => bridge.start(), (err) => {
		assertStructured(err, 'service/invalid-request', 'unsubscribe verdict')
		return true
	})
})

test('HB-1004 add. 269: privacy refuses revoked port/bus structured', () => {
	assert.throws(() => new PrivacyService(revokedValue()), (err) => {
		assertStructured(err, 'service/invalid-request', 'port probe')
		return true
	})
	const port = { query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }) }
	assert.throws(() => new PrivacyService(port, revokedValue()), (err) => {
		assertStructured(err, 'service/invalid-request', 'bus probe')
		return true
	})
	assert.throws(() => new PrivacyService({ query: revokedCallable() }), (err) => {
		assertStructured(err, 'service/invalid-request', 'query verdict')
		return true
	})
})

test('HB-1004 add. 269: a flipping connection payload forwards one consistent fact', () => {
	const handlers = new Map()
	const clientBus = {
		on(event, handler) {
			handlers.set(event, handler)
			return () => handlers.delete(event)
		}
	}
	const forwarded = []
	const serviceBus = {
		emit(event, payload) {
			forwarded.push({ event, payload })
		}
	}
	const bridge = new ClientEventBridge(clientBus, serviceBus)
	bridge.start()
	try {
		let stateReads = 0
		let reasonReads = 0
		const payload = {}
		Object.defineProperty(payload, 'state', {
			get() {
				stateReads += 1
				return stateReads === 1 ? 'open' : 'closed'
			}
		})
		Object.defineProperty(payload, 'reason', {
			get() {
				reasonReads += 1
				return reasonReads === 1 ? 'first' : 'second'
			}
		})
		handlers.get('connection')(payload)
		assert.equal(forwarded.length, 1)
		assert.deepEqual(forwarded[0].payload, { connection: 'open', isOnline: true, reason: 'first' })
		assert.equal(stateReads, 1, 'state read once')
		assert.equal(reasonReads, 1, 'reason read once')
	} finally {
		bridge.dispose()
	}
})
