// fix2544 (HB-676 addendum 283): the recognition engine
// answered a lawful transcript inside a Promise carrying
// a definitive failure field, and the transcript was
// returned as success. The answer carrier now takes the
// voice-recognition/invalid-engine-result verdict an
// error-only result takes; empty refusal spellings stay
// lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { VoiceRecognitionService } from '../dist/esm/services/voice-recognition.js'

const invalidResult = (err) => err && err.code === 'voice-recognition/invalid-engine-result'
const input = () => ({ audio: new Uint8Array([1, 2]), sampleRate: 16000 })
const serviceAnswering = (answer) => new VoiceRecognitionService({ recognize: () => answer })
const definitivePromise = (value, extra) => Object.assign(Promise.resolve(value), extra)
const definitiveThenable = (value) => ({
	error: 'port failed',
	then: (onFulfilled) => onFulfilled(value)
})
const SPELLINGS = [
	['error', { error: 'port failed' }],
	['acknowledged-false', { acknowledged: false }],
	['errors-envelope', { errors: ['port failed'] }]
]
const EMPTY_SPELLINGS = [
	{ error: 0, errors: [], acknowledged: true },
	{ error: '', errors: [], acknowledged: true }
]

for (const [label, extra] of SPELLINGS) {
	test(`fix2544: a lawful transcript in a definitive ${label} engine Promise refuses invalid-engine-result`, async () => {
		await assert.rejects(
			serviceAnswering(definitivePromise({ text: 'halo', confidence: 0.9 }, extra)).recognize(input()),
			invalidResult
		)
	})
}

test('fix2544: a lawful transcript in a definitive thenable refuses invalid-engine-result', async () => {
	await assert.rejects(serviceAnswering(definitiveThenable({ text: 'halo', confidence: 0.9 })).recognize(input()), invalidResult)
})

test('fix2544: a definitive engine Promise that later rejects still refuses invalid-engine-result, unorphaned', async () => {
	await assert.rejects(
		serviceAnswering(Object.assign(Promise.reject(new Error('late failure')), { error: 'recognition failed' })).recognize(input()),
		invalidResult
	)
})

test('fix2544 contrast: an error-only result keeps the invalid-engine-result verdict', async () => {
	await assert.rejects(serviceAnswering(Promise.resolve({ error: 'recognition failed' })).recognize(input()), invalidResult)
})

test('fix2544 control: empty refusal spellings on the engine Promise stay lawful', async () => {
	for (const extra of EMPTY_SPELLINGS) {
		const result = await serviceAnswering(definitivePromise({ text: 'halo', confidence: 0.9 }, extra)).recognize(input())
		assert.equal(result.text, 'halo')
		assert.equal(result.confidence, 0.9)
	}
})
