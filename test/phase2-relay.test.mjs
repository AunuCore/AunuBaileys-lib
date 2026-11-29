// Fase 2 — worker RELAY SET: D-1487-L (broadcastJidList relay),
// D-1487-M (normalizeAudio loudness), D-1487-N (keep/unkeep
// keep-in-chat), D-1487-O (sendLocationButtonCard), D-1487-P
// (sendViewOnceText), D-1487-Q (sticker reaction), plus the two
// unlettered minors footerAudio and product-header (both DEFERRED).
//
// Invariant D: catalog entries + golden vectors live in
// spec/catalog-fragments/p2-relay.md and were written BEFORE this
// implementation; the vectors below are asserted byte for byte
// against that fragment. Classes whose wire shape or engine is not
// recorded run through injected ports or refuse structurally —
// nothing is invented and nothing is dropped silently.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import {
	AudioNormalizer,
	BroadcastRelay,
	KeepInChat,
	MAX_BROADCAST_JIDS,
	broadcastJidList,
	buildFooterAudio,
	buildLocationButtonCard,
	buildProductHeader,
	buildStickerReaction,
	buildViewOnceText,
	keepInChat,
	normalizeAudioWith,
	sendLocationButtonCard,
	sendStickerReaction,
	sendViewOnceText,
	unkeepInChat,
	validateAudioNormalizeParams,
	validateBroadcastJidList,
	validateKeepMessageKey
} from '../dist/esm/services/relay-extras.js'

const hex = (bytes) => Buffer.from(bytes).toString('hex')
const fragmentText = readFileSync(new URL('../spec/catalog-fragments/p2-relay.md', import.meta.url), 'utf8')
const fragmentHexFor = (name) => {
	const match = new RegExp(`"name": "${name}",\\s*"shape": "[^"]*",\\s*"bytes": "([0-9a-f]+)"`).exec(fragmentText)
	assert.ok(match, `fragment carries a real hex vector named ${name}`)
	return match[1]
}

const structured = (fn, codePart) => {
	let caught
	try {
		fn()
	} catch (error) {
		caught = error
	}

	assert.ok(caught instanceof KernelError, `expected a KernelError, got ${caught}`)
	assert.ok(!(caught instanceof TypeError), 'must not be a raw TypeError')
	if (codePart !== undefined) {
		assert.ok(caught.code.includes(codePart), `code must include ${codePart}, got ${caught.code}`)
	}

	return caught
}

const structuredAsync = async (promise, codePart) => {
	let caught
	try {
		await promise
	} catch (error) {
		caught = error
	}

	assert.ok(caught instanceof KernelError, `expected a KernelError, got ${caught}`)
	assert.ok(!(caught instanceof TypeError), 'must not be a raw TypeError')
	if (codePart !== undefined) {
		assert.ok(caught.code.includes(codePart), `code must include ${codePart}, got ${caught.code}`)
	}

	return caught
}

const recordingSender = (failFor = new Set()) => {
	const calls = []
	return {
		calls,
		send: async (jid, content) => {
			calls.push({ jid, content })
			if (failFor.has(jid)) {
				throw new KernelError('service/test-send-failed', 'simulated per-JID send failure', {})
			}

			return { id: `SENT-${calls.length}` }
		}
	}
}

const BROADCAST_A = '11111111111111111111@broadcast'
const BROADCAST_B = '22222222222222222222@broadcast'
const keyRef = { chat: '628111@s.whatsapp.net', id: 'MSGKEY1', fromMe: false, participant: '628222@s.whatsapp.net' }

// ---- L: broadcastJidList relay ----------------------------------------------------

test('L: broadcast list validation accepts broadcast JIDs and collapses duplicates in order', () => {
	assert.deepEqual(validateBroadcastJidList([BROADCAST_A, BROADCAST_B, BROADCAST_A]), [BROADCAST_A, BROADCAST_B])
	assert.equal(validateBroadcastJidList(Array.from({ length: MAX_BROADCAST_JIDS }, (_, i) => `${1000 + i}@broadcast`)).length, MAX_BROADCAST_JIDS)
})

test('L: broadcast list validation rejects empty, oversized and non-broadcast lists structurally', () => {
	structured(() => validateBroadcastJidList([]), 'broadcast-invalid-list')
	structured(() => validateBroadcastJidList('not-a-list'), 'broadcast-invalid-list')
	structured(() => validateBroadcastJidList(['120363001@g.us']), 'broadcast-invalid-list')
	structured(() => validateBroadcastJidList(['628111@s.whatsapp.net']), 'broadcast-invalid-list')
	structured(() => validateBroadcastJidList([42]), 'broadcast-invalid-list')
	structured(
		() => validateBroadcastJidList(Array.from({ length: MAX_BROADCAST_JIDS + 1 }, (_, i) => `${2000 + i}@broadcast`)),
		'broadcast-invalid-list'
	)
})

test('L: relay builds the content once (golden vector) and delivers it to every broadcast JID', async () => {
	const sender = recordingSender()
	const result = await broadcastJidList(sender, [BROADCAST_A, BROADCAST_B], { text: 'Halo dunia' })
	assert.equal(hex(result.protoBytes), fragmentHexFor('broadcast-relay-text-basic'))
	assert.deepEqual(result.delivered, [BROADCAST_A, BROADCAST_B])
	assert.deepEqual(result.failures, [])
	assert.deepEqual(
		sender.calls.map((call) => call.jid),
		[BROADCAST_A, BROADCAST_B]
	)
	assert.ok(sender.calls.every((call) => call.content.text === 'Halo dunia'))
})

test('L: a per-JID failure is reported in failures and does not stop the other JIDs', async () => {
	const sender = recordingSender(new Set([BROADCAST_A]))
	const result = await new BroadcastRelay(sender).relay([BROADCAST_A, BROADCAST_B], { text: 'Halo dunia' })
	assert.deepEqual(result.delivered, [BROADCAST_B])
	assert.equal(result.failures.length, 1)
	assert.equal(result.failures[0].jid, BROADCAST_A)
	assert.equal(result.failures[0].code, 'service/test-send-failed')
})

test('L: relay without a sender port refuses structurally, and bad content fails before any send', async () => {
	await structuredAsync(new BroadcastRelay().relay([BROADCAST_A], { text: 'Halo dunia' }), 'broadcast-no-sender')
	const sender = recordingSender()
	await structuredAsync(broadcastJidList(sender, [BROADCAST_A], { text: '' }), 'content/')
	assert.equal(sender.calls.length, 0)
})

// ---- M: normalizeAudio loudness ------------------------------------------------------

test('M: loudness parameters resolve to the recorded local defaults and enforce their ranges', () => {
	assert.deepEqual(validateAudioNormalizeParams(), { targetLufs: -16, truePeakDbtp: -1 })
	assert.deepEqual(validateAudioNormalizeParams({ targetLufs: -23, truePeakDbtp: -1.5, loudnessRangeLu: 7 }), {
		targetLufs: -23,
		truePeakDbtp: -1.5,
		loudnessRangeLu: 7
	})
	structured(() => validateAudioNormalizeParams({ targetLufs: 1 }), 'audio-normalize-invalid-params')
	structured(() => validateAudioNormalizeParams({ targetLufs: Number.NaN }), 'audio-normalize-invalid-params')
	structured(() => validateAudioNormalizeParams({ targetLufs: '-16' }), 'audio-normalize-invalid-params')
	structured(() => validateAudioNormalizeParams({ truePeakDbtp: 0.5 }), 'audio-normalize-invalid-params')
	structured(() => validateAudioNormalizeParams({ loudnessRangeLu: 0 }), 'audio-normalize-invalid-params')
})

test('M: without a processor port the normaliser refuses structurally (PARTIAL by design)', async () => {
	await structuredAsync(new AudioNormalizer().normalizeAudio(new Uint8Array([1, 2, 3])), 'audio-normalize-no-processor')
})

test('M: the processor port receives the validated parameters and its bytes are returned', async () => {
	const seen = []
	const processor = async (input) => {
		seen.push(input)
		return new Uint8Array([9, 9, 9])
	}

	const result = await normalizeAudioWith(processor, new Uint8Array([1, 2]), { targetLufs: -20 })
	assert.deepEqual([...result.audio], [9, 9, 9])
	assert.equal(result.params.targetLufs, -20)
	assert.equal(result.params.truePeakDbtp, -1)
	assert.equal(seen.length, 1)
	assert.deepEqual([...seen[0].audio], [1, 2])
	assert.equal(seen[0].params.targetLufs, -20)
})

test('M: processor failures, malformed processor output and bad audio are structured errors', async () => {
	await structuredAsync(
		normalizeAudioWith(async () => {
			throw new Error('engine exploded')
		}, new Uint8Array([1])),
		'audio-normalize-processor-failed'
	)
	await structuredAsync(normalizeAudioWith(async () => 'not-bytes', new Uint8Array([1])), 'audio-normalize-invalid-response')
	await structuredAsync(normalizeAudioWith(async () => new Uint8Array(0), new Uint8Array([1])), 'audio-normalize-invalid-response')
	await structuredAsync(normalizeAudioWith(async () => new Uint8Array([1]), new Uint8Array(0)), 'audio-normalize-invalid-audio')
	await structuredAsync(normalizeAudioWith(async () => new Uint8Array([1]), 'not-bytes'), 'audio-normalize-invalid-audio')
})

// ---- N: keep / unkeep keep-in-chat ------------------------------------------------------

test('N: keep message keys are validated at the boundary', () => {
	assert.deepEqual(validateKeepMessageKey(keyRef), keyRef)
	structured(() => validateKeepMessageKey({ chat: '', id: 'X' }), 'keep-in-chat-invalid-key')
	structured(() => validateKeepMessageKey({ chat: '628111@s.whatsapp.net' }), 'keep-in-chat-invalid-key')
	structured(() => validateKeepMessageKey({ chat: 'a@b', id: 'X', fromMe: 'yes' }), 'keep-in-chat-invalid-key')
	structured(() => validateKeepMessageKey(null), 'keep-in-chat-invalid-key')
})

test('N: without a port, keep and unkeep refuse structurally (wire shape DEFERRED)', async () => {
	await structuredAsync(new KeepInChat().keepMessage(keyRef), 'keep-in-chat-no-port')
	await structuredAsync(new KeepInChat().unkeepMessage(keyRef), 'keep-in-chat-no-port')
})

test('N: keep and unkeep reach the injected port with the validated key and flag', async () => {
	const calls = []
	const port = {
		setKept: async (input) => {
			calls.push(input)
		}
	}

	const kept = await keepInChat(port, keyRef)
	assert.equal(kept.keep, true)
	const unkept = await unkeepInChat(port, keyRef)
	assert.equal(unkept.keep, false)
	assert.deepEqual(
		calls.map((call) => call.keep),
		[true, false]
	)
	assert.deepEqual(calls[0].key, keyRef)
})

test('N: port failures are wrapped in a structured error', async () => {
	const port = {
		setKept: async () => {
			throw new Error('wire exploded')
		}
	}

	await structuredAsync(keepInChat(port, keyRef), 'keep-in-chat-port-failed')
})

// ---- O: sendLocationButtonCard -------------------------------------------------------------

const MONAS = { latitude: -6.2, longitude: 106.816666, name: 'Monas', address: 'Jakarta', footerText: 'Lokasi' }

test('O: the built pair matches the fragment golden vectors and names its deferred facet', () => {
	const built = buildLocationButtonCard(MONAS)
	assert.equal(hex(built.locationBytes), fragmentHexFor('location-card-location-basic'))
	assert.equal(hex(built.cardBytes), fragmentHexFor('location-card-card-basic'))
	assert.deepEqual(built.deferred, ['location-header-single-message'])
	assert.deepEqual(parseMessageProto(built.locationBytes).content, { location: { latitude: -6.2, longitude: 106.816666, name: 'Monas', address: 'Jakarta' } })
	const card = parseMessageProto(built.cardBytes).content.interactive
	assert.equal(card.headerTitle, 'Monas')
	assert.equal(card.bodyText, 'Jakarta')
	assert.equal(card.buttons[0].name, 'cta')
	assert.deepEqual(JSON.parse(card.buttons[0].paramsJson), { id: 'open-location' })
})

test('O: sendLocationButtonCard sends the location first, then the card', async () => {
	const sender = recordingSender()
	const built = await sendLocationButtonCard(sender, '628111@s.whatsapp.net', MONAS)
	assert.equal(sender.calls.length, 2)
	assert.ok('location' in sender.calls[0].content)
	assert.ok('interactive' in sender.calls[1].content)
	// R2 change (HB-616 addendum 1): the returned cardBytes are the actually
	// sent bytes — the secretless golden shape plus the stamped messageSecret
	// field — so they extend, not equal, the golden vector (the bare-build
	// golden equality stays pinned on buildLocationButtonCard's own test).
	assert.ok(hex(built.cardBytes).startsWith(fragmentHexFor('location-card-card-basic')))
	assert.equal(built.messageSecret?.length, 32)
})

test('O: malformed card specifications fail structurally before any send', async () => {
	structured(() => buildLocationButtonCard({ latitude: 91, longitude: 0, name: 'X' }), 'content/')
	structured(() => buildLocationButtonCard({ latitude: -6.2, longitude: 106.8 }), 'location-card-missing-text')
	structured(() => buildLocationButtonCard({ latitude: -6.2, longitude: 106.8, name: 'X', buttonId: '' }), 'location-card-invalid-spec')
	const sender = recordingSender()
	await structuredAsync(sendLocationButtonCard(sender, '', MONAS), 'invalid-request')
	assert.equal(sender.calls.length, 0)
})

// ---- P: sendViewOnceText ----------------------------------------------------------------------

test('P: view-once text v2 matches the fragment golden vector and parses back', () => {
	const built = buildViewOnceText('Sekali lihat')
	assert.equal(built.viewOnce, 'v2')
	assert.equal(hex(built.protoBytes), fragmentHexFor('viewonce-text-v2-basic'))
	const parsed = parseMessageProto(built.protoBytes)
	assert.equal(parsed.viewOnce, 'v2')
	assert.deepEqual(parsed.content, { text: 'Sekali lihat' })
	for (const version of ['v1', 'v2ext']) {
		const variant = buildViewOnceText('Sekali lihat', version)
		assert.equal(parseMessageProto(variant.protoBytes).viewOnce, version)
	}
})

test('P: sendViewOnceText delivers the built proto bytes through the proto sender port', async () => {
	const sent = []
	const sender = async (jid, bytes) => {
		sent.push({ jid, bytes })
		return { id: 'VO-1' }
	}

	const built = await sendViewOnceText(sender, '628111@s.whatsapp.net', 'Sekali lihat')
	assert.equal(sent.length, 1)
	assert.equal(sent[0].jid, '628111@s.whatsapp.net')
	assert.equal(hex(sent[0].bytes), hex(built.protoBytes))
})

test('P: empty text and unknown versions are rejected structurally', () => {
	structured(() => buildViewOnceText(''), 'view-once-text-invalid-text')
	structured(() => buildViewOnceText(42), 'view-once-text-invalid-text')
	structured(() => buildViewOnceText('halo', 'v3'), 'view-once-text-invalid-version')
})

// ---- Q: sticker reaction -------------------------------------------------------------------------

test('Q: a sticker reaction is byte-identical to the catalogued reaction shape (golden vector)', () => {
	const built = buildStickerReaction(keyRef, '👍', 1700000000000)
	assert.equal(hex(built.protoBytes), fragmentHexFor('sticker-reaction-basic'))
	const parsed = parseMessageProto(built.protoBytes)
	assert.deepEqual(parsed.content, { reaction: { key: keyRef, text: '👍', senderTimestampMs: 1700000000000 } })
})

test('Q: sendStickerReaction delivers the reaction content through a sender port', async () => {
	const sender = recordingSender()
	await sendStickerReaction(sender, '628111@s.whatsapp.net', keyRef, '🔥')
	assert.equal(sender.calls.length, 1)
	assert.equal(sender.calls[0].content.reaction.text, '🔥')
	assert.deepEqual(sender.calls[0].content.reaction.key, keyRef)
})

test('Q: malformed sticker reactions are rejected structurally', () => {
	structured(() => buildStickerReaction(keyRef, ''), 'sticker-reaction-invalid-text')
	structured(() => buildStickerReaction({ chat: '', id: '' }, '👍'), 'content/')
	structured(() => buildStickerReaction(null, '👍'), 'sticker-reaction-invalid-key')
	structured(() => buildStickerReaction(keyRef, '👍', -5), 'sticker-reaction-invalid-timestamp')
})

// ---- minors: footerAudio and product-header (DEFERRED) ----------------------------------------------

test('minors: footerAudio and product-header refuse structurally with their recorded reasons', () => {
	structured(() => buildFooterAudio({ audio: {} }), 'footer-audio-unrecorded')
	structured(() => buildProductHeader({ productId: 'P1', title: 'Kopi' }), 'product-header-unrecorded')
	assert.ok(fragmentText.includes('footerAudio'), 'fragment records the footerAudio deferral')
	assert.ok(fragmentText.includes('product-header'), 'fragment records the product-header deferral')
})
