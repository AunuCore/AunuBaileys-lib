// fix1911 (HB-676 addendum 188): voice-wake dispose discarded the
// unsubscribe ack, so a port answering false/null marked the
// binding inactive over a handler still registered, and a retry
// dispose no-oped. A false/null ack now refuses dispose-failed
// and stays retryable; a void ack stays lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { bindVoiceRecognition, VoiceWakePhraseStore } from '../dist/esm/services/voice-wake.js'

const makeBinding = (ackImpl) => {
	const store = new VoiceWakePhraseStore()
	store.setVoiceWakePhrase('chat-1', 'halo spark')
	let releases = 0
	const port = {
		subscribe() {
			return () => {
				releases += 1
				return ackImpl(releases)
			}
		}
	}
	const binding = bindVoiceRecognition(port, { scope: 'chat-1', store, onWake: () => {} })
	return { binding, store, releases: () => releases }
}

for (const ack of [false, null]) {
	test(`fix1911: an unsubscribe ack of ${String(ack)} refuses dispose-failed and stays active`, () => {
		const { binding, store, releases } = makeBinding(() => ack)
		assert.throws(() => binding.dispose(), (err) => err.code === 'voice/dispose-failed')
		assert.equal(binding.active, true, 'the binding stays active for a retry')
		assert.throws(() => binding.dispose(), (err) => err.code === 'voice/dispose-failed')
		assert.equal(releases(), 2, 'the retry reaches the port again')
		store.dispose()
	})
}

test('fix1911 control: a void unsubscribe ack disposes, retry is a no-op', () => {
	const { binding, store, releases } = makeBinding(() => undefined)
	binding.dispose()
	assert.equal(binding.active, false)
	binding.dispose()
	assert.equal(releases(), 1)
	store.dispose()
})
