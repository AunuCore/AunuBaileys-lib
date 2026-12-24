// fix2466 (HB-676 addendum 272): a lawful engine
// transcript carrying a definitive failure field was
// returned to the host as success. It now takes the
// voice-recognition/invalid-engine-result verdict an
// error-only result takes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { VoiceRecognitionService } from '../dist/esm/services/voice-recognition.js'

const invalidResult = (err) => err && err.code === 'voice-recognition/invalid-engine-result'
const input = () => ({ audio: new Uint8Array([1, 2]), sampleRate: 16000 })
const serviceReturning = (result) => new VoiceRecognitionService({ recognize: async () => result })

test('fix2466 control: empty refusal spellings return the transcript', async () => {
	const result = await serviceReturning({ text: 'halo', confidence: 0.9, error: 0, errors: [], acknowledged: true }).recognize(input())
	assert.equal(result.text, 'halo')
	assert.equal(result.confidence, 0.9)
})

test('fix2466: a definitive transcript refuses as an invalid engine result', async () => {
	for (const extra of [{ error: 'recognition failed' }, { acknowledged: false }, { errors: ['recognition failed'] }]) {
		await assert.rejects(
			serviceReturning(Object.assign({ text: 'halo' }, extra)).recognize(input()),
			invalidResult,
			JSON.stringify(extra)
		)
	}
})

test('fix2466 contrast: an error-only result refuses the same way', async () => {
	await assert.rejects(serviceReturning({ error: 'recognition failed' }).recognize(input()), invalidResult)
})
