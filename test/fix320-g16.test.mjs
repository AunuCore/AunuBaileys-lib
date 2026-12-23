// fix320-g16.test.mjs — batch 3.0.20 group G16 (misc part 3)
// regressions: URL scheme/userinfo/port gates on ad-reply and
// rich-menu locators, ghost rich-menu send targets, WA version
// components past uint32 poisoning the monotonic memory, pkmsg
// key ids past MAX_KEY_ID passing the decode mirror, leading-zero
// ghost spellings across identity/groups/signal addressing, Opus
// packet duration and OGG stream-shape validation, WebP
// container structure, a malformed first media_conn child
// shadowing a valid second, stale-generation retry-receipt and
// encrypt paths, non-boolean stored fromMe, identity-map answers
// reaching mentions unvalidated, empty-chunk version bodies,
// non-canonical base64 at the auth/creds boundary, blank group
// description merges, view-once candidate shadowing, malformed
// content-length headers, and session-record key discipline.
// Fully offline: fake ports and in-memory stores only.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { BUNDLED_WA_VERSION, fetchLatestWaWebVersion } from '../dist/esm/client/wa-version.js'
import { IdentityMap } from '../dist/esm/identity/identity.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { normalizeKeyMaterial } from '../dist/esm/kernel/session/creds.js'
import { buildOutgoing, reconcileMentions } from '../dist/esm/services/content.js'
import { buildExternalAdReplyContext } from '../dist/esm/services/external-ad-reply.js'
import { GroupsService, parseGroupNode } from '../dist/esm/services/groups.js'
import { participantIdOf } from '../dist/esm/services/iq.js'
import { MediaService } from '../dist/esm/services/media.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { parseOggOpusPackets, repacketizeOggOpusToCode3 } from '../dist/esm/services/ogg-opus.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { RichMenuBuilder, buildRichMenu, sendRichMenu } from '../dist/esm/services/rich-menu.js'
import {
	readStickerExifFromWebP,
	webpCanvasSize,
	writeStickerExifToWebP
} from '../dist/esm/services/sticker-exif.js'
import { createVersionStore } from '../dist/esm/services/version-store.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'
import { EngineSignalProvider, InMemorySignalStore, parsePeerId } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

const hasCode = (code) => (err) => err && err.code === code
const tick = () => new Promise((resolve) => setTimeout(resolve, 40))
const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363333@g.us'
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

// ---- HB-878 addendum 13: external-ad-reply + rich-menu URL gates ---------------

test('HB-878 add. 13: ad-reply and rich-menu locators refuse non-http schemes, userinfo and non-default ports', () => {
	for (const bad of [
		'javascript:alert(1)',
		'data:text/plain;base64,SGVsbG8=',
		'file:///etc/passwd',
		'ftp://example.com/x',
		'https://user:pass@example.com/x',
		'https://user@example.com/x',
		'https://example.com:8443/x',
		'not a url'
	]) {
		assert.throws(() => buildExternalAdReplyContext({ sourceUrl: bad }), hasCode('content/invalid-external-ad-reply'), bad)
		assert.throws(() => buildExternalAdReplyContext({ thumbnailUrl: bad }), hasCode('content/invalid-external-ad-reply'), bad)
	}

	const ok = buildExternalAdReplyContext({ sourceUrl: 'https://example.com/x', thumbnailUrl: 'https://example.com:443/t.png' })
	assert.equal(ok.contextInfo.externalAdReply.sourceUrl, 'https://example.com/x')

	const spec = (footerUrl, imageUrl) => ({
		...(imageUrl !== undefined ? { header: { imageUrl } } : {}),
		body: { title: 'Menu', buttons: ['One'] },
		...(footerUrl !== undefined ? { footer: { text: 'Foot', url: footerUrl } } : {})
	})
	for (const bad of ['ftp://example.com/x', 'https://user:pass@example.com/x', 'https://example.com:8443/x']) {
		assert.throws(() => buildRichMenu(spec(bad)), hasCode('content/rich-menu-invalid-spec'), bad)
		assert.throws(() => buildRichMenu(spec(undefined, bad)), hasCode('content/rich-menu-invalid-spec'), bad)
	}

	assert.ok(buildRichMenu(spec('https://example.com/x', 'https://example.com/i.png')).protoBytes.length > 0)
})

// ---- HB-953 addendum 4: rich-menu send targets ---------------------------------

test('HB-953 add. 4: rich-menu sends refuse ghost-domain, broadcast and non-digit targets', async () => {
	const sent = []
	const sender = {
		send: async (jid, content) => {
			sent.push({ jid, content }) // fix2025: void ack; a string ack is a refused primitive ack (builder arm fix1964)
		}
	}
	const spec = { body: { title: 'Menu', buttons: ['One'] } }
	for (const bad of ['status@broadcast', '999@evil.example', 'abc@s.whatsapp.net', '@newsletter', 'no-at', '']) {
		await assert.rejects(() => sendRichMenu(sender, bad, spec), hasCode('content/rich-menu-invalid-spec'), bad)
		await assert.rejects(() => new RichMenuBuilder(sender).setBody(spec.body).send(bad), hasCode('content/rich-menu-invalid-spec'), bad)
	}

	assert.equal(sent.length, 0)
	await sendRichMenu(sender, PEER, spec)
	await new RichMenuBuilder(sender).setBody(spec.body).send(GROUP)
	assert.deepEqual(sent.map((entry) => entry.jid), [PEER, GROUP])
})

// ---- HB-1012 addendum 3: version components past uint32 ------------------------

test('HB-1012 add. 3: a version component past uint32 is never latest and never persisted', async () => {
	const fetchWith = (body) => async () => ({ ok: true, status: 200, text: async () => body })
	const poisoned = await fetchLatestWaWebVersion({ fetchImpl: fetchWith('{"client_revision":5000000000}') })
	assert.equal(poisoned.isLatest, false)
	assert.deepEqual(poisoned.version, [...BUNDLED_WA_VERSION])

	const fresh = await fetchLatestWaWebVersion({ fetchImpl: fetchWith('{"client_revision":1059999999}') })
	assert.equal(fresh.isLatest, true)
	assert.deepEqual(fresh.version, [2, 3000, 1059999999])

	// A poisoned fetch answer is a contract breach, not a version.
	let text
	const storage = {
		read: async () => text,
		write: async (value) => {
			text = value
		}
	}
	const rejecting = createVersionStore({ storage, fetchLatest: async () => [2, 3000, 5000000000] })
	await assert.rejects(() => rejecting.resolve(), hasCode('runtime/version-invalid'))
	assert.equal(text, undefined)

	// A poisoned memory no longer wedges the store: the sane
	// fetch wins instead of losing to the stored poison forever.
	text = JSON.stringify({ version: [2, 3000, 5000000000] })
	const healing = createVersionStore({ storage, fetchLatest: async () => [2, 3000, 1059999999] })
	assert.deepEqual(await healing.resolve(), [2, 3000, 1059999999])
	assert.deepEqual(JSON.parse(text).version, [2, 3000, 1059999999])

	// The reconnect factory never receives the poisoned version.
	const seen = []
	const manager = createReconnectManager({
		connect: (info) => {
			seen.push(info)
			throw new Error('factory fails')
		},
		versionProvider: async () => [2, 3000, 5000000000],
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
		maxAttempts: 3
	})
	const started = manager.start()
	await tick()
	await tick()
	await manager.dispose()
	await started.catch(() => {})
	assert.ok(seen.length >= 1)
	assert.ok(seen.every((info) => info.version === undefined))
})

// ---- HB-764 addendum 2: empty-chunk version bodies -----------------------------

test('HB-764 add. 2: an endless empty-chunk version body reads as unreadable, not as a hang', async () => {
	const bodyWithEmpties = (empties) => {
		let reads = 0
		return {
			ok: true,
			status: 200,
			body: {
				getReader: () => ({
					// A microtask-resolving thenable: the empty chunks
					// arrive as a microtask chain (the starvation shape),
					// without native-promise adoption overhead per chunk.
					read: () => {
						reads += 1
						const chunk =
							reads <= empties
								? { done: false, value: new Uint8Array(0) }
								: reads === empties + 1
									? { done: false, value: new TextEncoder().encode('{"client_revision":1059999999}') }
									: { done: true, value: undefined }
						return {
							then: (onFulfilled) => {
								onFulfilled(chunk)
							}
						}
					},
					cancel: async () => {},
					releaseLock: () => {}
				})
			},
			text: async () => '{"client_revision":1059999999}'
		}
	}
	const flooded = await fetchLatestWaWebVersion({ fetchImpl: async () => bodyWithEmpties(5000), timeoutMs: 5000 })
	assert.equal(flooded.isLatest, false)

	const trickle = await fetchLatestWaWebVersion({ fetchImpl: async () => bodyWithEmpties(3), timeoutMs: 5000 })
	assert.equal(trickle.isLatest, true)
	assert.deepEqual(trickle.version, [2, 3000, 1059999999])
})

// ---- signal pair helpers --------------------------------------------------------

const readProtoFields = (buf) => {
	const out = []
	let cursor = 0
	const readVarint = () => {
		let result = 0n
		let shift = 0n
		for (;;) {
			const byte = buf[cursor]
			cursor += 1
			result |= BigInt(byte & 0x7f) << shift
			if (!(byte & 0x80)) {
				return result
			}

			shift += 7n
		}
	}
	while (cursor < buf.length) {
		const tag = readVarint()
		const field = Number(tag >> 3n)
		const wire = Number(tag & 7n)
		if (wire === 0) {
			out.push({ field, wire, value: readVarint() })
		} else {
			const length = Number(readVarint())
			out.push({ field, wire, bytes: buf.subarray(cursor, cursor + length) })
			cursor += length
		}
	}

	return out
}
const encodeVarint = (value) => {
	const out = []
	let rest = BigInt(value)
	while (rest > 0x7fn) {
		out.push(Number(rest & 0x7fn) | 0x80)
		rest >>= 7n
	}

	out.push(Number(rest))
	return out
}
const buildProto = (fields) => {
	const out = []
	for (const entry of fields) {
		out.push(...encodeVarint(entry.field * 8 + entry.wire))
		if (entry.wire === 0) {
			out.push(...encodeVarint(entry.value))
		} else {
			out.push(...encodeVarint(entry.bytes.length), ...entry.bytes)
		}
	}

	return new Uint8Array(out)
}
const signalPair = async () => {
	const sa = new InMemorySignalStore()
	const sb = new InMemorySignalStore()
	const a = new EngineSignalProvider(sa)
	const b = new EngineSignalProvider(sb)
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('628222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	const enc = async (provider, peer, text) => provider.encryptForPeer(peer, new TextEncoder().encode(text))
	const dec = async (provider, peer, message) =>
		new TextDecoder().decode(await provider.decryptFromPeer(peer, message.kind, message.body))
	return { a, b, sa, sb, enc, dec }
}
const establishedPair = async () => {
	const pair = await signalPair()
	await pair.dec(pair.b, '628111', await pair.enc(pair.a, '628222', 'm0'))
	await pair.dec(pair.a, '628222', await pair.enc(pair.b, '628111', 'r0'))
	await pair.dec(pair.b, '628111', await pair.enc(pair.a, '628222', 'm1'))
	return pair
}

// HB-625 addendum 19: mutated records inject through a
// loadSession override on a fresh provider.
const providerWithRecord = (sb, text) => {
	const wrapped = Object.create(sb)
	wrapped.loadSession = async (address) => (address === '628111.0' ? text : sb.loadSession(address))
	return new EngineSignalProvider(wrapped)
}

// ---- HB-609 addendum 54: pkmsg key ids past MAX_KEY_ID --------------------------

test('HB-609 add. 54: pkmsg field 1/6 past MAX_KEY_ID are invalid-ciphertext, not missing-key', async () => {
	// One pair serves every rejection: the mirror refuses the
	// over-range ids before the engine touches session state, and
	// the legal-but-unowned id fails its pre-key lookup without
	// consuming anything.
	const { a, b, enc, dec } = await signalPair()
	const message = await enc(a, '628222', 'hello')
	assert.equal(message.kind, 'pkmsg')
	const fields = readProtoFields(message.body.subarray(1))
	const mutated = (field, value) =>
		new Uint8Array([message.body[0], ...buildProto(fields.map((entry) => (entry.field === field ? { ...entry, value } : entry)))])

	for (const [field, value] of [
		[1, 2147483648n],
		[6, 2147483648n],
		[1, 4294967295n],
		[6, 18446744073709551615n]
	]) {
		await assert.rejects(
			() => dec(b, '628111', { kind: 'pkmsg', body: mutated(field, value) }),
			hasCode('signal/invalid-ciphertext'),
			`field ${field}`
		)
	}

	// A legal but unowned pre-key id keeps the missing-pre-key class.
	await assert.rejects(() => dec(b, '628111', { kind: 'pkmsg', body: mutated(1, 999999n) }), hasCode('signal/missing-pre-key'))

	// Control: the genuine pkmsg decrypts on a fresh pair.
	const clean = await signalPair()
	assert.equal(await clean.dec(clean.b, '628111', await clean.enc(clean.a, '628222', 'hello')), 'hello')
})

// ---- HB-1027 addendum 2: IdentityMap leading-zero user parts --------------------

test('HB-1027 add. 2: IdentityMap refuses leading-zero user parts instead of keying ghosts', () => {
	const map = new IdentityMap()
	assert.throws(() => map.linkAltClaim('628111@s.whatsapp.net', '00123@lid'), hasCode('identity/invalid-link'))
	assert.throws(() => map.link('00628111@s.whatsapp.net', '628123@lid'), hasCode('identity/invalid-link'))
	assert.equal(map.size, 0)

	map.link('628111@s.whatsapp.net', '628123@lid')
	assert.equal(map.lidFor('628111@s.whatsapp.net'), '628123@lid')
	assert.equal(map.pnFor('628123@lid'), '628111@s.whatsapp.net')
})

// ---- HB-1027 addendum 4: parsePeerId leading-zero names -------------------------

test('HB-1027 add. 4: a leading-zero numeric peer name addresses the canonical session slot', async () => {
	assert.equal(parsePeerId('00628222.1').address, '628222.1')
	assert.equal(parsePeerId('628222.1').address, '628222.1')
	assert.equal(parsePeerId('00628222').address, '628222.0')

	const { a, b, enc, dec } = await signalPair()
	const first = await enc(a, '628222', 'm0')
	await dec(b, '00628111', first)
	// The session built under the ghost spelling answers the
	// canonical encrypt instead of reporting no session.
	const reply = await enc(b, '628111', 'r0')
	assert.equal(await dec(a, '628222', reply), 'r0')
})

// ---- HB-636 addendum 21: session map key canonical spelling ---------------------

test('HB-636 add. 21: a non-canonical session map key takes the corrupt-session diagnosis', async () => {
	const { a, b, sb, enc, dec } = await establishedPair()
	const message = await enc(a, '628222', 'm2')
	const original = await sb.loadSession('628111.0')

	const padded = JSON.parse(original)
	padded._sessions = Object.fromEntries(
		Object.entries(padded._sessions).map(([key, entry]) => [`${key}=`, entry])
	)
	await assert.rejects(() => dec(providerWithRecord(sb, JSON.stringify(padded)), '628111', message), hasCode('signal/corrupt-session'))

	const spaced = JSON.parse(original)
	spaced._sessions = Object.fromEntries(
		Object.entries(spaced._sessions).map(([key, entry]) => [`${key.slice(0, 10)} ${key.slice(10)}`, entry])
	)
	await assert.rejects(() => dec(providerWithRecord(sb, JSON.stringify(spaced)), '628111', message), hasCode('signal/corrupt-session'))

	await sb.saveSession('628111.0', original)
	assert.equal(await dec(b, '628111', message), 'm2')
})

// ---- HB-636 addendum 23: ephemeral pair consistency in the shape guard -----------

test('HB-636 add. 23: a flipped ephemeral private key is corrupt-session at load, not a dead ratchet', async () => {
	const { a, b, sb, enc, dec } = await establishedPair()
	const message = await enc(a, '628222', 'm2')
	const original = await sb.loadSession('628111.0')

	const flipped = JSON.parse(original)
	for (const entry of Object.values(flipped._sessions)) {
		const privKey = Buffer.from(entry.currentRatchet.ephemeralKeyPair.privKey, 'base64')
		privKey[10] ^= 0xff
		entry.currentRatchet.ephemeralKeyPair.privKey = privKey.toString('base64')
	}

	await assert.rejects(() => dec(providerWithRecord(sb, JSON.stringify(flipped)), '628111', message), hasCode('signal/corrupt-session'))

	await sb.saveSession('628111.0', original)
	assert.equal(await dec(b, '628111', message), 'm2')
})

// ---- HB-636 addendum 22: canonical base64 at the auth/creds boundary ------------

test('HB-636 add. 22: non-canonical base64 is refused at the creds and auth-state boundaries', async () => {
	const canonical = Buffer.alloc(32, 0).toString('base64')
	const paddingVariant = `${canonical.slice(0, -2)}B=`
	assert.ok(Buffer.from(paddingVariant, 'base64').equals(Buffer.alloc(32, 0)))
	for (const bad of [paddingVariant, `${canonical.slice(0, 10)} ${canonical.slice(10)}`, ` ${canonical}`]) {
		assert.throws(() => normalizeKeyMaterial(bad, 32, 'testKey'), hasCode('session/bad-key-material'))
	}

	assert.equal(normalizeKeyMaterial(canonical, 32, 'testKey').length, 32)

	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const [record] = await provider.generatePreKeys(1, 1)
	const store = new MemoryAuthKeyValueStore()
	const adapter = makeAuthStateFromStore(store)
	await adapter.signalStore.savePreKey(record)
	assert.ok(await adapter.signalStore.loadPreKey(1))

	const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
	const padVariant = (encoded) => {
		// 32 bytes encode to 43 chars + '='; the last char's
		// low two bits are padding, so flipping one respells
		// the same bytes non-canonically.
		const index = alphabet.indexOf(encoded[42])
		return `${encoded.slice(0, 42)}${alphabet[index ^ 1]}=`
	}
	const keys = await store.list('')
	let tampered = false
	for (const key of keys) {
		const raw = await store.get(key)
		if (typeof raw !== 'string') {
			continue
		}

		let parsed
		try {
			parsed = JSON.parse(raw)
		} catch {
			continue
		}

		if (typeof parsed?.private !== 'string' || parsed.private.length !== 44) {
			continue
		}

		const variant = padVariant(parsed.private)
		assert.ok(Buffer.from(variant, 'base64').equals(Buffer.from(parsed.private, 'base64')))
		assert.notEqual(variant, parsed.private)
		await store.set(key, JSON.stringify({ ...parsed, private: variant }))
		tampered = true
	}

	assert.ok(tampered, 'the stored pre-key record was located and respelled')
	await assert.rejects(() => adapter.signalStore.loadPreKey(1), hasCode('auth-state/corrupt-record'))
})

// ---- HB-849 addendum 6: group/participant ghost spellings ------------------------

test('HB-849 add. 6: leading-zero, device-suffixed and non-digit group and participant spellings name nobody', async () => {
	assert.throws(() => parseGroupNode(node('group', { id: '00123@g.us', subject: 'S' }, [])), hasCode('groups/invalid-response'))
	assert.throws(() => parseGroupNode(node('group', { id: '123:5@g.us', subject: 'S' }, [])), hasCode('groups/invalid-response'))
	assert.throws(() => parseGroupNode(node('group', { id: 'abc@g.us', subject: 'S' }, [])), hasCode('groups/invalid-response'))

	const meta = parseGroupNode(
		node('group', { id: '120363000000000002', subject: 'S', creator: '00628111@s.whatsapp.net' }, [
			node('participant', { jid: '00628111@s.whatsapp.net' }),
			node('participant', { jid: '628333:5@s.whatsapp.net' }),
			node('participant', { jid: '00123@lid' }),
			node('participant', { jid: PEER })
		])
	)
	assert.deepEqual(meta.participants, [{ id: '628333@s.whatsapp.net' }, { id: PEER }])
	assert.equal(meta.owner, undefined)

	assert.equal(participantIdOf(node('participant', { jid: '00628111@s.whatsapp.net', lid: '628123@lid' })), '628123@lid')
	assert.equal(participantIdOf(node('participant', { phone_number: '00628111' })), undefined)

	// The ghost spelling never reaches the wire or the cache.
	const queries = []
	const port = {
		query: async (sent) => {
			queries.push(sent)
			return node('iq', { type: 'result' }, [node('group', { id: '123@g.us', subject: 'S' }, [])])
		},
		sendNode: () => {},
		onNode: () => () => {}
	}
	const groups = new GroupsService(port, new TypedBus())
	await assert.rejects(() => groups.getGroupMetadata('00123@g.us'), hasCode('service/invalid-request'))
	assert.equal(queries.length, 0)
	assert.equal((await groups.getGroupMetadata('123@g.us')).id, '123@g.us')
	assert.equal((await groups.getGroupMetadata('123')).id, '123@g.us')
	assert.equal(queries.length, 1)
	groups.dispose()
})

// ---- HB-912 addendum 5: blank description merge ----------------------------------

test('HB-912 add. 5: a blank description update does not overwrite the cached description', async () => {
	const bus = new TypedBus()
	const port = {
		query: async () =>
			node('iq', { type: 'result' }, [
				node('group', { id: GROUP, subject: 'Asli' }, [
					node('description', { id: 'desc-1' }, [node('body', {}, 'Deskripsi')])
				])
			]),
		sendNode: () => {},
		onNode: () => () => {}
	}
	const groups = new GroupsService(port, bus)
	assert.equal((await groups.getGroupMetadata(GROUP)).description, 'Deskripsi')
	bus.emit('groups.update', { groups: [{ id: GROUP, description: '   ' }] })
	assert.equal((await groups.getGroupMetadata(GROUP)).description, 'Deskripsi')
	bus.emit('groups.update', { groups: [{ id: GROUP, description: 'Baru' }] })
	assert.equal((await groups.getGroupMetadata(GROUP)).description, 'Baru')
	groups.dispose()
})

// ---- OGG/Opus helpers --------------------------------------------------------------

const OGG_FIXTURE_CRC_TABLE = (() => {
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

const oggPage = (serial, sequence, packet, headerType = 0, granule = 0) => {
	const segments = []
	let remaining = packet.length
	while (remaining >= 255) {
		segments.push(255)
		remaining -= 255
	}

	segments.push(remaining)
	const page = new Uint8Array(27 + segments.length + packet.length)
	page.set([0x4f, 0x67, 0x67, 0x53], 0)
	page[5] = headerType
	const view = new DataView(page.buffer)
	// HB-801 addendum 5 fixture amendment: the granule is
	// the sample position of the last packet the page
	// completes — header pages carry 0 and an audio page
	// must advance past the previous completing page, so
	// the fixture stamps real granules instead of zeros.
	view.setBigUint64(6, BigInt(granule), true)
	view.setUint32(14, serial, true)
	view.setUint32(18, sequence, true)
	page[26] = segments.length
	page.set(segments, 27)
	page.set(packet, 27 + segments.length)
	// CRC stamped: the parser verifies it since HB-801 addendum 4.
	let crc = 0
	for (let i = 0; i < page.length; i++) {
		crc = (((crc << 8) >>> 0) ^ OGG_FIXTURE_CRC_TABLE[((crc >>> 24) & 0xff) ^ page[i]]) >>> 0
	}

	view.setUint32(22, crc >>> 0, true)
	return page
}
const opusHead = () => {
	const head = new Uint8Array(19)
	head.set(new TextEncoder().encode('OpusHead'), 0)
	head[8] = 1
	head[9] = 1
	return head
}
const opusTags = () => {
	const tags = new Uint8Array(16)
	tags.set(new TextEncoder().encode('OpusTags'), 0)
	return tags
}
const code0Packet = (config, dataLength = 4) => {
	const packet = new Uint8Array(1 + dataLength)
	packet[0] = (config << 3) & 0xff
	packet.fill(0x61, 1)
	return packet
}
const oggStream = (packets, serial = 7) => {
	// BOS first, EOS last: a well-formed stream shape (HB-801 addendum 4).
	// Audio pages carry the cumulative sample position of
	// the packet they complete (HB-801 addendum 5).
	const samplesOf = (packet) => {
		const config = (packet[0] >> 3) & 0x1f
		const ms = config < 12 ? [10, 20, 40, 60][config % 4] : config < 16 ? (config % 2 === 0 ? 10 : 20) : [2.5, 5, 10, 20][config % 4]
		return Math.round(ms * 48)
	}
	let granule = 0
	const pages = packets.map((packet, index) => {
		if (index >= 2) {
			granule += samplesOf(packet)
		}

		return oggPage(serial, index, packet, (index === 0 ? 0x02 : 0) | (index === packets.length - 1 ? 0x04 : 0), index >= 2 ? granule : 0)
	})
	const total = pages.reduce((sum, page) => sum + page.length, 0)
	const out = new Uint8Array(total)
	let offset = 0
	for (const page of pages) {
		out.set(page, offset)
		offset += page.length
	}

	return out
}
const audioPacketsOf = (stream) => parseOggOpusPackets(stream).packets.slice(2)
const code3FrameCount = (packet) => packet[1] & 0x3f

// ---- HB-801 addendum 2: code-3 packet duration cap ---------------------------------

test('HB-801 add. 2: regrouped code-3 packets never exceed the 120 ms Opus packet bound', () => {
	// 3 x 60 ms (config 3) at the default 3 frames/packet used
	// to group into one 180 ms packet.
	const sixtyMs = oggStream([opusHead(), opusTags(), code0Packet(3), code0Packet(3), code0Packet(3)])
	const regrouped = audioPacketsOf(repacketizeOggOpusToCode3(sixtyMs))
	assert.deepEqual(regrouped.map(code3FrameCount), [2, 1])

	// 48 x 20 ms (config 1) at 48 frames/packet used to group
	// into one 960 ms packet; six 20 ms frames fill 120 ms.
	const twentyMs = oggStream([opusHead(), opusTags(), ...Array.from({ length: 48 }, () => code0Packet(1))])
	const regrouped48 = audioPacketsOf(repacketizeOggOpusToCode3(twentyMs, 48))
	assert.deepEqual(regrouped48.map(code3FrameCount), [6, 6, 6, 6, 6, 6, 6, 6])

	// Control: 3 x 20 ms stays one 60 ms packet.
	const control = oggStream([opusHead(), opusTags(), code0Packet(1), code0Packet(1), code0Packet(1)])
	assert.deepEqual(audioPacketsOf(repacketizeOggOpusToCode3(control)).map(code3FrameCount), [3])
})

// ---- HB-801 addendum 3: OGG stream shape validation --------------------------------

test('HB-801 add. 3: non-OpusTags, multi-serial and truncated OGG streams stay untouched', () => {
	// The second packet is audio, not OpusTags: it must not be
	// dropped and relabelled as the tags page.
	const noTags = oggStream([opusHead(), code0Packet(1), code0Packet(1), code0Packet(1)])
	assert.deepEqual(repacketizeOggOpusToCode3(noTags), noTags)

	// A multiplexed stream (serial changes mid-stream) is not
	// one stream to regroup.
	const head = oggPage(7, 0, opusHead(), 0x02)
	const tags = oggPage(9, 1, opusTags())
	const audio = oggPage(7, 2, code0Packet(1))
	const muxed = new Uint8Array(head.length + tags.length + audio.length)
	muxed.set(head, 0)
	muxed.set(tags, head.length)
	muxed.set(audio, head.length + tags.length)
	assert.equal(parseOggOpusPackets(muxed).complete, false)
	assert.deepEqual(repacketizeOggOpusToCode3(muxed), muxed)

	// A truncated segment table fabricates no ghost packets.
	const whole = oggStream([opusHead(), opusTags(), code0Packet(1)])
	const truncated = whole.subarray(0, whole.length - 3)
	const parsed = parseOggOpusPackets(truncated)
	assert.equal(parsed.complete, false)
	assert.equal(parsed.packets.length, 2)
	assert.deepEqual(repacketizeOggOpusToCode3(truncated), truncated)

	// Control: the well-formed stream regroups.
	const regrouped = repacketizeOggOpusToCode3(whole)
	assert.notDeepEqual(regrouped, whole)
	assert.equal(parseOggOpusPackets(regrouped).complete, true)
})

// ---- HB-1037: WebP container structure ----------------------------------------------

const webpChunk = (fourCC, data) => {
	const chunk = new Uint8Array(8 + data.length + (data.length % 2))
	chunk.set(new TextEncoder().encode(fourCC), 0)
	new DataView(chunk.buffer).setUint32(4, data.length, true)
	chunk.set(data, 8)
	return chunk
}
const webpFile = (chunks, riffSizeOverride) => {
	const bodyLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
	const out = new Uint8Array(12 + bodyLength)
	out.set(new TextEncoder().encode('RIFF'), 0)
	new DataView(out.buffer).setUint32(4, riffSizeOverride ?? 4 + bodyLength, true)
	out.set(new TextEncoder().encode('WEBP'), 8)
	let offset = 12
	for (const chunk of chunks) {
		out.set(chunk, offset)
		offset += chunk.length
	}

	return out
}
const vp8lData = (width, height) => {
	const data = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, (width - 1) | ((height - 1) << 14), true)
	return data
}
const vp8xData = (width, height, flags = 0) => {
	const data = new Uint8Array(10)
	data[0] = flags
	data[4] = (width - 1) & 0xff
	data[5] = ((width - 1) >> 8) & 0xff
	data[6] = ((width - 1) >> 16) & 0xff
	data[7] = (height - 1) & 0xff
	data[8] = ((height - 1) >> 8) & 0xff
	data[9] = ((height - 1) >> 16) & 0xff
	return data
}

test('HB-1037: RIFF size, duplicate VP8X/EXIF, canvas mismatch and trailing bytes are refused', () => {
	const image = webpChunk('VP8L', vp8lData(100, 197))
	const good = webpFile([image])
	assert.deepEqual(webpCanvasSize(good), { width: 100, height: 197 })
	const stamped = writeStickerExifToWebP(good, { packId: 'pack-1' })
	assert.equal(readStickerExifFromWebP(stamped)?.packId, 'pack-1')

	// D-T1: a RIFF size of 4 declares no chunks at all.
	const riffLiar = webpFile([webpChunk('VP8X', vp8xData(10, 10)), image], 4)
	assert.equal(webpCanvasSize(riffLiar), undefined)
	assert.throws(() => writeStickerExifToWebP(riffLiar, { packId: 'p' }), hasCode('service/invalid-request'))

	// D-T2: two VP8X headers name no single canvas.
	const duplicateVp8x = webpFile([webpChunk('VP8X', vp8xData(100, 197)), webpChunk('VP8X', vp8xData(100, 197)), image])
	assert.equal(webpCanvasSize(duplicateVp8x), undefined)
	assert.throws(() => writeStickerExifToWebP(duplicateVp8x, { packId: 'p' }), hasCode('service/invalid-request'))

	// D-T3: the VP8X canvas contradicts the image chunk.
	const mismatch = webpFile([webpChunk('VP8X', vp8xData(999, 888)), image])
	assert.equal(webpCanvasSize(mismatch), undefined)
	assert.throws(() => writeStickerExifToWebP(mismatch, { packId: 'p' }), hasCode('service/invalid-request'))

	// D-T4: trailing bytes past the last chunk are not dropped silently.
	const trailing = webpFile([image, new Uint8Array([1, 2, 3, 4, 5])])
	assert.throws(() => writeStickerExifToWebP(trailing, { packId: 'p' }), hasCode('service/invalid-request'))

	// D-T5: two EXIF chunks name no single document.
	const exifA = webpChunk('EXIF', new Uint8Array([1, 2, 3, 4]))
	const withTwoExif = webpFile([webpChunk('VP8X', vp8xData(100, 197, 0x08)), image, exifA, exifA])
	assert.equal(readStickerExifFromWebP(withTwoExif), undefined)
	assert.throws(() => writeStickerExifToWebP(withTwoExif, { packId: 'p' }), hasCode('service/invalid-request'))
})

// ---- HB-609 addendum 55: malformed first media_conn child ---------------------------

test('HB-609 add. 55: a malformed first media_conn child does not shadow a valid second', async () => {
	const connNode = (attrs, hosts) => node('media_conn', attrs, hosts.map((hostname) => node('host', { hostname })))
	const portWith = (children) => ({
		query: async () => node('iq', { type: 'result' }, children),
		sendNode: () => {},
		onNode: () => () => {},
		state: () => 'registered',
		creds: () => ({ me: { id: SELF } })
	})

	const noAuthFirst = new MediaService(portWith([connNode({ ttl: '3600' }, ['up.example.test']), connNode({ auth: 'AUTH2', ttl: '3600' }, ['up2.example.test'])]), undefined, {})
	const info = await noAuthFirst.refreshMediaConn(true)
	assert.equal(info.auth, 'AUTH2')
	assert.deepEqual(info.hosts.map((host) => host.hostname), ['up2.example.test'])

	const noHostFirst = new MediaService(portWith([connNode({ auth: 'AUTH1', ttl: '3600' }, []), connNode({ auth: 'AUTH2', ttl: '3600' }, ['up2.example.test'])]), undefined, {})
	assert.equal((await noHostFirst.refreshMediaConn(true)).auth, 'AUTH2')

	const allBad = new MediaService(portWith([connNode({ ttl: '3600' }, [])]), undefined, {})
	await assert.rejects(() => allBad.refreshMediaConn(true), hasCode('service/invalid-response'))

	const clean = new MediaService(portWith([connNode({ auth: 'AUTH', ttl: '3600' }, ['up.example.test'])]), undefined, {})
	assert.equal((await clean.refreshMediaConn(true)).auth, 'AUTH')
})

// ---- HB-877 addendum 11: content-length header grammar ------------------------------

test('HB-877 add. 11: malformed content-length headers read as unreported, not as a total', async () => {
	const blob = new Uint8Array(24).fill(7)
	const digest = new Uint8Array(createHash('sha256').update(blob).digest())
	const downloadWith = async (lengthHeader) => {
		const fetch = async () => ({
			ok: true,
			status: 200,
			json: async () => ({}),
			arrayBuffer: async () => blob.buffer.slice(0),
			headers: { get: (name) => (name === 'content-length' ? lengthHeader : null) }
		})
		const media = new MediaService(
			{
				query: async () => node('iq', { type: 'result' }, []),
				sendNode: () => {},
				onNode: () => () => {},
				state: () => 'registered',
				creds: () => ({ me: { id: SELF } })
			},
			undefined,
			{ fetch }
		)
		return media.downloadMedia({ url: 'https://mmg.whatsapp.net/v/x', mediaType: 'image', fileSha256: digest, fileEncSha256: digest })
	}

	// '' used to parse as total 0, so every body "exceeded" it;
	// '0x10' and '1.6e1' used to parse as 16 and fail the same way.
	for (const bad of ['', '  ', '0x10', '1.6e1', '-1', '24.0']) {
		assert.deepEqual([...(await downloadWith(bad))], [...blob], JSON.stringify(bad))
	}

	assert.deepEqual([...(await downloadWith('24'))], [...blob])
	assert.deepEqual([...(await downloadWith(null))], [...blob])
})

// ---- messages harness ------------------------------------------------------------------

const makeMessages = ({ signalOver = {}, storeOver = {}, identityOver = {} } = {}) => {
	const bus = new TypedBus()
	const handlers = {}
	const sent = []
	const upserts = []
	const calls = { encrypt: [], bundle: [], reset: [], decrypt: 0 }
	const plain = buildOutgoing({ text: 'hello' }).protoBytes
	const signal = {
		encryptForPeer: async (peerId) => {
			calls.encrypt.push(peerId)
			return { kind: 'msg', body: new Uint8Array([1]) }
		},
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 1 }),
		processPeerBundle: async (peerId) => {
			calls.bundle.push(peerId)
		},
		decryptFromPeer: async () => {
			calls.decrypt += 1
			return plain
		},
		decryptFromGroup: async () => {
			calls.decrypt += 1
			return plain
		},
		processGroupDistribution: async () => {},
		resetPeer: async (peerId) => {
			calls.reset.push(peerId)
		},
		ownPreKeyBundle: async () => undefined,
		identityKeyPair: async () => undefined,
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined,
		...signalOver
	}
	const store = {
		upsert: async (chatId, message) => {
			upserts.push({ chatId, message })
		},
		get: async () => undefined,
		getInbound: async () => undefined,
		...storeOver
	}
	const port = {
		onNode: (tag, fn) => {
			handlers[tag] = fn
			return () => {}
		},
		creds: () => ({ me: { id: SELF } }),
		sendNode: async (sentNode) => {
			sent.push(sentNode)
		},
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false, ...identityOver },
		signal
	}
	const svc = new MessagesService(port, bus, { sleep: () => Promise.resolve(), store })
	svc.start()
	return { svc, bus, handlers, sent, calls, upserts }
}
const retryReceipt = (id) => node('receipt', { type: 'retry', from: PEER, id }, [])
const storedOutbound = (id) => ({ id, chatId: PEER, from: SELF, fromMe: true, content: { text: 'again' }, timestamp: 1 })

// ---- HB-698 addendum 27: stale retry-receipt chains after restart ------------------------

test('HB-698 add. 27: retry receipts queued before dispose+restart never re-send in the new generation', async () => {
	let releaseFirst
	const firstGate = new Promise((resolve) => {
		releaseFirst = resolve
	})
	let getCalls = 0
	const env = makeMessages({
		storeOver: {
			get: async (chatId, id) => {
				getCalls += 1
				if (getCalls === 1) {
					await firstGate
				}

				return storedOutbound(id)
			}
		}
	})
	env.handlers['receipt'](retryReceipt('M1'))
	await tick()
	env.handlers['receipt'](retryReceipt('M2'))
	await tick()
	env.svc.dispose()
	env.svc.start()
	releaseFirst()
	await tick()
	await tick()
	assert.deepEqual(env.sent.filter((entry) => entry.tag === 'message'), [])
	assert.deepEqual(env.calls.encrypt, [])
	env.svc.dispose()

	// Control: dispose without restart also sends nothing, and a
	// receipt arriving in the new generation is answered.
	const live = makeMessages({ storeOver: { get: async (chatId, id) => storedOutbound(id) } })
	live.handlers['receipt'](retryReceipt('M1'))
	await tick()
	await tick()
	assert.equal(live.sent.filter((entry) => entry.tag === 'message').length, 1)
	live.svc.dispose()
})

// ---- HB-698 addendum 28: stale-generation encrypt gaps -----------------------------------

test('HB-698 add. 28: no candidate or distribution encrypt runs for a stale generation', async () => {
	// Candidate gap: the canonical encrypt hits no-session and
	// dispose+restart lands inside it; the alternate-form
	// candidate must not encrypt afterwards.
	let candidateEnv
	let first = true
	candidateEnv = makeMessages({
		identityOver: {
			pnFor: (jid) => (jid === '111222@lid' ? PEER : undefined),
			lidFor: (jid) => (jid === PEER ? '111222@lid' : undefined)
		},
		signalOver: {
			encryptForPeer: async (peerId) => {
				candidateEnv.calls.encrypt.push(peerId)
				if (first) {
					first = false
					candidateEnv.svc.dispose()
					candidateEnv.svc.start()
					throw new SignalError('no-session', 'no session')
				}

				return { kind: 'msg', body: new Uint8Array([1]) }
			}
		}
	})
	await assert.rejects(() => candidateEnv.svc.send('111222@lid', { text: 'hi' }), hasCode('messages/disposed'))
	assert.deepEqual(candidateEnv.calls.encrypt, ['628222.0'], 'HB-1045: the canonical per-device slot was the only encrypt attempted')
	assert.equal(candidateEnv.sent.length, 0)
	candidateEnv.svc.dispose()

	// Distribution gap: dispose+restart lands inside bundle
	// processing; the second encrypt must not run.
	let distEnv
	let restarted = false
	const encryptAfterRestart = []
	distEnv = makeMessages({
		signalOver: {
			encryptForPeer: async (peerId) => {
				distEnv.calls.encrypt.push(peerId)
				if (restarted) {
					encryptAfterRestart.push(peerId)
				}

				// HB-1045: the canonical slot and the legacy bare-name probe both miss before the bundle path.
				if (distEnv.calls.encrypt.length <= 2) {
					throw new SignalError('no-session', 'no session')
				}

				return { kind: 'msg', body: new Uint8Array([1]) }
			},
			processPeerBundle: async () => {
				distEnv.svc.dispose()
				distEnv.svc.start()
				restarted = true
			}
		}
	})
	await assert.rejects(
		() => distEnv.svc.send(GROUP, { text: 'hi' }, { groupMembers: ['628333@s.whatsapp.net'], groupPeerBundles: { 628333: { registrationId: 1 } } }),
		hasCode('messages/disposed')
	)
	assert.deepEqual(encryptAfterRestart, [])
	assert.equal(distEnv.sent.length, 0)
	distEnv.svc.dispose()
})

// ---- HB-729 addendum 10: non-boolean stored fromMe ---------------------------------------

test('HB-729 add. 10: a stored record with a non-boolean fromMe is no record', async () => {
	const inboundRecord = (fromMe) => ({ id: 'M1', chatId: PEER, from: PEER, fromMe, content: { text: 'inbound-secret' }, timestamp: 1 })

	// Retry path: fromMe 'false' (truthy) used to re-send the
	// inbound record to the peer as our own message.
	const retryEnv = makeMessages({ storeOver: { get: async () => inboundRecord('false') } })
	const notFound = []
	retryEnv.bus.on('messages.retry-not-found', (payload) => notFound.push(payload.reason))
	retryEnv.handlers['receipt'](retryReceipt('M1'))
	await tick()
	await tick()
	assert.equal(retryEnv.sent.filter((entry) => entry.tag === 'message').length, 0)
	assert.deepEqual(retryEnv.calls.encrypt, [])
	assert.deepEqual(notFound, ['not-in-store'])
	retryEnv.svc.dispose()

	// Committed-check path: the same record used to read as
	// OUR outbound record (truthy), so a fresh send reusing
	// the id was refused as a duplicate of a message we
	// never sent. As no record, the send proceeds.
	const commitEnv = makeMessages({ storeOver: { get: async () => inboundRecord('false') } })
	const sentRecord = await commitEnv.svc.send(PEER, { text: 'hi' }, { messageId: 'M1' })
	assert.equal(sentRecord.id, 'M1')
	assert.equal(commitEnv.sent.filter((entry) => entry.tag === 'message').length, 1)
	commitEnv.svc.dispose()

	// And the inbound stanza over the corrupt record is
	// reprocessed and healed, never swallowed as committed.
	const healEnv = makeMessages({ storeOver: { getInbound: async () => inboundRecord('false') } })
	healEnv.handlers['message'](
		node('message', { from: PEER, id: 'M1' }, [node('enc', { type: 'msg' }, new Uint8Array([1, 2, 3]))])
	)
	await tick()
	await tick()
	assert.ok(healEnv.calls.decrypt >= 1)
	assert.ok(healEnv.upserts.some((entry) => entry.message.fromMe === false))
	healEnv.svc.dispose()

	// Control: a boolean false record is honoured as inbound.
	const control = makeMessages({ storeOver: { get: async () => inboundRecord(false) } })
	const controlNotFound = []
	control.bus.on('messages.retry-not-found', (payload) => controlNotFound.push(payload.reason))
	control.handlers['receipt'](retryReceipt('M1'))
	await tick()
	await tick()
	assert.equal(control.sent.filter((entry) => entry.tag === 'message').length, 0)
	assert.deepEqual(controlNotFound, ['not-in-store'])
	control.svc.dispose()
})

// ---- HB-1027 addendum 3: identity answers reaching mentions ------------------------------

test('HB-1027 add. 3: non-string and bidi identity answers never reach reconciled mentions', () => {
	const numeric = reconcileMentions(
		{ extendedText: { text: '@111222 hi', mentions: ['111222@lid'] } },
		{ pnFor: () => 42, lidFor: () => undefined },
		'pn'
	)
	assert.equal(numeric.extendedText.text, '@111222 hi')
	assert.deepEqual(numeric.extendedText.mentions, ['111222@lid'])

	const bidi = reconcileMentions(
		{ extendedText: { text: '@111222 hi', mentions: ['111222@lid'] } },
		{ pnFor: () => '628333\u202e@s.whatsapp.net', lidFor: () => undefined },
		'pn'
	)
	assert.equal(bidi.extendedText.text, '@111222 hi')
	assert.deepEqual(bidi.extendedText.mentions, ['111222@lid'])

	const ghostDomain = reconcileMentions(
		{ extendedText: { text: '@111222 hi', mentions: ['111222@lid'] } },
		{ pnFor: () => '628333@evil.example', lidFor: () => undefined },
		'pn'
	)
	assert.deepEqual(ghostDomain.extendedText.mentions, ['111222@lid'])

	const clean = reconcileMentions(
		{ extendedText: { text: '@111222 hi', mentions: ['111222@lid'] } },
		{ pnFor: () => '628333@s.whatsapp.net', lidFor: () => undefined },
		'pn'
	)
	assert.equal(clean.extendedText.text, '@628333 hi')
	assert.deepEqual(clean.extendedText.mentions, ['628333@s.whatsapp.net'])
})

// ---- HB-633 addendum 9: view-once candidate shadowing --------------------------------------

test('HB-633 add. 9: a complete marked video is not shadowed by an earlier image slot', async () => {
	const requests = []
	const downloader = new ViewOnceDownloader(async (request) => {
		requests.push(request)
		return new Uint8Array([9])
	})
	const completeVideo = {
		mediaKey: new Uint8Array(32).fill(3),
		url: 'https://mmg.whatsapp.net/v/x',
		viewOnce: true
	}
	const base = { id: 'm1', chatId: PEER, from: PEER, fromMe: false, timestamp: 1 }

	// An empty image slot in front of the complete marked video.
	const emptyImageFirst = await downloader.downloadViewOnce({
		...base,
		viewOnce: 'v2',
		content: { image: {}, video: completeVideo }
	})
	assert.equal(emptyImageFirst.type, 'video')

	// A complete but unmarked image in front of the marked video.
	const unmarkedImageFirst = await downloader.downloadViewOnce({
		...base,
		content: {
			image: { mediaKey: new Uint8Array(32).fill(4), url: 'https://mmg.whatsapp.net/v/y' },
			video: completeVideo
		}
	})
	assert.equal(unmarkedImageFirst.type, 'video')
	assert.equal(requests.length, 2)
	assert.ok(requests.every((request) => request.mediaType === 'video'))

	// Control: the video alone downloads as before.
	const videoOnly = await downloader.downloadViewOnce({ ...base, content: { video: completeVideo } })
	assert.equal(videoOnly.type, 'video')
})
