// Fix batch 3.0.6 — Batch D: the "unimplemented but buildable" items
// plus the HB-737 addendum 2 fix.
//
// - D-1715-B: PDO resend-key enumeration (pure local logic) — the
//   base/alternate-form key set, the direction computed from the
//   participant, the quoted-context fallbackParticipant joining that
//   computation, and the opposite-direction keys that appear only
//   when the direction is uncertain.
// - D-1721-A: the OGG/Opus code-3 repacketizer — code-0 frames are
//   regrouped into code-3 packets (same-configuration groups only),
//   page granules advance by preSkip + cumulative samples, the last
//   page is EOS, every page CRC validates; non-code-0 input is
//   returned untouched.
// - D-1704-C receive side: the ChannelStatusReceiver decodes a
//   channel <status> stanza into a 'newsletter.channel-status'
//   event; a <status> stanza that is not a channel status is acked,
//   never swallowed.
// - D-1722-A parse side: group metadata parsing surfaces the
//   participant `bot_product` attribute (recorded values only) and
//   the `<encryption_keys>` node (group + membership form keys).
// - HB-737 ADDENDUM 2: the duplicate-id check now repeats inside
//   the per-chat lock (in sendOnce), so two CONCURRENT sends with
//   the same id and different content resolve exactly once; the
//   sequential refusal and the HB-533 identical-content re-send
//   keep their behaviour, and a refused duplicate leaves no dead
//   letter. Scenarios mirror the run-1863 probe (T1/C1).
// Fully offline: fake ports / buses, hand-built Ogg pages.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'
import { parseOggOpusPackets, repacketizeOggOpusToCode3 } from '../dist/esm/services/ogg-opus.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { buildChannelStatusAckNode, ChannelStatusReceiver } from '../dist/esm/services/newsletter-status.js'
import { GROUP_BOT_PRODUCTS, GroupsService, parseGroupNode } from '../dist/esm/services/groups.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

// ---- D-1715-B: PDO resend-key enumeration ------------------------------------------

const ME_PN = '6285713921735@s.whatsapp.net'
const ME_LID = '100000000000001@lid'
const PEER_PN = '6281234567890@s.whatsapp.net'
const PEER_LID = '100000000000002@lid'
const GROUP_JID = '120363000000000000@g.us'

test('D-1715-B: a known direction yields exactly the base key', () => {
	const keys = buildPdoResendKeys({ targetId: 'M1', targetRemoteJid: PEER_PN, targetParticipant: PEER_PN, targetFromMe: true, ownJids: [ME_PN, ME_LID] })
	assert.deepEqual(keys, [{ remoteJid: PEER_PN, id: 'M1', fromMe: true, participant: PEER_PN }])
})

test('D-1715-B: alternate forms enumerate base, alt-participant, alt-chat, both-alts — in order', () => {
	const keys = buildPdoResendKeys({
		targetId: 'M2',
		targetRemoteJid: GROUP_JID,
		altRemoteJid: GROUP_JID,
		targetParticipant: PEER_PN,
		altParticipant: PEER_LID,
		targetFromMe: false,
		ownJids: [ME_PN, ME_LID]
	})
	// altRemoteJid equals the target, so the alt-chat variants collapse.
	assert.deepEqual(keys, [
		{ remoteJid: GROUP_JID, id: 'M2', fromMe: false, participant: PEER_PN },
		{ remoteJid: GROUP_JID, id: 'M2', fromMe: false, participant: PEER_LID }
	])

	const withAltChat = buildPdoResendKeys({
		targetId: 'M3',
		targetRemoteJid: PEER_PN,
		altRemoteJid: PEER_LID,
		targetParticipant: PEER_PN,
		altParticipant: PEER_LID,
		targetFromMe: true,
		ownJids: [ME_PN, ME_LID]
	})
	assert.deepEqual(withAltChat, [
		{ remoteJid: PEER_PN, id: 'M3', fromMe: true, participant: PEER_PN },
		{ remoteJid: PEER_PN, id: 'M3', fromMe: true, participant: PEER_LID },
		{ remoteJid: PEER_LID, id: 'M3', fromMe: true, participant: PEER_PN },
		{ remoteJid: PEER_LID, id: 'M3', fromMe: true, participant: PEER_LID }
	])
})

test('D-1715-B: an uncertain direction is computed from the participant, device suffix ignored', () => {
	const mine = buildPdoResendKeys({ targetId: 'M4', targetRemoteJid: PEER_PN, targetParticipant: '6285713921735:4@s.whatsapp.net', ownJids: [ME_PN, ME_LID] })
	assert.equal(mine[0].fromMe, true)

	const theirs = buildPdoResendKeys({ targetId: 'M5', targetRemoteJid: PEER_PN, targetParticipant: PEER_PN, ownJids: [ME_PN, ME_LID] })
	assert.equal(theirs[0].fromMe, false)
})

test('D-1715-B: the quoted-context fallbackParticipant joins the direction computation', () => {
	// The attributed participant is a stranger, but the quoted context
	// names the account's own LID — the recorded delta makes the
	// direction fromMe.
	const keys = buildPdoResendKeys({
		targetId: 'M6',
		targetRemoteJid: GROUP_JID,
		targetParticipant: PEER_PN,
		fallbackParticipant: ME_LID,
		ownJids: [ME_PN, ME_LID]
	})
	assert.equal(keys[0].fromMe, true)
})

test('D-1715-B: an uncertain direction adds the opposite-direction base and alt-chat keys', () => {
	const keys = buildPdoResendKeys({
		targetId: 'M7',
		targetRemoteJid: PEER_PN,
		altRemoteJid: PEER_LID,
		targetParticipant: PEER_PN,
		ownJids: [ME_PN, ME_LID]
	})
	assert.deepEqual(keys, [
		{ remoteJid: PEER_PN, id: 'M7', fromMe: false, participant: PEER_PN },
		{ remoteJid: PEER_LID, id: 'M7', fromMe: false, participant: PEER_PN },
		{ remoteJid: PEER_PN, id: 'M7', fromMe: true, participant: PEER_PN },
		{ remoteJid: PEER_LID, id: 'M7', fromMe: true, participant: PEER_PN }
	])

	// A supplied direction — even false — is certain: no flipped keys.
	const certain = buildPdoResendKeys({ targetId: 'M8', targetRemoteJid: PEER_PN, altRemoteJid: PEER_LID, targetFromMe: false, ownJids: [ME_PN] })
	assert.equal(certain.some((key) => key.fromMe), false)
	assert.equal(certain.length, 2)
})

test('D-1715-B: the alt resolver fills missing forms and a throwing resolver degrades', () => {
	const resolved = buildPdoResendKeys({
		targetId: 'M9',
		targetRemoteJid: PEER_PN,
		targetFromMe: true,
		resolveAltJid: (jid) => (jid === PEER_PN ? PEER_LID : undefined)
	})
	assert.deepEqual(
		resolved.map((key) => key.remoteJid),
		[PEER_PN, PEER_LID]
	)

	const degraded = buildPdoResendKeys({
		targetId: 'M10',
		targetRemoteJid: PEER_PN,
		targetFromMe: true,
		resolveAltJid: () => {
			throw new Error('resolver boom')
		}
	})
	assert.deepEqual(degraded, [{ remoteJid: PEER_PN, id: 'M10', fromMe: true }])

	assert.throws(
		() => buildPdoResendKeys({ targetId: '' }),
		(err) => err.code === 'pdo-resend/invalid-input'
	)
})

// ---- D-1721-A: OGG/Opus code-3 repacketizer -----------------------------------------

// Test-side Ogg page builder (independent construction of INPUT
// streams) + CRC verifier for OUTPUT pages.
const CRC_TABLE = (() => {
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

const crcOf = (bytes) => {
	let crc = 0
	for (let i = 0; i < bytes.length; i++) {
		crc = (((crc << 8) >>> 0) ^ CRC_TABLE[((crc >>> 24) & 0xff) ^ bytes[i]]) >>> 0
	}

	return crc >>> 0
}

const testPage = (headerType, granule, serial, sequence, packet) => {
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
	view.setUint32(22, crcOf(page), true)
	return page
}

const concatAll = (parts) => {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
	let offset = 0
	for (const part of parts) {
		out.set(part, offset)
		offset += part.length
	}

	return out
}

const SERIAL = 0x11223344
const PRE_SKIP = 312
const opusHead = (() => {
	const head = new Uint8Array(19)
	head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0) // 'OpusHead'
	head[8] = 1
	head[9] = 2
	head[10] = PRE_SKIP & 0xff
	head[11] = (PRE_SKIP >> 8) & 0xff
	const view = new DataView(head.buffer)
	view.setUint32(12, 48000, true)
	return head
})()
const opusTags = (() => {
	const tags = new Uint8Array(20)
	tags.set([0x4f, 0x70, 0x75, 0x73, 0x54, 0x61, 0x67, 0x73], 0) // 'OpusTags'
	const view = new DataView(tags.buffer)
	view.setUint32(8, 4, true)
	tags.set([0x61, 0x75, 0x6e, 0x75], 12) // 'aunu'
	return tags
})()
// TOC 0x4C: config 9 (20 ms -> 960 samples), stereo, code 0.
const frameA = concatAll([new Uint8Array([0x4c]), new Uint8Array([1, 2, 3, 4, 5])])
const frameB = concatAll([new Uint8Array([0x4c]), new Uint8Array(300).map((_, i) => i % 251)])
const frameC = concatAll([new Uint8Array([0x4c]), new Uint8Array([9, 8, 7, 6, 5, 4, 3])])
// TOC 0x54: config 10, stereo, code 0 — a different configuration.
const frameOtherConfig = concatAll([new Uint8Array([0x54]), new Uint8Array([7, 7, 7])])

const code0Stream = (frames) =>
	concatAll([
		testPage(0x02, 0, SERIAL, 0, opusHead),
		testPage(0x00, 0, SERIAL, 1, opusTags),
		// HB-1041 addendum 5 (batch 3.0.23 item 48): intermediate
		// granules must equal preSkip + cumulative exactly — the
		// fixture now stamps them that way (it previously omitted
		// the pre-skip, which only the final-page judgement let by).
		...frames.map((frame, i) => testPage(i === frames.length - 1 ? 0x04 : 0x00, PRE_SKIP + 960 * (i + 1), SERIAL, 2 + i, frame))
	])

const walkPages = (bytes) => {
	const pages = []
	let offset = 0
	while (offset + 27 <= bytes.length) {
		assert.equal(String.fromCharCode(...bytes.subarray(offset, offset + 4)), 'OggS')
		const segmentCount = bytes[offset + 26]
		let dataLength = 0
		for (let s = 0; s < segmentCount; s++) {
			dataLength += bytes[offset + 27 + s]
		}

		pages.push({
			headerType: bytes[offset + 5],
			granule: Number(new DataView(bytes.buffer, bytes.byteOffset + offset).getBigUint64(6, true)),
			serial: new DataView(bytes.buffer, bytes.byteOffset + offset).getUint32(14, true),
			sequence: new DataView(bytes.buffer, bytes.byteOffset + offset).getUint32(18, true),
			crc: new DataView(bytes.buffer, bytes.byteOffset + offset).getUint32(22, true),
			packet: bytes.subarray(offset + 27 + segmentCount, offset + 27 + segmentCount + dataLength)
		})
		offset += 27 + segmentCount + dataLength
	}

	assert.equal(offset, bytes.length)
	return pages
}

const assertPageCrcs = (bytes) => {
	let offset = 0
	while (offset + 27 <= bytes.length) {
		const segmentCount = bytes[offset + 26]
		let dataLength = 0
		for (let s = 0; s < segmentCount; s++) {
			dataLength += bytes[offset + 27 + s]
		}

		const page = new Uint8Array(bytes.subarray(offset, offset + 27 + segmentCount + dataLength))
		const stored = new DataView(page.buffer, page.byteOffset).getUint32(22, true)
		new DataView(page.buffer, page.byteOffset).setUint32(22, 0, true)
		assert.equal(crcOf(page), stored, 'every output page carries a valid Ogg CRC')
		offset += page.length
	}
}

test('D-1721-A: three code-0 frames regroup into one code-3 packet with recorded page stamps', () => {
	const out = repacketizeOggOpusToCode3(code0Stream([frameA, frameB, frameC]))
	assertPageCrcs(out)
	const pages = walkPages(out)
	assert.equal(pages.length, 3)
	assert.deepEqual(pages[0].packet, opusHead)
	assert.equal(pages[0].headerType, 0x02)
	assert.deepEqual(pages[1].packet, opusTags)
	assert.equal(pages[2].headerType, 0x04, 'the last audio page is EOS')
	assert.equal(pages[2].sequence, 2)
	assert.equal(pages[2].serial, SERIAL)
	assert.equal(pages[2].granule, PRE_SKIP + 3 * 960)

	const packet = pages[2].packet
	assert.equal(packet[0], 0x4f, 'TOC: configStereo 19 with code 3')
	assert.equal(packet[1], 0x83, 'frame-count byte: VBR flag + 3 frames')
	// Lengths of all but the last frame: 5 -> [5]; 300 -> [252, 12].
	assert.deepEqual([...packet.subarray(2, 5)], [5, 252, 12])
	assert.deepEqual(packet.subarray(5, 10), frameA.subarray(1))
	assert.deepEqual(packet.subarray(10, 310), frameB.subarray(1))
	assert.deepEqual(packet.subarray(310), frameC.subarray(1))
})

test('D-1721-A: framesPerPacket bounds the group; granules accumulate per group', () => {
	const out = repacketizeOggOpusToCode3(code0Stream([frameA, frameB, frameC]), 2)
	const pages = walkPages(out)
	assert.equal(pages.length, 4)
	assert.equal(pages[2].granule, PRE_SKIP + 2 * 960)
	assert.equal(pages[2].headerType, 0x00)
	assert.equal(pages[2].packet[1], 0x82)
	assert.equal(pages[3].granule, PRE_SKIP + 3 * 960)
	assert.equal(pages[3].headerType, 0x04)
	assert.equal(pages[3].packet[1], 0x81)
})

test('D-1721-A: a configuration change closes the group early', () => {
	const out = repacketizeOggOpusToCode3(code0Stream([frameA, frameB, frameOtherConfig]), 3)
	const pages = walkPages(out)
	assert.equal(pages.length, 4, 'two audio pages: the odd-configuration frame starts its own packet')
	assert.equal(pages[2].packet[1], 0x82)
	assert.equal(pages[3].packet[0], (21 << 2) | 3)
	assert.equal(pages[3].packet[1], 0x81)
})

test('D-1721-A: non-code-0 and non-Opus input is returned untouched', () => {
	const notOgg = new Uint8Array([1, 2, 3, 4, 5])
	// HB-801 addendum 12: untouched paths return a copy.
	assert.deepEqual(repacketizeOggOpusToCode3(notOgg), notOgg)
	assert.notEqual(repacketizeOggOpusToCode3(notOgg), notOgg)

	const headAndTagsOnly = concatAll([testPage(0x02, 0, SERIAL, 0, opusHead), testPage(0x04, 0, SERIAL, 1, opusTags)])
	assert.deepEqual(repacketizeOggOpusToCode3(headAndTagsOnly), headAndTagsOnly)

	const code3Packet = new Uint8Array([0x4f, 0x83, 1, 2, 3])
	const alreadyCode3 = code0Stream([code3Packet])
	assert.deepEqual(repacketizeOggOpusToCode3(alreadyCode3), alreadyCode3)

	const code1Packet = new Uint8Array([0x4d, 1, 2, 3])
	const code1Stream = code0Stream([code1Packet])
	assert.deepEqual(repacketizeOggOpusToCode3(code1Stream), code1Stream)
})

test('D-1721-A: framesPerPacket outside 1..48 is a structured refusal', () => {
	for (const bad of [0, 49, 2.5, Number.NaN]) {
		assert.throws(
			() => repacketizeOggOpusToCode3(code0Stream([frameA]), bad),
			(err) => err.code === 'media/invalid-frames-per-packet'
		)
	}
})

test('D-1721-A: the packet parser reassembles multi-segment and cross-page packets', () => {
	const big = new Uint8Array(600).map((_, i) => i % 253)
	const onePage = parseOggOpusPackets(testPage(0x02, 0, SERIAL, 0, big))
	assert.deepEqual(onePage.packets, [big])

	// A packet split across pages: the first page's segment table
	// ends on a full 255 segment with NO terminator, so the packet
	// continues on the next page, whose table closes it.
	const rawPage = (headerType, sequence, segments, data) => {
		const page = new Uint8Array(27 + segments.length + data.length)
		page.set([0x4f, 0x67, 0x67, 0x53, 0, headerType], 0)
		const view = new DataView(page.buffer)
		view.setUint32(14, SERIAL, true)
		view.setUint32(18, sequence, true)
		page[26] = segments.length
		page.set(segments, 27)
		page.set(data, 27 + segments.length)
		view.setUint32(22, crcOf(page), true)
		return page
	}

	const parsed = parseOggOpusPackets(concatAll([rawPage(0x00, 0, [255], big.subarray(0, 255)), rawPage(0x04, 1, [255, 90], big.subarray(255))]))
	assert.deepEqual(parsed.packets, [big])
	assert.equal(parsed.serial, SERIAL)

	const stream = parseOggOpusPackets(code0Stream([frameA]))
	assert.equal(stream.preSkip, PRE_SKIP)
	assert.equal(stream.packets.length, 3)
})

// ---- D-1704-C receive side: channel status wiring ------------------------------------

class StatusFakePort {
	constructor() {
		this.sent = []
		this.handlers = new Map()
		this.identity = new IdentityMap()
		this.signal = undefined
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query() {
		return node('iq', { type: 'result' }, [])
	}

	onNode(tag, handler) {
		this.handlers.set(tag, handler)
		return () => {
			if (this.handlers.get(tag) === handler) {
				this.handlers.delete(tag)
			}
		}
	}

	state() {
		return 'registered'
	}

	creds() {
		return undefined
	}

	emitStatus(stanza) {
		this.handlers.get('status')?.(stanza)
	}
}

const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

const CHANNEL = '120363000000000001@newsletter'

test('D-1704-C: a channel status stanza is decoded, emitted, and acked (HB-1051)', async () => {
	const port = new StatusFakePort()
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter.channel-status', (payload) => events.push(payload))
	const receiver = new ChannelStatusReceiver(port, bus)
	receiver.start()

	const protoBytes = buildMessageProto({ text: 'Status kanal' })
	port.emitStatus(node('status', { from: CHANNEL, id: 'ST-1', type: 'text', t: '1700000002' }, [node('plaintext', {}, protoBytes)]))
	// Batch 3.0.25 (HB-1051 addendum 2): the ack now waits
	// for the emit to settle, so emit+ack land a tick later.
	await flush()
	assert.equal(events.length, 1)
	assert.equal(events[0].status.id, 'ST-1')
	assert.equal(events[0].status.channelJid, CHANNEL)
	assert.equal(events[0].status.messageTimestamp, 1700000002000)
	assert.deepEqual(events[0].status.content, { text: 'Status kanal' })
	// HB-1051: a decoded channel status is acked after its emit,
	// so the server does not redeliver it.
	assert.deepEqual(port.sent, [{ tag: 'ack', attrs: { class: 'status', id: 'ST-1', to: CHANNEL, type: 'text' } }])

	receiver.dispose()
	port.emitStatus(node('status', { from: CHANNEL, id: 'ST-2', type: 'text' }, [node('plaintext', {}, protoBytes)]))
	assert.equal(events.length, 1, 'dispose releases the status subscription')
})

test('D-1704-C: a status stanza that is not a channel status is acked, never swallowed', () => {
	const port = new StatusFakePort()
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter.channel-status', (payload) => events.push(payload))
	const receiver = new ChannelStatusReceiver(port, bus)
	receiver.start()

	// A user's own status broadcast: not a channel status.
	port.emitStatus(node('status', { from: '6281234567890@s.whatsapp.net', id: 'ST-9', type: 'text' }, []))
	assert.equal(events.length, 0)
	assert.deepEqual(port.sent, [{ tag: 'ack', attrs: { class: 'status', id: 'ST-9', to: '6281234567890@s.whatsapp.net', type: 'text' } }])

	// A channel stanza without a plaintext payload cannot decode:
	// it takes the ack path too, instead of vanishing.
	port.emitStatus(node('status', { from: CHANNEL, id: 'ST-10' }, []))
	assert.equal(events.length, 0)
	assert.equal(port.sent.length, 2)
	assert.equal(port.sent[1].attrs.to, CHANNEL)

	// No sender/id: nothing can be acked, and nothing throws.
	port.emitStatus(node('status', {}, []))
	assert.equal(port.sent.length, 2)
	receiver.dispose()
})

test('D-1704-C: the ack builder follows the recorded ack shape and refuses unusable stanzas', () => {
	const ack = buildChannelStatusAckNode(node('status', { from: PEER_PN, id: 'A1', type: 'reaction', participant: PEER_LID, recipient: ME_PN }, []))
	assert.deepEqual(ack, {
		tag: 'ack',
		attrs: { class: 'status', id: 'A1', to: PEER_PN, type: 'reaction', participant: PEER_LID, recipient: ME_PN }
	})
	assert.equal(buildChannelStatusAckNode(node('message', { from: PEER_PN, id: 'A2' }, [])), undefined)
	assert.equal(buildChannelStatusAckNode(node('status', { id: 'A3' }, [])), undefined)
	assert.equal(buildChannelStatusAckNode(undefined), undefined)
})

// ---- D-1722-A parse side: bot_product + encryption_keys --------------------------------

const groupNodeWith = (children) => node('group', { id: '120363000000000002@g.us', subject: 'Grup' }, children)

test('D-1722-A: participant bot_product surfaces recorded values only', () => {
	assert.equal(GROUP_BOT_PRODUCTS.length, 11)
	const metadata = parseGroupNode(
		groupNodeWith([
			node('participant', { jid: '628111@s.whatsapp.net', bot_product: '1p_MetaAI' }),
			node('participant', { jid: '628222@s.whatsapp.net', bot_product: '3p_Agent' }),
			node('participant', { jid: '628333@s.whatsapp.net', bot_product: '9p_Unrecorded' }),
			node('participant', { jid: '628444@s.whatsapp.net' })
		])
	)
	assert.equal(metadata.participants[0].botProduct, '1p_MetaAI')
	assert.equal(metadata.participants[1].botProduct, '3p_Agent')
	assert.equal(metadata.participants[2].botProduct, undefined, 'an unrecorded product value is not surfaced')
	assert.equal(metadata.participants[3].botProduct, undefined)
})

test('D-1722-A: the encryption_keys node parses group and membership form keys', () => {
	const groupKey = new Uint8Array([1, 2, 3, 4])
	const formKey = new Uint8Array([5, 6, 7])
	const metadata = parseGroupNode(
		groupNodeWith([
			node('encryption_keys', {}, [
				node('group_encryption_key', { key_id: '7', key_update_time: '1700000100' }, groupKey),
				node('membership_form_key', { key_id: '9', key_update_time: '1700000200' }, formKey)
			])
		])
	)
	assert.deepEqual(metadata.encryptionKeys.groupEncryptionKey, { keyId: 7, keyUpdateTime: 1700000100, key: groupKey })
	assert.deepEqual(metadata.encryptionKeys.membershipFormKey, { keyId: 9, keyUpdateTime: 1700000200, key: formKey })

	const groupOnly = parseGroupNode(
		groupNodeWith([node('encryption_keys', {}, [node('group_encryption_key', { key_id: '1', key_update_time: '2' }, groupKey)])])
	)
	assert.equal(groupOnly.encryptionKeys.membershipFormKey, undefined)

	// No usable group key -> no key material surfaces at all.
	const noGroupKey = parseGroupNode(groupNodeWith([node('encryption_keys', {}, [node('membership_form_key', { key_id: '9' }, formKey)])]))
	assert.equal(noGroupKey.encryptionKeys, undefined)
	const stringContent = parseGroupNode(
		groupNodeWith([node('encryption_keys', {}, [node('group_encryption_key', { key_id: '1' }, 'not-bytes')])])
	)
	assert.equal(stringContent.encryptionKeys, undefined)
	assert.equal(parseGroupNode(groupNodeWith([])).encryptionKeys, undefined)
})

test('D-1722-A: cached metadata hands out copies — mutating returned key bytes cannot poison the cache', async () => {
	const port = new StatusFakePort()
	port.query = async () => {
		return node('iq', { type: 'result' }, [
			node('group', { id: '120363000000000003@g.us', subject: 'Cache' }, [
				node('encryption_keys', {}, [node('group_encryption_key', { key_id: '3', key_update_time: '4' }, new Uint8Array([10, 11, 12]))])
			])
		])
	}

	const groups = new GroupsService(port)
	const first = await groups.getGroupMetadata('120363000000000003@g.us')
	first.encryptionKeys.groupEncryptionKey.key[0] = 99
	const second = await groups.getGroupMetadata('120363000000000003@g.us')
	assert.equal(second.encryptionKeys.groupEncryptionKey.key[0], 10, 'the cached key bytes are isolated from caller mutation')
	groups.dispose()
})

// ---- HB-737 addendum 2: concurrent duplicate-id sends -----------------------------------

class FakeBus {
	constructor() {
		this.events = []
		this.handlers = new Map()
	}

	on(event, handler) {
		if (!this.handlers.has(event)) {
			this.handlers.set(event, [])
		}

		this.handlers.get(event).push(handler)
		return () => {}
	}

	emit(event, payload) {
		this.events.push({ event, payload })
	}
}

const makeSignal = () => ({
	decryptFromPeer: async () => new Uint8Array([1]),
	decryptFromGroup: async () => new Uint8Array([1]),
	encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([9, 9, 9]) }),
	encryptForGroup: async () => new Uint8Array([8, 8, 8]),
	processPeerBundle: async () => {},
	createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 1 }),
	resetPeer: async () => {},
	ownPreKeyBundle: async () => ({ preKeys: [], signedPreKey: undefined }),
	identityKeyPair: async () => ({ publicKey: new Uint8Array(33).fill(5) }),
	registrationId: async () => 1234,
	// HB-789 add. 3: full receive surface required at construction.
	processGroupDistribution: async () => {}
})

const makeMessagePort = () => {
	const handlers = new Map()
	const sent = []
	return {
		identity: new IdentityMap(),
		signal: makeSignal(),
		sent,
		sendNode: (sentNode) => {
			sent.push(sentNode)
		},
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, [])
			}

			handlers.get(tag).push(handler)
			return () => {}
		},
		query: async () => ({ tag: 'iq', attrs: {}, content: [] }),
		state: () => 'registered',
		creds: () => ({ me: { id: ME_PN } })
	}
}

const makeMessagesService = () => {
	const port = makeMessagePort()
	const bus = new FakeBus()
	const service = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1796276400000 })
	service.start()
	return { port, bus, service }
}

const framesWithId = (port, id) => port.sent.filter((sentNode) => sentNode.attrs?.id === id).length

test('HB-737 add.2 (T1): two concurrent sends, same id, different content — exactly one lands', async () => {
	const { port, service } = makeMessagesService()
	const p1 = service.send(PEER_PN, { text: 'first content' }, { messageId: 'DUP306AAAA' })
	const p2 = service.send(PEER_PN, { text: 'second content' }, { messageId: 'DUP306AAAA' })
	const results = await Promise.allSettled([p1, p2])

	const fulfilled = results.filter((result) => result.status === 'fulfilled')
	const rejected = results.filter((result) => result.status === 'rejected')
	assert.equal(fulfilled.length, 1, 'exactly one concurrent send resolves')
	assert.equal(rejected.length, 1)
	assert.equal(rejected[0].reason.code, 'messages/duplicate-message-id')
	assert.equal(framesWithId(port, 'DUP306AAAA'), 1, 'exactly one frame leaves under the shared id')
	const stored = service.messageStore.get(PEER_PN, 'DUP306AAAA')
	assert.deepEqual(stored.content, fulfilled[0].value.content, 'the store holds the winning send’s content')
	assert.equal(service.deadLetters().length, 0, 'a refused duplicate is a caller error, not a dead letter')
	service.dispose()
})

test('HB-737 add.2 (C1): sequential same-id different-content sends are still refused', async () => {
	const { port, service } = makeMessagesService()
	await service.send(PEER_PN, { text: 'first content' }, { messageId: 'DUP306BBBB' })
	await assert.rejects(service.send(PEER_PN, { text: 'second content' }, { messageId: 'DUP306BBBB' }), (err) => err.code === 'messages/duplicate-message-id')
	assert.equal(framesWithId(port, 'DUP306BBBB'), 1)
	service.dispose()
})

test('HB-737 add.2: same id with IDENTICAL content stays allowed, sequential and concurrent (HB-533)', async () => {
	const { port, service } = makeMessagesService()
	await service.send(PEER_PN, { text: 'same content' }, { messageId: 'DUP306CCCC' })
	await service.send(PEER_PN, { text: 'same content' }, { messageId: 'DUP306CCCC' })
	assert.equal(framesWithId(port, 'DUP306CCCC'), 2, 'the legitimate re-send shape still sends')

	const p1 = service.send(PEER_PN, { text: 'twin content' }, { messageId: 'DUP306DDDD' })
	const p2 = service.send(PEER_PN, { text: 'twin content' }, { messageId: 'DUP306DDDD' })
	const results = await Promise.allSettled([p1, p2])
	assert.equal(results.filter((result) => result.status === 'fulfilled').length, 2)
	assert.equal(framesWithId(port, 'DUP306DDDD'), 2)
	service.dispose()
})

test('HB-737 add.2: the same id in a DIFFERENT chat is not a duplicate', async () => {
	const { service } = makeMessagesService()
	await service.send(PEER_PN, { text: 'one' }, { messageId: 'DUP306EEEE' })
	await service.send('6281234567891@s.whatsapp.net', { text: 'two' }, { messageId: 'DUP306EEEE' })
	service.dispose()
})
