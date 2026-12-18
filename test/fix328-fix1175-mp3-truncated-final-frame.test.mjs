// fix328-fix1175 — batch 3.0.28 item 9 (HB-1073 addendum 15):
// an MP3 whose final frame is truncated at the frame
// boundary (a judged header, a body EOF cuts short) was
// resynced over as junk, and the walk stamped the prefix
// duration as the file's. A truncated final frame now
// answers undefined, like the truncated second frame and
// the truncated AMR tail. Trials fail without the fix;
// controls pin healthy streams and the lawful ID3v1 tail.

import assert from 'node:assert/strict'
import test from 'node:test'

import { computeAudioDurationSeconds } from '../dist/esm/services/media-inspect.js'

const mp3Frame = () => {
	const frame = new Uint8Array(417)
	frame[0] = 0xff
	frame[1] = 0xfb
	frame[2] = 0x90
	frame[3] = 0x00
	return frame
}

const cat = (...parts) => {
	const total = parts.reduce((sum, part) => sum + part.length, 0)
	const out = new Uint8Array(total)
	let offset = 0
	for (const part of parts) {
		out.set(part, offset)
		offset += part.length
	}

	return out
}

const twoFrames = (2 * 1152) / 44100
const threeFrames = (3 * 1152) / 44100

test('fix1175: a truncated third frame answers undefined, not the prefix', () => {
	assert.equal(computeAudioDurationSeconds(cat(mp3Frame(), mp3Frame(), mp3Frame().subarray(0, 10))), undefined)
})

test('fix1175 controls: healthy streams and a junk tail keep their durations', () => {
	assert.equal(computeAudioDurationSeconds(cat(mp3Frame(), mp3Frame(), mp3Frame())), threeFrames)
	assert.equal(computeAudioDurationSeconds(cat(mp3Frame(), mp3Frame())), twoFrames)
	const id3v1 = new Uint8Array(128)
	id3v1[0] = 0x54
	id3v1[1] = 0x41
	id3v1[2] = 0x47
	assert.equal(computeAudioDurationSeconds(cat(mp3Frame(), mp3Frame(), id3v1)), twoFrames)
	assert.equal(computeAudioDurationSeconds(cat(mp3Frame(), mp3Frame().subarray(0, 10))), undefined)
})
