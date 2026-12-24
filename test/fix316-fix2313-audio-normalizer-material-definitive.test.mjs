// fix2313 (HB-676 addendum 265): a lawful AudioNormalizer
// processor function or audio bytes carrying definitive
// failure fields was accepted and used. They now take the
// same-path verdict before any processing. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { AudioNormalizer } from '../dist/esm/services/relay-extras.js'

const withFields = (value, fields) => Object.assign(value, fields)

test('fix2313 control: a lawful processor normalises lawful bytes', async () => {
	const result = await new AudioNormalizer(async ({ audio }) => new Uint8Array(audio)).normalizeAudio(new Uint8Array([1, 2, 3, 4]))
	assert.equal(result.audio.length, 4)
})

test('fix2313: a processor function with an error field refuses audio-normalize-processor-failed', async () => {
	let calls = 0
	const processor = withFields(async ({ audio }) => { calls += 1; return new Uint8Array(audio) }, { error: 'processor read failed' })
	await assert.rejects(
		new AudioNormalizer(processor).normalizeAudio(new Uint8Array([1, 2, 3, 4])),
		(err) => err.code === 'service/audio-normalize-processor-failed'
	)
	assert.equal(calls, 0)
})

test('fix2313: audio bytes with acknowledged false refuse audio-normalize-invalid-audio', async () => {
	let calls = 0
	const audio = withFields(new Uint8Array([1, 2, 3, 4]), { acknowledged: false })
	await assert.rejects(
		new AudioNormalizer(async ({ audio: input }) => { calls += 1; return new Uint8Array(input) }).normalizeAudio(audio),
		(err) => err.code === 'service/audio-normalize-invalid-audio'
	)
	assert.equal(calls, 0)
})
