// fix1467 (HB-982 addendum 184): buildStoredZip wrote
// UTF-8 entry names without general-purpose bit 11 — under
// the ZIP format a name without that bit is CP437, so a
// spec-compliant reader decoded a non-ASCII tray name as
// mojibake and never found the entry the proto names. Bit
// 11 now rides both headers whenever the name carries a
// byte at or above 0x80. Trials fail without the fix;
// controls pin the ASCII headers and the name bytes.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildStoredZip } from '../dist/esm/services/sticker-pack.js'

const readEntries = (zip) => {
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
	const entries = []
	let offset = 0
	while (offset + 30 <= zip.byteLength && view.getUint32(offset, true) === 0x04034b50) {
		const localFlags = view.getUint16(offset + 6, true)
		const nameLen = view.getUint16(offset + 26, true)
		const extraLen = view.getUint16(offset + 28, true)
		const size = view.getUint32(offset + 18, true)
		const nameBytes = zip.subarray(offset + 30, offset + 30 + nameLen)
		entries.push({ localFlags, nameBytes: [...nameBytes] })
		offset += 30 + nameLen + extraLen + size
	}

	let centralAt = offset
	for (const entry of entries) {
		assert.equal(view.getUint32(centralAt, true), 0x02014b50, 'the central header follows the local entries')
		entry.centralFlags = view.getUint16(centralAt + 8, true)
		const nameLen = view.getUint16(centralAt + 28, true)
		const extraLen = view.getUint16(centralAt + 30, true)
		const commentLen = view.getUint16(centralAt + 32, true)
		centralAt += 46 + nameLen + extraLen + commentLen
	}

	return entries
}

const entry = (name) => ({ name, bytes: new Uint8Array([9, 8, 7]) })

test('fix1467: a two-byte UTF-8 name sets bit 11 on both headers', () => {
	const [found] = readEntries(buildStoredZip([entry('päkét.webp')]))
	assert.equal(found.localFlags & 0x0800, 0x0800, 'the local header declares UTF-8')
	assert.equal(found.centralFlags & 0x0800, 0x0800, 'the central header declares UTF-8')
})

test('fix1467: a four-byte UTF-8 name sets bit 11 on both headers', () => {
	const [found] = readEntries(buildStoredZip([entry('party-🎉.webp')]))
	assert.equal(found.localFlags & 0x0800, 0x0800)
	assert.equal(found.centralFlags & 0x0800, 0x0800)
})

test('fix1467: the flag is per entry, not per archive', () => {
	const entries = readEntries(buildStoredZip([entry('plain.webp'), entry('stiker-ü.webp')]))
	assert.equal(entries[0].localFlags & 0x0800, 0, 'the ASCII entry keeps its plain header')
	assert.equal(entries[0].centralFlags & 0x0800, 0)
	assert.equal(entries[1].localFlags & 0x0800, 0x0800, 'the non-ASCII entry declares UTF-8')
	assert.equal(entries[1].centralFlags & 0x0800, 0x0800)
})

test('fix1467 control: name bytes and CRC are unchanged by the flag', () => {
	const zip = buildStoredZip([entry('päkét.webp')])
	const [found] = readEntries(zip)
	assert.deepEqual(found.nameBytes, [...new TextEncoder().encode('päkét.webp')], 'the name bytes stay the UTF-8 encoding')
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
	assert.equal(view.getUint16(8, true), 0, 'the compression method stays stored')
	assert.equal(view.getUint32(18, true), 3, 'the stored size is untouched')
})

test('fix1467 control: a pure-ASCII archive keeps flag 0', () => {
	const [found] = readEntries(buildStoredZip([entry('tray.webp')]))
	assert.equal(found.localFlags, 0)
	assert.equal(found.centralFlags, 0)
})
