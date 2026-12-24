// fix2467 (HB-676 addendum 273): lawful bind material
// carrying a definitive failure field — port, subscribe,
// options, onWake, onInvalidTranscript, store, or the
// unsubscribe handle — bound and fired wakes, and the
// definitive handle was called on dispose. Each layer
// now takes its invalid-port / invalid-input verdict,
// and a definitive dispose ack takes dispose-failed.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { VoiceWakePhraseStore, bindVoiceRecognition } from '../dist/esm/services/voice-wake.js'

const hasCode = (code) => (err) => err && err.code === code
const definitive = [{ error: 'bind failed' }, { acknowledged: false }, { errors: ['bind failed'] }]

const makeWorld = () => {
	const store = new VoiceWakePhraseStore()
	store.setVoiceWakePhrase('scope-1', 'halo')
	const wakes = []
	let handler
	let subscribes = 0
	let unsubscribes = 0
	const unsubscribe = () => {
		unsubscribes += 1
	}
	const port = {
		subscribe: (fn) => {
			subscribes += 1
			handler = fn
			return unsubscribe
		}
	}
	const options = { scope: 'scope-1', store, onWake: (match) => wakes.push(match) }
	return {
		store,
		wakes,
		port,
		options,
		unsubscribe,
		push: (text) => handler?.(text),
		subscribes: () => subscribes,
		unsubscribes: () => unsubscribes
	}
}

test('fix2467 control: empty refusal spellings bind, wake, and dispose', () => {
	const world = makeWorld()
	world.port.error = 0
	world.port.errors = []
	world.port.subscribe.error = ''
	world.options.error = ''
	world.options.onWake.errors = []
	world.store.acknowledged = true
	world.unsubscribe.error = ''
	const binding = bindVoiceRecognition(world.port, world.options)
	world.push('halo dunia')
	assert.equal(world.wakes.length, 1)
	binding.dispose()
	assert.equal(binding.active, false)
	assert.equal(world.unsubscribes(), 1)
})

test('fix2467: a definitive port or subscribe slot refuses invalid-port, unsubscribed', () => {
	for (const extra of definitive) {
		const byPort = makeWorld()
		Object.assign(byPort.port, extra)
		assert.throws(() => bindVoiceRecognition(byPort.port, byPort.options), hasCode('voice/invalid-port'), JSON.stringify(extra))
		assert.equal(byPort.subscribes(), 0)

		const bySlot = makeWorld()
		Object.assign(bySlot.port.subscribe, extra)
		assert.throws(() => bindVoiceRecognition(bySlot.port, bySlot.options), hasCode('voice/invalid-port'), JSON.stringify(extra))
		assert.equal(bySlot.subscribes(), 0)
	}
})

test('fix2467: definitive options, callbacks, or store refuse invalid-input, unsubscribed', () => {
	for (const extra of definitive) {
		const byOptions = makeWorld()
		Object.assign(byOptions.options, extra)
		assert.throws(() => bindVoiceRecognition(byOptions.port, byOptions.options), hasCode('voice/invalid-input'), JSON.stringify(extra))
		assert.equal(byOptions.subscribes(), 0)

		const byWake = makeWorld()
		Object.assign(byWake.options.onWake, extra)
		assert.throws(() => bindVoiceRecognition(byWake.port, byWake.options), hasCode('voice/invalid-input'), JSON.stringify(extra))
		assert.equal(byWake.subscribes(), 0)

		const byStore = makeWorld()
		Object.assign(byStore.store, extra)
		assert.throws(() => bindVoiceRecognition(byStore.port, byStore.options), hasCode('voice/invalid-input'), JSON.stringify(extra))
		assert.equal(byStore.subscribes(), 0)

		const byInvalid = makeWorld()
		byInvalid.options.onInvalidTranscript = Object.assign(() => {}, extra)
		assert.throws(() => bindVoiceRecognition(byInvalid.port, byInvalid.options), hasCode('voice/invalid-input'), JSON.stringify(extra))
		assert.equal(byInvalid.subscribes(), 0)
	}
})

test('fix2467: a definitive unsubscribe handle refuses invalid-port and never fires', () => {
	for (const extra of definitive) {
		const world = makeWorld()
		Object.assign(world.unsubscribe, extra)
		assert.throws(() => bindVoiceRecognition(world.port, world.options), hasCode('voice/invalid-port'), JSON.stringify(extra))
		world.push('halo dunia')
		assert.equal(world.wakes.length, 0)
		assert.equal(world.unsubscribes(), 0)
	}
})

test('fix2467: a definitive dispose ack takes dispose-failed and dispose retries', () => {
	const world = makeWorld()
	let ack = { error: 'not released' }
	world.port.subscribe = (fn) => () => ack
	const binding = bindVoiceRecognition(world.port, world.options)
	assert.throws(() => binding.dispose(), hasCode('voice/dispose-failed'))
	assert.equal(binding.active, true)
	ack = undefined
	binding.dispose()
	assert.equal(binding.active, false)
})

test('fix2467 contrast: an error-only port refuses the same way', () => {
	const world = makeWorld()
	assert.throws(() => bindVoiceRecognition({ error: 'bind failed' }, world.options), hasCode('voice/invalid-port'))
})
