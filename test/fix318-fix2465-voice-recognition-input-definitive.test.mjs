// fix2465 (HB-676 addendum 271): a lawful recognition
// input record or its audio bytes carrying a definitive
// failure field reached the engine and transcribed. Each
// now takes the voice-recognition/invalid-input verdict
// an error-only input takes, before the engine runs.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { VoiceRecognitionService } from '../dist/esm/services/voice-recognition.js'

const invalidInput = (err) => err && err.code === 'voice-recognition/invalid-input'
const definitive = [{ error: 'input failed' }, { acknowledged: false }, { errors: ['input failed'] }]

const makeService = () => {
	let calls = 0
	const service = new VoiceRecognitionService({
		recognize: async () => {
			calls += 1
			return { text: 'halo' }
		}
	})
	return { service, calls: () => calls }
}

test('fix2465 control: empty refusal spellings reach the engine', async () => {
	const { service, calls } = makeService()
	const audio = new Uint8Array([1, 2])
	audio.error = ''
	audio.errors = []
	const result = await service.recognize({ audio, sampleRate: 16000, error: 0, errors: [], acknowledged: true })
	assert.equal(result.text, 'halo')
	assert.equal(calls(), 1)
})

test('fix2465: a definitive input record refuses before the engine', async () => {
	for (const extra of definitive) {
		const { service, calls } = makeService()
		await assert.rejects(
			service.recognize(Object.assign({ audio: new Uint8Array([1, 2]), sampleRate: 16000 }, extra)),
			invalidInput,
			JSON.stringify(extra)
		)
		assert.equal(calls(), 0)
	}
})

test('fix2465: definitive audio bytes refuse before the engine', async () => {
	for (const extra of definitive) {
		const { service, calls } = makeService()
		const audio = new Uint8Array([1, 2])
		Object.assign(audio, extra)
		await assert.rejects(service.recognize({ audio, sampleRate: 16000 }), invalidInput, JSON.stringify(extra))
		assert.equal(calls(), 0)
	}
})

test('fix2465 contrast: an error-only input refuses the same way', async () => {
	const { service, calls } = makeService()
	await assert.rejects(service.recognize({ error: 'input failed' }), invalidInput)
	assert.equal(calls(), 0)
})
