// fix2099 (HB-982 addendum 247): audio normalisation
// copied caller bytes to the processor and processor
// bytes back with no byte cap in either direction. Both
// arms now take the written 16 MiB cap before the copy.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { AudioNormalizer } from '../dist/esm/services/relay-extras.js'

const CAP = 16 * 1024 * 1024

test('fix2099 control: small audio normalises through the processor', async () => {
	let processorSaw = 0
	const normalizer = new AudioNormalizer(async ({ audio }) => {
		processorSaw = audio.length
		return new Uint8Array(1024)
	})
	const result = await normalizer.normalizeAudio(new Uint8Array(1024))
	assert.equal(processorSaw, 1024)
	assert.equal(result.audio.length, 1024)
})

test('fix2099: oversized input refuses invalid-audio before the processor runs', async () => {
	let processorRan = false
	const normalizer = new AudioNormalizer(async ({ audio }) => {
		processorRan = true
		return audio
	})
	await assert.rejects(
		normalizer.normalizeAudio(new Uint8Array(CAP + 1)),
		(err) => err.code === 'service/audio-normalize-invalid-audio'
	)
	assert.equal(processorRan, false)
})

test('fix2099: oversized processor output refuses invalid-response', async () => {
	const normalizer = new AudioNormalizer(async () => new Uint8Array(CAP + 1))
	await assert.rejects(
		normalizer.normalizeAudio(new Uint8Array(1024)),
		(err) => err.code === 'service/audio-normalize-invalid-response'
	)
})
