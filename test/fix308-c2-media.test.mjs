// fix308-c2-media.test.mjs — Batch C2 regression tests for
// release 3.0.8 (view-once download / status store / ogg-opus):
// - HB-823 add. 1: a download port returning a NON-promise threw
//   a raw TypeError from the .catch call the HB-823 fix itself
//   added — the wrapping never got to run.
// - HB-855 add. 1: the HB-855 content guard ran only on the
//   direct-entry path, so extractStatusEntry / fetchStatuses
//   stored entries with content: undefined (and other
//   non-objects) verbatim.
// - HB-801 add. 1: encodeOpusFrameLength's second byte was
//   truncated mod 256 for frame data over 1275 bytes, so a
//   regrouped code-3 packet's frame boundaries decoded wrong
//   while looking like a valid stream.
//
// Fully offline and deterministic; fixtures are built locally.
import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { parseOggOpusPackets, repacketizeOggOpusToCode3 } from '../dist/esm/services/ogg-opus.js'
import { extractStatusEntry, makeStatusStore, STATUS_BROADCAST_JID } from '../dist/esm/services/status-store.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const isInvalidRequest = hasCode('service/invalid-request')

// ---- HB-823 add. 1: a non-promise download port -------------------------------------

const voMessage = (content, viewOnce) => ({
	chatId: '6281212@s.whatsapp.net',
	id: 'm1',
	content,
	...(viewOnce !== undefined ? { viewOnce } : {})
})

const validViewOnce = () => voMessage({ image: { mediaKey: new Uint8Array(32).fill(7), url: 'https://mmg.whatsapp.net/x' } }, 'v2')

test('HB-823 add.1: a download port returning undefined fails with a structured error, not a raw TypeError', async () => {
	const downloader = new ViewOnceDownloader(() => undefined)
	await assert.rejects(() => downloader.downloadViewOnce(validViewOnce()), hasCode('runtime/view-once-invalid-response'))
})

test('HB-823 add.1: a download port returning bytes synchronously downloads them', async () => {
	const downloader = new ViewOnceDownloader(() => new Uint8Array([1, 2, 3]))
	const result = await downloader.downloadViewOnce(validViewOnce())
	assert.equal(result.type, 'image')
	assert.deepEqual([...result.data], [1, 2, 3])
})

test('HB-823 add.1 control: an async port still downloads, and a raw rejection stays wrapped', async () => {
	const ok = new ViewOnceDownloader(async () => new Uint8Array([4, 2]))
	const result = await ok.downloadViewOnce(validViewOnce())
	assert.deepEqual([...result.data], [4, 2])
	const failing = new ViewOnceDownloader(async () => {
		throw new Error('boom-download')
	})
	await assert.rejects(() => failing.downloadViewOnce(validViewOnce()), hasCode('runtime/view-once-download-failed'))
})

// ---- HB-855 add. 1: the extractor path validates content too -------------------------

const storedStatus = (content) => ({
	chatId: STATUS_BROADCAST_JID,
	id: 's1',
	from: '628111@s.whatsapp.net',
	fromMe: false,
	timestamp: 1000,
	content
})

test('HB-855 add.1: extractStatusEntry reads a message without a content object as not-a-status-post', () => {
	assert.equal(extractStatusEntry(storedStatus(undefined)), undefined)
	assert.equal(extractStatusEntry(storedStatus('not-an-object')), undefined)
	assert.equal(extractStatusEntry(storedStatus([])), undefined)
	assert.equal(extractStatusEntry(storedStatus({})), undefined)
	// Control: a real content object extracts intact.
	const entry = extractStatusEntry(storedStatus({ text: 'hi' }))
	assert.equal(entry.id, 's1')
	assert.deepEqual(entry.content, { text: 'hi' })
})

test('HB-855 add.1: saveStatus and fetchStatuses never store an entry with invalid content', () => {
	const store = makeStatusStore()
	assert.equal(store.saveStatus(storedStatus(undefined)), undefined)
	assert.equal(store.saveStatus(storedStatus('not-an-object')), undefined)
	assert.equal(store.size, 0, 'no corrupt entry was stored')
	const saved = store.fetchStatuses([storedStatus(undefined), storedStatus({ text: 'ok' })])
	assert.equal(saved.length, 1, 'the batch saves the valid message and skips the corrupt one')
	assert.equal(store.size, 1)
	// Control: the HB-855 direct-entry guard is unchanged.
	assert.throws(() => store.saveStatus({ id: 'x', author: 'a', timestamp: 5, content: undefined }), isInvalidRequest)
})

// ---- HB-801 add. 1: oversize frames are not regrouped --------------------------------

// Ogg fixture helpers (independent of the implementation; same
// shapes as the fix307-c-media fixtures).

const concat = (parts) => {
	let total = 0
	for (const part of parts) {
		total += part.length
	}

	const out = new Uint8Array(total)
	let offset = 0
	for (const part of parts) {
		out.set(part, offset)
		offset += part.length
	}

	return out
}

const FIXTURE_CRC_TABLE = (() => {
	const table = new Uint32Array(256)
	for (let i = 0; i < 256; i++) {
		let r = (i << 24) >>> 0
		for (let j = 0; j < 8; j++) {
			r = r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0
		}

		table[i] = r >>> 0
	}

	return table
})()

const stampFixtureCrc = (page) => {
	let crc = 0
	for (let i = 0; i < page.length; i++) {
		crc = (((crc << 8) >>> 0) ^ FIXTURE_CRC_TABLE[((crc >>> 24) & 0xff) ^ page[i]]) >>> 0
	}

	new DataView(page.buffer, page.byteOffset).setUint32(22, crc >>> 0, true)
	return page
}

// CRC stamped: the parser verifies it since HB-801 addendum 4.
const fixturePage = (headerType, granule, serial, sequence, packet) => {
	const segments = []
	let remaining = packet.length
	while (remaining >= 255) {
		segments.push(255)
		remaining -= 255
	}

	segments.push(remaining)
	const page = new Uint8Array(27 + segments.length + packet.length)
	page.set([0x4f, 0x67, 0x67, 0x53, 0, headerType], 0)
	const view = new DataView(page.buffer)
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, serial, true)
	view.setUint32(18, sequence, true)
	page[26] = segments.length
	page.set(segments, 27)
	page.set(packet, 27 + segments.length)
	return stampFixtureCrc(page)
}

const OPUS_HEAD = (() => {
	const head = new Uint8Array(19)
	head.set(new TextEncoder().encode('OpusHead'), 0)
	head[8] = 1 // version
	head[9] = 2 // channels
	head[10] = 0x38 // preSkip 312, LE
	head[11] = 0x01
	return head
})()
const OPUS_TAGS = concat([new TextEncoder().encode('OpusTags'), new Uint8Array(8)])
const TOC = 0x4c // config 9 (20 ms), stereo, code 0

const code0Packet = (frameIndex, dataLength) => {
	const packet = new Uint8Array(1 + dataLength)
	packet[0] = TOC
	for (let i = 0; i < dataLength; i++) {
		packet[1 + i] = (frameIndex * 31 + i) % 251
	}

	return packet
}

const code0Stream = (packets) => {
	const pages = [fixturePage(0x02, 0, 7, 0, OPUS_HEAD), fixturePage(0x00, 0, 7, 1, OPUS_TAGS)]
	packets.forEach((packet, index) => {
		pages.push(fixturePage(index === packets.length - 1 ? 0x04 : 0x00, 312 + (index + 1) * 960, 7, 2 + index, packet))
	})
	return concat(pages)
}

const expectedCode3Packet = (packets) => {
	const encodeLength = (length) => {
		if (length < 252) {
			return [length]
		}

		const first = 252 + (length % 4)
		return [first, Math.floor((length - first) / 4)]
	}
	const lengths = []
	for (let k = 0; k < packets.length - 1; k++) {
		lengths.push(...encodeLength(packets[k].length - 1))
	}

	return concat([new Uint8Array([(TOC & 0xfc) | 3, 0x80 | packets.length, ...lengths]), ...packets.map((packet) => packet.subarray(1))])
}

/** Independent VBR code-3 length walk: the frame lengths a decoder reads from a regrouped packet. */
const decodeCode3FrameLengths = (packet) => {
	const count = packet[1] & 0x3f
	let offset = 2
	const lengths = []
	for (let k = 0; k < count - 1; k++) {
		const first = packet[offset]
		if (first < 252) {
			lengths.push(first)
			offset += 1
		} else {
			lengths.push(first + 4 * packet[offset + 1])
			offset += 2
		}
	}

	const used = lengths.reduce((sum, length) => sum + length, 0)
	lengths.push(packet.length - offset - used)
	return lengths
}

test('HB-801 add.1: a stream carrying a frame over 1275 bytes of data is returned untouched', () => {
	for (const oversize of [1276, 2000]) {
		const frames = [code0Packet(0, 100), code0Packet(1, oversize), code0Packet(2, 100)]
		const input = code0Stream(frames)
		assert.deepEqual(repacketizeOggOpusToCode3(input), input, `a ${oversize}-byte frame must not be regrouped`)
	}
})

test('HB-801 add.1: a frame at exactly 1275 bytes still regroups, with exact frame lengths', () => {
	const frames = [code0Packet(0, 1275), code0Packet(1, 100), code0Packet(2, 252)]
	const output = repacketizeOggOpusToCode3(code0Stream(frames))
	const parsed = parseOggOpusPackets(output)
	assert.equal(parsed.packets.length, 3)
	const audio = parsed.packets[2]
	assert.equal(audio[0] & 0x03, 3, 'the regrouped packet is code 3')
	assert.deepEqual(decodeCode3FrameLengths(audio), [1275, 100, 252])
	assert.deepEqual(audio, expectedCode3Packet(frames))
})

test('HB-801 add.1 control: small frames regroup exactly as before', () => {
	const frames = [code0Packet(0, 100), code0Packet(1, 100), code0Packet(2, 100)]
	const output = repacketizeOggOpusToCode3(code0Stream(frames))
	const parsed = parseOggOpusPackets(output)
	assert.equal(parsed.packets.length, 3)
	assert.deepEqual(parsed.packets[2], expectedCode3Packet(frames))
})
