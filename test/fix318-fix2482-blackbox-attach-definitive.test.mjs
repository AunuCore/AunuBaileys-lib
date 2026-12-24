// fix2482 (HB-975 addendum 124): lawful BlackBox
// material carrying a definitive field at every layer
// — the now clock, the bus record, the attach options
// record, the events array, and the unsubscribe
// handle the bus answered with — was accepted, the
// event recorded, and the definitive handle called at
// dispose. Each layer now refuses with its own
// verdict. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { BlackBoxRecorder } from '../dist/esm/diagnostics/index.js'

const definitiveFields = [
	['error', 'recorder unavailable'],
	['errors', [{ message: 'recorder unavailable' }]],
	['acknowledged', false]
]

const withDefinitive = (value, field, extra) => {
	value[field] = extra
	return value
}

const lawfulBus = () => {
	const handlers = new Map()
	return {
		handlers,
		on(event, handler) {
			handlers.set(event, handler)
			return () => handlers.delete(event)
		},
		emit(event, payload) {
			handlers.get(event)?.(payload)
		}
	}
}

for (const [field, value] of definitiveFields) {
	test(`fix2482: now clock with a definitive ${field} field refuses invalid-clock`, () => {
		const now = withDefinitive(() => 4242, field, value)
		assert.throws(() => new BlackBoxRecorder({ now }), (err) => err && err.code === 'config/invalid-clock')
	})

	test(`fix2482: bus record with a definitive ${field} field refuses invalid-bus`, () => {
		const recorder = new BlackBoxRecorder()
		const bus = withDefinitive(lawfulBus(), field, value)
		assert.throws(() => recorder.attach(bus, { events: ['tick'] }), (err) => err && err.code === 'config/invalid-bus')
		assert.equal(bus.handlers.size, 0)
		recorder.dispose()
	})

	test(`fix2482: bus on function with a definitive ${field} field refuses invalid-bus`, () => {
		const recorder = new BlackBoxRecorder()
		const bus = lawfulBus()
		bus.on = withDefinitive(bus.on, field, value)
		assert.throws(() => recorder.attach(bus, { events: ['tick'] }), (err) => err && err.code === 'config/invalid-bus')
		assert.equal(bus.handlers.size, 0)
		recorder.dispose()
	})

	test(`fix2482: attach options with a definitive ${field} field refuse invalid-events`, () => {
		const recorder = new BlackBoxRecorder()
		const bus = lawfulBus()
		const options = withDefinitive({ events: ['tick'] }, field, value)
		assert.throws(() => recorder.attach(bus, options), (err) => err && err.code === 'config/invalid-events')
		assert.equal(bus.handlers.size, 0)
		recorder.dispose()
	})

	test(`fix2482: events array with a definitive ${field} field refuses invalid-events`, () => {
		const recorder = new BlackBoxRecorder()
		const bus = lawfulBus()
		const events = withDefinitive(['tick'], field, value)
		assert.throws(() => recorder.attach(bus, { events }), (err) => err && err.code === 'config/invalid-events')
		assert.equal(bus.handlers.size, 0)
		recorder.dispose()
	})

	test(`fix2482: unsubscribe handle with a definitive ${field} field refuses invalid-bus and is never called`, () => {
		const recorder = new BlackBoxRecorder()
		let released = 0
		const bus = {
			on: () =>
				withDefinitive(() => {
					released += 1
				}, field, value)
		}
		assert.throws(() => recorder.attach(bus, { events: ['tick'] }), (err) => err && err.code === 'config/invalid-bus')
		recorder.dispose()
		assert.equal(released, 0)
	})
}

test('fix2482: constructor options with a definitive field refuse invalid-options', () => {
	for (const [field, value] of definitiveFields) {
		const options = withDefinitive({ now: () => 4242 }, field, value)
		assert.throws(() => new BlackBoxRecorder(options), (err) => err && err.code === 'config/invalid-options')
	}
})

test('fix2482 control: lawful clock, bus, options, events, and handle still record and detach', () => {
	const recorder = new BlackBoxRecorder({ now: () => 4242 })
	const bus = lawfulBus()
	const detach = recorder.attach(bus, { events: ['tick'] })
	bus.emit('tick', { index: 1 })
	assert.equal(recorder.size, 1)
	assert.equal(recorder.entries()[0].timestamp, 4242)
	detach()
	assert.equal(bus.handlers.size, 0)
	recorder.dispose()
})

test('fix2482 control: empty definitive spellings stay lawful at every layer', () => {
	const now = () => 4242
	now.error = ''
	const recorder = new BlackBoxRecorder({ now })
	const bus = lawfulBus()
	bus.errors = []
	const events = ['tick']
	events.acknowledged = true
	const options = { events }
	options.error = 0
	const detach = recorder.attach(bus, options)
	bus.emit('tick', { index: 1 })
	assert.equal(recorder.size, 1)
	detach()
	recorder.dispose()
})

test('fix2482 contrast: error-only clock, bus, and handle keep their verdicts', () => {
	assert.throws(
		() => new BlackBoxRecorder({ now: { error: 'recorder unavailable' } }),
		(err) => err && err.code === 'config/invalid-clock'
	)
	const recorder = new BlackBoxRecorder()
	assert.throws(
		() => recorder.attach({ error: 'recorder unavailable' }, { events: ['tick'] }),
		(err) => err && err.code === 'config/invalid-bus'
	)
	assert.throws(
		() => recorder.attach({ on: () => ({ error: 'recorder unavailable' }) }, { events: ['tick'] }),
		(err) => err && err.code === 'config/invalid-bus'
	)
	recorder.dispose()
})
