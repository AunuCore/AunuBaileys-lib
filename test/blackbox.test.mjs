// BlackBox recorder tests: bounded ring, proven redaction, clean
// dispose (Bagian A invariant), correct shape recording for client and
// service events, and silence when never attached.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { BLACKBOX_REDACTED, BlackBoxRecorder } from '../dist/esm/diagnostics/index.js'

const PRIV_MATERIAL = 'PRIVKEY-MATERIAL-9f8e7d6c5b'
const ADV_VALUE = 'ADVSECRET-VALUE-1a2b3c4d5e'
const MSG_TEXT = 'isi pesan sangat rahasia 4451'
const PAIR_CODE = 'PAIRCODE-99887766'
const QR_VALUE = 'QRCHALLENGE-VALUE-555444'

test('entry limit is enforced: ring stays at the cap and evictions are counted', () => {
	let tick = 1000
	const recorder = new BlackBoxRecorder({ maxEntries: 5, now: () => tick++ })
	for (let i = 0; i < 12; i++) {
		recorder.record('generic', 'tick', { index: i })
	}

	const stats = recorder.stats()
	assert.equal(recorder.size, 5)
	assert.equal(stats.entries, 5)
	assert.equal(stats.recorded, 12)
	assert.equal(stats.evicted, 7)
	// The survivors are the newest five, in order.
	assert.deepEqual(
		recorder.entries().map((entry) => entry.seq),
		[8, 9, 10, 11, 12]
	)
	// The injected clock drives the timestamps deterministically.
	assert.equal(recorder.entries()[0].timestamp, 1007)
	recorder.dispose()
})

test('byte budget is enforced and an oversized single entry is dropped observably', () => {
	const recorder = new BlackBoxRecorder({ maxBytes: 300 })
	for (let i = 0; i < 30; i++) {
		recorder.record('generic', 'tick', { index: i })
	}

	const stats = recorder.stats()
	assert.ok(stats.estimatedBytes <= 300, `estimatedBytes ${stats.estimatedBytes} exceeds the 300 budget`)
	assert.ok(stats.evicted > 0)
	assert.equal(stats.entries, recorder.size)
	recorder.dispose()

	const tiny = new BlackBoxRecorder({ maxBytes: 64 })
	const stored = tiny.record('generic', 'e'.repeat(200), { a: 1 })
	assert.equal(stored, undefined)
	assert.equal(tiny.size, 0)
	assert.equal(tiny.stats().dropped, 1)
	tiny.dispose()
})

test('redaction is proven: key material, ADV secret, pairing values and message text never reach a snapshot', () => {
	const recorder = new BlackBoxRecorder()
	const bus = new TypedBus()
	recorder.attachClientEvents(bus)
	recorder.attachServiceEvents(bus)

	recorder.record('generic', 'probe', {
		identityKey: { private: PRIV_MATERIAL, public: 'public-part' },
		advSecretKey: ADV_VALUE,
		nested: { sessionToken: 'TOKEN-VALUE-zz99', note: 'plain' },
		conversation: MSG_TEXT
	})
	bus.emit('pairingCode', { code: PAIR_CODE })
	bus.emit('qr', { value: QR_VALUE })
	bus.emit('messages.upsert', {
		messages: [{ key: { id: 'm1' }, message: { conversation: MSG_TEXT } }],
		type: 'notify'
	})

	const snapshot = recorder.snapshot()
	const serialized = JSON.stringify(snapshot)
	for (const secret of [PRIV_MATERIAL, ADV_VALUE, MSG_TEXT, PAIR_CODE, QR_VALUE, 'TOKEN-VALUE-zz99']) {
		assert.ok(!serialized.includes(secret), `snapshot leaked a sensitive value: ${secret}`)
	}

	// The redaction marker and the redacted paths are recorded instead.
	assert.ok(serialized.includes(BLACKBOX_REDACTED))
	const probe = snapshot.entries.find((entry) => entry.event === 'probe')
	assert.ok(probe)
	assert.equal(probe.shape['identityKey'], BLACKBOX_REDACTED)
	assert.equal(probe.shape['advSecretKey'], BLACKBOX_REDACTED)
	assert.equal(probe.shape['nested.sessionToken'], BLACKBOX_REDACTED)
	assert.ok(probe.redactedFields.includes('identityKey'))
	assert.ok(probe.redactedFields.includes('advSecretKey'))
	assert.ok(snapshot.stats.redactedFieldCount >= 5)

	const pairing = snapshot.entries.find((entry) => entry.event === 'pairingCode')
	assert.ok(pairing)
	assert.equal(pairing.shape['code'], BLACKBOX_REDACTED)

	const qr = snapshot.entries.find((entry) => entry.event === 'qr')
	assert.ok(qr)
	assert.equal(qr.shape['value'], BLACKBOX_REDACTED)

	// Message payloads contribute shape only: no inner message field is walked.
	const upsert = snapshot.entries.find((entry) => entry.event === 'messages.upsert')
	assert.ok(upsert)
	assert.deepEqual(Object.keys(upsert.shape).sort(), ['messages', 'type'])
	recorder.dispose()
	bus.dispose()
})

test('client and service events record category, name and shape correctly', () => {
	const recorder = new BlackBoxRecorder({ now: () => 4242 })
	const clientBus = new TypedBus()
	const serviceBus = new TypedBus()
	recorder.attachClientEvents(clientBus)
	recorder.attachServiceEvents(serviceBus)

	clientBus.emit('connection', { state: 'open' })
	clientBus.emit('pairingState', { from: 'idle', to: 'connecting', event: 'begin' })
	clientBus.emit('close', { unexpected: true, code: 1006 })
	serviceBus.emit('messages.upsert', { messages: [{ stub: true }, { stub: true }], type: 'notify' })

	const entries = recorder.entries()
	assert.equal(entries.length, 4)

	const connection = entries[0]
	assert.equal(connection.category, 'client')
	assert.equal(connection.event, 'connection')
	assert.equal(connection.timestamp, 4242)
	assert.deepEqual(connection.shape, { state: 'string' })

	const pairingState = entries[1]
	assert.equal(pairingState.category, 'pairing')
	assert.equal(pairingState.event, 'pairingState')
	assert.deepEqual(pairingState.shape, { from: 'string', to: 'string', event: 'string' })

	const close = entries[2]
	assert.equal(close.category, 'client')
	assert.equal(close.event, 'close')
	assert.deepEqual(close.shape, { unexpected: 'boolean', code: 'number' })

	const upsert = entries[3]
	assert.equal(upsert.category, 'service')
	assert.equal(upsert.event, 'messages.upsert')
	assert.equal(upsert.shape['messages'], 'array(len=2)')
	assert.equal(upsert.shape['type'], 'string')

	recorder.dispose()
	clientBus.dispose()
	serviceBus.dispose()
})

test('recordStanza stores only the stanza summary: tag, child count, byte length', () => {
	const recorder = new BlackBoxRecorder()
	const entry = recorder.recordStanza({
		tag: 'message',
		attrs: { id: 'abc' },
		content: [{ tag: 'body', attrs: {}, content: MSG_TEXT }, 'tail']
	})
	assert.ok(entry)
	assert.equal(entry.category, 'stanza')
	assert.equal(entry.event, 'message')
	assert.deepEqual(entry.stanza, {
		tag: 'message',
		childCount: 2,
		byteLength: entry.stanza.byteLength
	})
	assert.ok(entry.stanza.byteLength > MSG_TEXT.length)
	assert.ok(!JSON.stringify(recorder.snapshot()).includes(MSG_TEXT))
	assert.throws(
		() => recorder.recordStanza({ content: [] }),
		(err) => err.code === 'diagnostics/bad-stanza'
	)
	recorder.dispose()
})

test('dispose removes every subscription from every bus and is idempotent', () => {
	const recorder = new BlackBoxRecorder()
	const clientBus = new TypedBus()
	const serviceBus = new TypedBus()
	recorder.attachClientEvents(clientBus)
	recorder.attachServiceEvents(serviceBus)
	assert.ok(clientBus.listenerCount() > 0)
	assert.ok(serviceBus.listenerCount() > 0)
	assert.equal(recorder.stats().attachments, 4)

	clientBus.emit('connection', { state: 'open' })
	assert.equal(recorder.size, 1)

	recorder.dispose()
	assert.equal(clientBus.listenerCount(), 0)
	assert.equal(serviceBus.listenerCount(), 0)
	assert.equal(recorder.stats().attachments, 0)
	assert.equal(recorder.size, 0)
	assert.equal(recorder.isDisposed, true)

	recorder.dispose() // idempotent: no throw, no change
	assert.equal(clientBus.listenerCount(), 0)

	// Recording after dispose is a counted drop, never a silent store.
	const droppedBefore = recorder.stats().dropped
	assert.equal(recorder.record('generic', 'late', { a: 1 }), undefined)
	assert.equal(recorder.stats().dropped, droppedBefore + 1)
	assert.equal(recorder.size, 0)

	// Attaching after dispose is a structured error.
	assert.throws(
		() => recorder.attach(clientBus, { events: ['connection'] }),
		(err) => err.code === 'diagnostics/disposed'
	)
	clientBus.dispose()
	serviceBus.dispose()
})

test('the detach function returned by attach unsubscribes only its own attachment', () => {
	const recorder = new BlackBoxRecorder()
	const bus = new TypedBus()
	const detach = recorder.attach(bus, { events: ['tick'], category: 'generic' })
	assert.equal(bus.listenerCount(), 1)
	bus.emit('tick', { n: 1 })
	assert.equal(recorder.size, 1)
	detach()
	detach() // idempotent
	assert.equal(bus.listenerCount(), 0)
	bus.emit('tick', { n: 2 })
	assert.equal(recorder.size, 1)
	recorder.dispose()
	bus.dispose()
})

test('a recorder that was never attached records nothing', () => {
	const recorder = new BlackBoxRecorder()
	const bus = new TypedBus()
	bus.on('connection', () => {})
	bus.emit('connection', { state: 'open' })
	bus.emit('messages.upsert', { messages: [], type: 'notify' })
	assert.equal(recorder.size, 0)
	assert.deepEqual(recorder.entries(), [])
	assert.equal(recorder.stats().recorded, 0)
	recorder.dispose()
	bus.dispose()
})

test('options are sanitized at the boundary and clamped to the budget caps', () => {
	assert.throws(
		() => new BlackBoxRecorder({ maxEntries: Number.NaN }),
		(err) => err.code === 'config/invalid-max-entries'
	)
	assert.throws(
		() => new BlackBoxRecorder({ maxEntries: 0 }),
		(err) => err.code === 'config/invalid-max-entries'
	)
	assert.throws(
		() => new BlackBoxRecorder({ maxBytes: Number.POSITIVE_INFINITY }),
		(err) => err.code === 'config/invalid-max-bytes'
	)
	const clamped = new BlackBoxRecorder({ maxEntries: 999_999, maxBytes: 999_999_999 })
	assert.equal(clamped.stats().maxEntries, 2000)
	assert.equal(clamped.stats().maxBytes, 32 * 1024 * 1024)
	clamped.dispose()

	const defaults = new BlackBoxRecorder()
	assert.equal(defaults.stats().maxEntries, 2000)
	assert.equal(defaults.stats().maxBytes, 32 * 1024 * 1024)
	defaults.dispose()
})
