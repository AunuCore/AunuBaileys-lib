// fix1908 (HB-775 addendum 30): bindVoiceRecognition snapshotted
// onWake/onInvalidTranscript bare and called the port's
// unsubscribe bare, so method callbacks keeping state on `this`
// threw or wrote nowhere. All three now bind: callbacks to the
// options object, unsubscribe to the port. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { bindVoiceRecognition, VoiceWakePhraseStore } from '../dist/esm/services/voice-wake.js'

test('fix1908: method callbacks and unsubscribe run against their owners', () => {
	const store = new VoiceWakePhraseStore()
	store.setVoiceWakePhrase('chat-1', 'halo spark')
	let handler
	const port = {
		released: 0,
		subscribe(fn) {
			handler = fn
			const owner = this
			return function unsubscribe() {
				owner.released += 1
				this.releasedViaThis = (this.releasedViaThis ?? 0) + 1
			}
		}
	}
	const options = {
		scope: 'chat-1',
		store,
		wakes: 0,
		invalids: 0,
		onWake() {
			this.wakes += 1
		},
		onInvalidTranscript() {
			this.invalids += 1
		}
	}
	const binding = bindVoiceRecognition(port, options)
	handler('halo spark bangun')
	handler(42)
	assert.equal(options.wakes, 1, 'wake state lands on options')
	assert.equal(options.invalids, 1, 'invalid state lands on options')
	binding.dispose()
	assert.equal(port.released, 1)
	assert.equal(port.releasedViaThis, 1, 'unsubscribe this is the port')
	assert.equal(binding.active, false)
	store.dispose()
})
