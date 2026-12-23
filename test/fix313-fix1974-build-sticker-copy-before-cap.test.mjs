// fix1974 (HB-982 addendum 220): buildSticker copied the
// source whole before the size cap was judged over the
// copy. The cap is judged from the intrinsic length
// before any copy now. The trial measures the arrayBuffers
// delta the verdict costs. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildSticker } from '../dist/esm/services/sticker.js'

const MIB = 1024 * 1024
const arrayBuffers = () => process.memoryUsage().arrayBuffers
const settleGc = () => {
	if (typeof globalThis.gc === 'function') {
		globalThis.gc()
	}
}

test('fix1974: an over-cap sticker is refused without copying it', async () => {
	const oversize = new Uint8Array(64 * MIB).fill(7)
	settleGc()
	const before = arrayBuffers()
	await assert.rejects(
		buildSticker(async () => {
			throw new Error('upload must not run')
		}, oversize),
		(err) => err.code === 'service/invalid-request'
	)
	const delta = arrayBuffers() - before
	assert.ok(delta < 16 * MIB, `arrayBuffers delta ${delta} suggests the oversize sticker was copied`)
})

test('fix1974 control: a small non-WebP sticker still refuses invalid-request', async () => {
	await assert.rejects(
		buildSticker(async () => {
			throw new Error('upload must not run')
		}, new Uint8Array([1, 2, 3])),
		(err) => err.code === 'service/invalid-request'
	)
})
