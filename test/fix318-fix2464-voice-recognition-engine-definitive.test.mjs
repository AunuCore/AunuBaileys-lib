// fix2464 (HB-676 addendum 270): a lawful recognition
// engine record or recognize slot carrying a definitive
// failure field was accepted and used. Each now takes
// the voice-recognition/invalid-engine verdict an
// error-only engine takes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { VoiceRecognitionService } from '../dist/esm/services/voice-recognition.js'

const invalidEngine = (err) => err && err.code === 'voice-recognition/invalid-engine'
const lawfulEngine = () => ({ recognize: async () => ({ text: 'halo' }) })
const definitive = [{ error: 'engine failed' }, { acknowledged: false }, { errors: ['engine failed'] }]

test('fix2464 control: empty refusal spellings construct and recognize', async () => {
	const engine = lawfulEngine()
	engine.error = 0
	engine.errors = []
	engine.acknowledged = true
	engine.recognize.error = ''
	const service = new VoiceRecognitionService(engine)
	const result = await service.recognize({ audio: new Uint8Array([1, 2]), sampleRate: 16000 })
	assert.equal(result.text, 'halo')
})

test('fix2464: a definitive engine record refuses construction', () => {
	for (const extra of definitive) {
		assert.throws(() => new VoiceRecognitionService(Object.assign(lawfulEngine(), extra)), invalidEngine, JSON.stringify(extra))
	}
})

test('fix2464: a definitive recognize slot refuses construction', () => {
	for (const extra of definitive) {
		const engine = lawfulEngine()
		Object.assign(engine.recognize, extra)
		assert.throws(() => new VoiceRecognitionService(engine), invalidEngine, JSON.stringify(extra))
	}
})

test('fix2464 contrast: an error-only engine refuses the same way', () => {
	assert.throws(() => new VoiceRecognitionService({ error: 'engine failed' }), invalidEngine)
})
