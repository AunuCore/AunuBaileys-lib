// fix328-fix1206 — HB-1073 addendum 18: AMR frame types
// RFC 4867 reserves (NB 12-14, WB 10-13) have no defined
// size, but the walk invented 1 byte for them and minted
// 20 ms per byte; the header padding bits (bit 7 and
// bits 1-0, always zero) were never judged either. A
// reserved frame type or a set padding bit now leaves
// the duration unproven (undefined), like the addendum
// 12 landing discipline. FT15 no-data and the Q bit keep
// their recorded slot disposition.

import assert from 'node:assert/strict'
import test from 'node:test'

import { computeAudioDurationSeconds } from '../dist/esm/services/media-inspect.js'

const concat = (...parts) => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
	let at = 0
	for (const p of parts) {
		out.set(p, at)
		at += p.length
	}

	return out
}
const amrNb = (frames) => concat(new TextEncoder().encode('#!AMR\n'), ...frames)
const amrWb = (frames) => concat(new TextEncoder().encode('#!AMR-WB\n'), ...frames)
const frameOf = (header, size) => {
	const f = new Uint8Array(size)
	f[0] = header
	return f
}

test('HB-1073 add. 18: NB reserved frame types mint no duration', () => {
	for (const header of [0x60, 0x68, 0x70]) {
		const bytes = amrNb(Array.from({ length: 50 }, () => frameOf(header, 1)))
		assert.equal(computeAudioDurationSeconds(bytes), undefined, `header 0x${header.toString(16)}`)
	}
})

test('HB-1073 add. 18: WB reserved frame types mint no duration', () => {
	for (const header of [0x50, 0x58, 0x60, 0x68]) {
		const bytes = amrWb(Array.from({ length: 50 }, () => frameOf(header, 1)))
		assert.equal(computeAudioDurationSeconds(bytes), undefined, `header 0x${header.toString(16)}`)
	}
})

test('HB-1073 add. 18: a set header padding bit leaves the duration unproven', () => {
	const padded = amrNb([frameOf(0xbb, 32), frameOf(0xbb, 32), frameOf(0xbb, 32)])
	assert.equal(computeAudioDurationSeconds(padded), undefined)
})

test('HB-1073 add. 18: a reserved frame after valid frames voids the walk', () => {
	const mixed = amrNb([frameOf(0x38, 32), frameOf(0x38, 32), frameOf(0x60, 1)])
	assert.equal(computeAudioDurationSeconds(mixed), undefined)
})

test('HB-1073 add. 18 controls: clean frames, FT15 slots and truncated tails keep their verdicts', () => {
	const clean = amrNb([frameOf(0x38, 32), frameOf(0x38, 32), frameOf(0x38, 32)])
	assert.equal(computeAudioDurationSeconds(clean), 0.06)
	const noData = amrNb(Array.from({ length: 5 }, () => frameOf(0x7c, 1)))
	assert.equal(computeAudioDurationSeconds(noData), 0.1, 'FT15 no-data still occupies its 20 ms slot')
	const truncated = amrNb([frameOf(0x38, 32), frameOf(0x38, 10)])
	assert.equal(computeAudioDurationSeconds(truncated), undefined, 'addendum 12 landing discipline stands')
	const wbClean = amrWb([frameOf(0x20, 41), frameOf(0x20, 41)])
	assert.equal(computeAudioDurationSeconds(wbClean), 0.04)
})
