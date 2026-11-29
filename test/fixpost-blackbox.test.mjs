// Regression tests for HB-597 (+ KN-006 facet), HB-598, HB-600:
// BlackBox shape recording must never store data keys (identifiers or
// secrets used as map keys) verbatim, attach() must be atomic, and
// duplicate event names must not double-record.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { BLACKBOX_REDACTED, BlackBoxRecorder } from '../dist/esm/diagnostics/index.js'

const JID = '6285713921735@s.whatsapp.net'
const SECRET_TOKEN = 'sk-live-FAKE-TOKEN-1234567890abcdef'
const SECRET_VALUE = 'SECRET-VALUE-zz99'

test('HB-597: identifier used as a map key never reaches the snapshot', () => {
	const recorder = new BlackBoxRecorder()
	recorder.record('generic', 'presence.update', {
		id: 'chat-1',
		presences: { [JID]: { lastKnownPresence: 'available' } }
	})
	const serialized = JSON.stringify(recorder.snapshot())
	assert.ok(!serialized.includes(JID), 'snapshot leaked a JID used as a map key')
	assert.ok(!serialized.includes('6285713921735'), 'snapshot leaked the phone number inside a map key')
	// The map itself is still described, keylessly, and the inner schema
	// shape of a map entry stays informative.
	const entry = recorder.entries()[0]
	assert.equal(entry.shape['presences'], 'object(keys=1)')
	assert.equal(entry.shape['presences.$entry.lastKnownPresence'], 'string')
	assert.equal(entry.shape['id'], 'string')
	recorder.dispose()
})

test('HB-597: secret used as a map key under a neutral field never reaches the snapshot', () => {
	const recorder = new BlackBoxRecorder()
	recorder.record('generic', 'probe', {
		sessions: { [SECRET_TOKEN]: { state: 'open' } }
	})
	const serialized = JSON.stringify(recorder.snapshot())
	assert.ok(!serialized.includes(SECRET_TOKEN), 'snapshot leaked a secret used as a map key')
	const entry = recorder.entries()[0]
	assert.equal(entry.shape['sessions'], 'object(keys=1)')
	assert.equal(entry.shape['sessions.$entry.state'], 'string')
	recorder.dispose()
})

test('HB-597 control: secret as a VALUE under a sensitive field name stays redacted', () => {
	const recorder = new BlackBoxRecorder()
	recorder.record('generic', 'probe', { sessionToken: SECRET_VALUE })
	const serialized = JSON.stringify(recorder.snapshot())
	assert.ok(!serialized.includes(SECRET_VALUE))
	assert.equal(recorder.entries()[0].shape['sessionToken'], BLACKBOX_REDACTED)
	recorder.dispose()
})

test('HB-597 control: ordinary schema field shapes stay informative', () => {
	const recorder = new BlackBoxRecorder()
	recorder.record('generic', 'probe', { state: 'open', nested: { retries: 3, ok: true } })
	const shape = recorder.entries()[0].shape
	assert.equal(shape['state'], 'string')
	assert.equal(shape['nested'], 'object(keys=2)')
	assert.equal(shape['nested.retries'], 'number')
	assert.equal(shape['nested.ok'], 'boolean')
	recorder.dispose()
})

test('HB-597/KN-006: passphrase, mnemonic, bearer and cookie fields are redacted whole', () => {
	const recorder = new BlackBoxRecorder()
	recorder.record('generic', 'probe', {
		passphrase: { innerFieldName: 'v' },
		mnemonic: { words: 'x' },
		bearer: { scheme: 'y' },
		cookie: { session: 'z' }
	})
	const entry = recorder.entries()[0]
	for (const field of ['passphrase', 'mnemonic', 'bearer', 'cookie']) {
		assert.equal(entry.shape[field], BLACKBOX_REDACTED, `${field} was not redacted`)
		assert.ok(entry.redactedFields.includes(field))
	}
	const serialized = JSON.stringify(recorder.snapshot())
	for (const inner of ['innerFieldName', 'words', 'scheme', 'session']) {
		assert.ok(!serialized.includes(inner), `inner field of a sensitive container leaked: ${inner}`)
	}
	recorder.dispose()
})

test('HB-597/KN-006: redaction matching is case-insensitive, including per-event extras', () => {
	const recorder = new BlackBoxRecorder()
	recorder.record('generic', 'probe', { PassPhrase: { inner: 1 }, API_TOKEN: 'x' })
	const probe = recorder.entries()[0]
	assert.equal(probe.shape['PassPhrase'], BLACKBOX_REDACTED)
	assert.equal(probe.shape['API_TOKEN'], BLACKBOX_REDACTED)

	recorder.record('pairing', 'qr', { Value: 'RAW-QR-VALUE' })
	const qr = recorder.entries()[1]
	assert.equal(qr.shape['Value'], BLACKBOX_REDACTED)

	recorder.record('pairing', 'pairingCode', { CODE: '12345678' })
	const pairing = recorder.entries()[2]
	assert.equal(pairing.shape['CODE'], BLACKBOX_REDACTED)
	recorder.dispose()
})

test('HB-598: attach with an invalid event mid-list rolls back every subscription', () => {
	const recorder = new BlackBoxRecorder()
	const bus = new TypedBus()
	assert.throws(
		() => recorder.attach(bus, { events: ['good', ''] }),
		(err) => err.code === 'config/invalid-events'
	)
	assert.equal(bus.listenerCount('good'), 0)
	assert.equal(recorder.stats().attachments, 0)
	bus.emit('good', { n: 1 })
	assert.equal(recorder.size, 0)
	recorder.dispose()
	assert.equal(bus.listenerCount(), 0)
	bus.dispose()
})

test('HB-598: attach rolls back when the bus itself throws mid-attach', () => {
	const recorder = new BlackBoxRecorder()
	let live = 0
	const flakyBus = {
		on(event) {
			if (event === 'boom') {
				throw new Error('bus exploded')
			}

			live += 1
			return () => {
				live -= 1
			}
		}
	}
	assert.throws(() => recorder.attach(flakyBus, { events: ['good', 'boom'] }), /bus exploded/)
	assert.equal(live, 0)
	assert.equal(recorder.stats().attachments, 0)
	recorder.dispose()
	assert.equal(live, 0)
})

test('HB-600: duplicate event names in attach subscribe and record only once', () => {
	const recorder = new BlackBoxRecorder()
	const bus = new TypedBus()
	recorder.attach(bus, { events: ['tick', 'tick'] })
	assert.equal(bus.listenerCount('tick'), 1)
	bus.emit('tick', { n: 1 })
	assert.equal(recorder.size, 1)
	assert.equal(recorder.stats().recorded, 1)
	recorder.dispose()
	assert.equal(bus.listenerCount(), 0)
	bus.dispose()
})
