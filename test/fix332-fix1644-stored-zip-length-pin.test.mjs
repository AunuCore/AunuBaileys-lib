// fix332-fix1644-stored-zip-length-pin — HB-982
// addendum 197 (batch 3.0.32 item 76): buildStoredZip
// gated on a live entries.length the walk's own entry
// getters could grow past 65535, then re-read that
// length into the end record's uint16 count — 65537
// truncated to 1 beside 65537 central headers, a
// corrupt ZIP returned as success. The count is now
// pinned and judged once, the walk runs by index
// under the pin, and the end record carries the
// walked count.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildStoredZip } from '../dist/esm/services/sticker-pack.js'

const parseZip = (zip) => {
	const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
	const eocd = zip.length - 22
	const sig = dv.getUint32(eocd, true)
	const totalEntries = dv.getUint16(eocd + 10, true)
	const centralOffset = dv.getUint32(eocd + 16, true)
	let centralHeaders = 0
	let at = centralOffset
	while (at + 4 <= eocd && dv.getUint32(at, true) === 0x02014b50) {
		centralHeaders += 1
		const nameLen = dv.getUint16(at + 28, true)
		const extraLen = dv.getUint16(at + 30, true)
		const commentLen = dv.getUint16(at + 32, true)
		at += 46 + nameLen + extraLen + commentLen
	}
	return { sigOk: sig === 0x06054b50, totalEntries, centralHeaders, centralEndMatches: at === eocd }
}

test('control: two entries produce a coherent ZIP', () => {
	const zip = buildStoredZip([
		{ name: 'a.webp', bytes: new Uint8Array([1, 2, 3]) },
		{ name: 'b.webp', bytes: new Uint8Array([4, 5]) }
	])
	const parsed = parseZip(zip)
	assert.equal(parsed.sigOk, true)
	assert.equal(parsed.totalEntries, 2)
	assert.equal(parsed.centralHeaders, 2)
	assert.equal(parsed.centralEndMatches, true)
})

test('an entry list grown past the cap by a name getter cannot corrupt the end record', () => {
	const entries = []
	const first = {
		get name() {
			if (entries.length === 1) {
				for (let i = 1; i <= 65536; i++) entries.push({ name: `n${i}.webp`, bytes: new Uint8Array(0) })
			}
			return 'n0.webp'
		},
		bytes: new Uint8Array(0)
	}
	entries.push(first)
	const zip = buildStoredZip(entries)
	const parsed = parseZip(zip)
	assert.equal(parsed.sigOk, true)
	assert.equal(parsed.totalEntries, 1)
	assert.equal(parsed.centralHeaders, 1)
	assert.equal(parsed.centralEndMatches, true)
})

test('control: an over-cap list is refused before the walk', () => {
	const entries = Array.from({ length: 65536 }, (_, i) => ({ name: `n${i}.webp`, bytes: new Uint8Array(0) }))
	assert.throws(() => buildStoredZip(entries), (err) => err?.code === 'sticker-pack/invalid-zip')
})
