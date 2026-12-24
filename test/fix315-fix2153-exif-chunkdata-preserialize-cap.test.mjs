// fix2153 (HB-982 addendum 257): buildExifChunkData
// stringified the whole host document before judging the
// 64 KiB document cap. Serialisation now charges each
// leaf against the cap before copying it and stops at
// the first leaf that busts the budget — later fields
// are never even read. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildExifChunkData } from '../dist/esm/services/sticker-exif.js'

const hasCode = (code) => (err) => err && err.code === code
const jsonOf = (exif) => new TextDecoder().decode(exif.subarray(26))

test('fix2153: a toJSON leaf past the cap refuses without reading later fields', () => {
	let laterReads = 0
	let toJsonCalls = 0
	const document = {
		huge: {
			toJSON: () => {
				toJsonCalls += 1
				return 'a'.repeat(5_000_000)
			}
		}
	}
	Object.defineProperty(document, 'later', {
		enumerable: true,
		get: () => {
			laterReads += 1
			return 'never reached'
		}
	})
	assert.throws(() => buildExifChunkData(document), hasCode('service/invalid-request'))
	assert.equal(toJsonCalls, 1)
	assert.equal(laterReads, 0, 'serialisation stops at the leaf that busts the cap')
})

test('fix2153: a plain string leaf past the cap refuses the same way', () => {
	let laterReads = 0
	const document = { huge: 'a'.repeat(5_000_000) }
	Object.defineProperty(document, 'later', {
		enumerable: true,
		get: () => {
			laterReads += 1
			return 'never reached'
		}
	})
	assert.throws(() => buildExifChunkData(document), hasCode('service/invalid-request'))
	assert.equal(laterReads, 0)
})

test('fix2153 contrast: BigInt and cycle documents keep the unserialisable verdict', () => {
	assert.throws(() => buildExifChunkData({ a: 1n }), hasCode('service/invalid-request'))
	const circular = { name: 'x' }
	circular.self = circular
	assert.throws(() => buildExifChunkData(circular), hasCode('service/invalid-request'))
})

test('fix2153 control: small documents serialise exactly as JSON.stringify did', () => {
	const document = {
		'sticker-pack-id': 'pack-1',
		'sticker-pack-name': 'Pack "One"',
		emojis: ['\u{1F600}', null, 42, true],
		skipped: undefined,
		when: new Date('2026-12-24T00:00:00.000Z'),
		nested: { toJSON: () => ({ inner: [1, 2] }) }
	}
	const exif = buildExifChunkData(document)
	assert.equal(jsonOf(exif), JSON.stringify(document))
	assert.equal(exif[0], 0x49)
	assert.equal(exif[1], 0x49)
})

test('fix2153 control: a document at the cap still builds', () => {
	// {"x":"..."} framing is 8 chars around the leaf.
	const document = { x: 'a'.repeat(64 * 1024 - 8) }
	const exif = buildExifChunkData(document)
	assert.equal(jsonOf(exif).length, 64 * 1024)
})
