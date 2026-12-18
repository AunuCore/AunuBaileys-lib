// HB-533 addendum regression tests + signal-store eviction observability
// (HELD run-1441 observation).
//
// Item 1 — a 1:1 retry receipt used to re-send the stored content with no
// envelope options, so a view-once message that the peer failed to decrypt
// came back as an ordinary message: the wrapper, the message secret and
// the AI label were all dropped. The fix stores the envelope
// (viewOnce / messageSecret / aiLabel) on StoredMessage at both commit
// points (outbound send and inbound receive) and replays it on the
// retry re-send. Each test below decrypts the re-sent stanza once and
// asserts the envelope survived — the same rig shape as the run-1442
// probe, which proved the loss (viewOnce undefined, secret absent,
// aiLabel undefined) against the pre-fix build.
//
// Item 2 — the in-memory signal store evicted sessions / pre-keys
// silently at the cap. It now reports every capacity eviction through
// an onEvict hook (kind + key only, never key material) and a
// per-kind eviction counter, and the post-eviction recovery path is
// proven: an evicted session fails the next encrypt, and a fresh peer
// bundle rebuilds it as a new pre-key message the peer can decrypt.
//
// HB-526 addendum — group sender-key distributions used to go out on
// the untracked sendNode, so a frame that never left was recorded as
// delivered and the member was skipped forever. Distributions now go
// through the same tracked send as messages; a rejected tracked send
// fails the send loudly (bounded retries, then dead-letter) and the
// member is re-supplied on the next send.
//
// HB-533 addendum, secure-meta fold-in — the retry re-send also
// dropped secureMetaServiceLabel: the label is not a proto field, so
// only the send-side commit can preserve it. The outbound commit
// records the caller's option and the re-send replays it, rebuilding
// the <biz> companion node.
//
// All tests are offline and run against the built dist output.

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SessionError } from '../dist/esm/kernel/errors.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

// HB-625 addendum 19: saves prove record shape and pair
// consistency, so fillers carry genuine material.
const sessionSa = new InMemorySignalStore()
const sessionSb = new InMemorySignalStore()
const sessionA = new EngineSignalProvider(sessionSa)
const sessionB = new EngineSignalProvider(sessionSb)
const rawBundle = await sessionB.ownPreKeyBundle({ oneTimeCount: 1 })
await sessionA.processPeerBundle('628222', {
		registrationId: await sessionB.registrationId(),
		identityKey: (await sessionB.identityKeyPair()).publicKey,
		signedPreKey: { keyId: rawBundle.signedPreKey.keyId, publicKey: rawBundle.signedPreKey.keyPair.publicKey, signature: rawBundle.signedPreKey.signature },
		oneTimePreKey: { keyId: rawBundle.preKeys[0].keyId, publicKey: rawBundle.preKeys[0].keyPair.publicKey }
	})
await sessionA.encryptForPeer('628222', new TextEncoder().encode('seed'))
const SESSION_TEXT = await sessionSa.loadSession('628222.0')
const genuinePreKeyPair = (await sessionB.generatePreKeys(1000, 1))[0].keyPair

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const A_ID = '628111'
const B_ID = '628222'
const GROUP = '120363001@g.us'
const enc = new TextEncoder()
const dec = new TextDecoder()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const instantSleep = async () => {}

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i++) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
		/** When true, tracked 1:1 sends fail the way a dead socket does (HB-526 async failure mode). */
		this.dropOneToOne = false
		this.droppedTracked = 0
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async sendNodeTracked(node) {
		// The real client rejects with SessionError 'session/send-failed'
		// when the socket write fails asynchronously; the service must
		// treat that as a transient failure, never as a silent success.
		if (this.dropOneToOne && node.attrs.to === B_JID) {
			this.droppedTracked += 1
			throw new SessionError('send-failed', 'the tracked send failed')
		}

		this.sent.push(node)
	}

	async query() {
		throw new Error('query is not used by these tests')
	}

	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}

		set.add(handler)
		return () => set.delete(handler)
	}

	state() {
		return 'registered'
	}

	creds() {
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	messagesTo(jid) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === jid)
	}
}

const bundleFor = async (provider, preKeyStart = 1) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

const pairedProviders = async () => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 100))
	return { a, b }
}

const pairedServices = async () => {
	const { a, b } = await pairedProviders()
	const portA = new FakePort(a, A_JID)
	const busA = new TypedBus()
	const serviceA = new MessagesService(portA, busA, { sleep: instantSleep })
	serviceA.start()
	const portB = new FakePort(b, B_JID)
	const busB = new TypedBus()
	const upsertsB = []
	busB.on('messages.upsert', ({ message }) => upsertsB.push(message))
	const serviceB = new MessagesService(portB, busB, { sleep: instantSleep })
	serviceB.start()
	return { a, b, portA, busA, serviceA, portB, busB, serviceB, upsertsB }
}

// HB-1045: sessions live in per-device slots — the manual
// decrypt must address the sender's device slot, exactly as
// the service's receive path derives it from the stanza JID.
const A_SESSION_ID = '628111.0'

const decryptParsed = async (provider, senderId, node) => {
	const encNode = node.content.find((child) => child.tag === 'enc')
	const plaintext = await provider.decryptFromPeer(senderId, encNode.attrs.type, encNode.content)
	return parseMessageProto(plaintext)
}

const stampFrom = (node, fromJid) => ({ ...node, attrs: { ...node.attrs, from: fromJid } })

// ---- HB-533 addendum: retry re-send preserves the envelope ------------------

test('HB-533 addendum: a 1:1 retry re-send preserves viewOnce v2 + message secret + AI label (outbound store)', async () => {
	const { a, b, portA, serviceA, portB, upsertsB } = await pairedServices()
	try {
		const secret = new Uint8Array(randomBytes(32))
		const sent = await serviceA.send(
			B_JID,
			{ text: 'sekali-lihat' },
			{ messageId: 'VO-1', viewOnce: 'v2', messageSecret: secret, aiLabel: true }
		)
		const stored = serviceA.messageStore.get(B_JID, 'VO-1')
		assert.equal(stored?.viewOnce, 'v2', 'the outbound commit must keep the view-once version')
		assert.deepEqual(stored?.messageSecret, secret, 'the outbound commit must keep the stamped secret')
		assert.equal(stored?.aiLabel, true, 'the outbound commit must keep the AI label')

		const first = portA.messagesTo(B_JID)[0]
		portB.inject(stampFrom(first, A_JID))
		await waitFor(() => upsertsB.length === 1, 'B upserts the view-once message')

		portA.inject({ tag: 'receipt', attrs: { from: B_JID, id: 'VO-1', type: 'retry' } })
		await waitFor(() => portA.messagesTo(B_JID).length === 2, 'retry receipt is answered with a re-send')
		const resent = portA.messagesTo(B_JID)[1]
		assert.equal(resent.attrs.id, 'VO-1', 'the re-send keeps the original message id')
		const parsed = await decryptParsed(b, A_SESSION_ID, resent)
		assert.equal(parsed.viewOnce, 'v2', 'the re-sent stanza must still carry the v2 view-once wrapper')
		assert.deepEqual(parsed.messageSecret, secret, 'the re-sent stanza must carry the same message secret')
		assert.equal(parsed.aiLabel, true, 'the re-sent stanza must still carry the AI label')
		assert.deepEqual(parsed.content, { text: 'sekali-lihat' })
	} finally {
		serviceA.dispose()
	}
})

test('HB-533 addendum + MS-001: the inbound store keeps the envelope, but a retry receipt naming an inbound message is answered not-in-store', async () => {
	// CHANGED by the MS-001 fix (HB-533 facet): this test used to
	// assert that B answers A's retry receipt by re-sending the
	// message from its INBOUND store. That behaviour is exactly the
	// reflection MS-001 files as a bug — a retry receipt may only be
	// answered for a message the answerer itself sent (fromMe);
	// an inbound id is treated like an unknown id. The envelope
	// assertions on the inbound commit itself are unchanged.
	const { portA, busB, serviceA, portB, serviceB, upsertsB } = await pairedServices()
	try {
		const secret = new Uint8Array(randomBytes(32))
		await serviceA.send(
			B_JID,
			{ text: 'sekali-lihat' },
			{ messageId: 'VO-2', viewOnce: 'v2', messageSecret: secret, aiLabel: true }
		)
		const first = portA.messagesTo(B_JID)[0]
		portB.inject(stampFrom(first, A_JID))
		await waitFor(() => upsertsB.length === 1, 'B upserts the view-once message')
		const stored = serviceB.messageStore.get(A_JID, 'VO-2')
		assert.equal(stored?.viewOnce, 'v2', 'the inbound commit must keep the view-once version')
		assert.deepEqual(stored?.messageSecret, secret, 'the inbound commit must keep the stamped secret')
		assert.equal(stored?.aiLabel, true, 'the inbound commit must keep the AI label')
		assert.equal(stored?.fromMe, false, 'the record is inbound: B did not send this message')

		const notFound = []
		busB.on('messages.retry-not-found', (event) => notFound.push(event))
		portB.inject({ tag: 'receipt', attrs: { from: A_JID, id: 'VO-2', type: 'retry' } })
		await waitFor(() => notFound.length === 1, 'B answers the retry receipt with retry-not-found')
		assert.equal(notFound[0].reason, 'not-in-store', 'an inbound id is treated exactly like an unknown id (MS-001)')
		await new Promise((resolve) => setTimeout(resolve, 50))
		assert.equal(portB.messagesTo(A_JID).length, 0, 'nothing is re-sent for an inbound message id')
	} finally {
		serviceA.dispose()
		serviceB.dispose()
	}
})

test('HB-533 addendum: a retry re-send of a plain message invents no envelope', async () => {
	const { b, portA, serviceA, portB, upsertsB } = await pairedServices()
	try {
		const sent = await serviceA.send(B_JID, { text: 'biasa saja' }, { messageId: 'PLAIN-1' })
		assert.equal(sent.id, 'PLAIN-1')
		const first = portA.messagesTo(B_JID)[0]
		portB.inject(stampFrom(first, A_JID))
		await waitFor(() => upsertsB.length === 1, 'B upserts the plain message')

		portA.inject({ tag: 'receipt', attrs: { from: B_JID, id: 'PLAIN-1', type: 'retry' } })
		await waitFor(() => portA.messagesTo(B_JID).length === 2, 'retry receipt is answered with a re-send')
		const parsed = await decryptParsed(b, A_SESSION_ID, portA.messagesTo(B_JID)[1])
		assert.equal(parsed.viewOnce, undefined, 'a plain message must not gain a view-once wrapper on re-send')
		assert.equal(parsed.messageSecret, undefined, 'a plain message must not gain a message secret on re-send')
		assert.equal(parsed.aiLabel, undefined, 'a plain message must not gain an AI label on re-send')
		assert.deepEqual(parsed.content, { text: 'biasa saja' })
	} finally {
		serviceA.dispose()
	}
})

test('HB-533 addendum: a view-once image retry re-send preserves wrapper, inner flag, secret and label', async () => {
	const { b, portA, serviceA, portB, upsertsB } = await pairedServices()
	try {
		const secret = new Uint8Array(randomBytes(32))
		const fileSha256 = new Uint8Array(randomBytes(32))
		// HB-973: generated media must carry its mediaKey (or the
		// plaintext hash pair) — a keyless slot is refused at send.
		const mediaKey = new Uint8Array(randomBytes(32))
		await serviceA.send(
			B_JID,
			{ image: { url: 'https://mmg.whatsapp.net/x.jpg', mimetype: 'image/jpeg', fileSha256, mediaKey, viewOnce: true } },
			{ messageId: 'VO-IMG-1', viewOnce: 'v2', messageSecret: secret, aiLabel: true }
		)
		const first = portA.messagesTo(B_JID)[0]
		portB.inject(stampFrom(first, A_JID))
		await waitFor(() => upsertsB.length === 1, 'B upserts the view-once image')

		portA.inject({ tag: 'receipt', attrs: { from: B_JID, id: 'VO-IMG-1', type: 'retry' } })
		await waitFor(() => portA.messagesTo(B_JID).length === 2, 'retry receipt is answered with a re-send')
		const parsed = await decryptParsed(b, A_SESSION_ID, portA.messagesTo(B_JID)[1])
		assert.equal(parsed.viewOnce, 'v2', 'the re-sent image must still carry the v2 view-once wrapper')
		assert.equal(parsed.content.image?.viewOnce, true, 'the inner image view-once flag must survive the re-send')
		assert.deepEqual(parsed.messageSecret, secret, 'the re-sent image must carry the same message secret')
		assert.equal(parsed.aiLabel, true, 'the re-sent image must still carry the AI label')
	} finally {
		serviceA.dispose()
	}
})

// ---- signal-store eviction observability (HELD run-1441) ---------------------

test('signal store: capacity evictions are reported through onEvict with kind + key, and counted', async () => {
	const evicted = []
	const store = new InMemorySignalStore({ onEvict: (eviction) => evicted.push(eviction) })
	for (let i = 0; i < 2_000; i += 1) {
		await store.saveSession(`${100000 + i}.1`, SESSION_TEXT)
	}
	assert.deepEqual(evicted, [], 'no eviction may fire before the 2.000-session budget is exceeded')
	await store.saveSession('102000.1', SESSION_TEXT)
	assert.deepEqual(
		evicted,
		[{ kind: 'session', key: '100000.1' }],
		'the oldest session eviction must be reported with its kind and key'
	)
	assert.equal(await store.loadSession('100000.1'), undefined, 'the evicted session must be gone')
	assert.equal(store.evictionCounts().session, 1, 'the session eviction must be counted')

	// Pre-key eviction reports the numeric key id, with no key material
	// in the event: the hook must never receive the evicted bytes.
	// 33-byte prefixed public key / 32-byte private key: the store's
	// exact-length save guard (HB-625 addendum 7) rejects any other
	// length, so one shared 32-byte buffer no longer saves at all.
	for (let keyId = 1; keyId <= 10_000; keyId += 1) {
		await store.savePreKey({ keyId, keyPair: genuinePreKeyPair })
	}
	await store.savePreKey({ keyId: 10_001, keyPair: genuinePreKeyPair })
	assert.deepEqual(
		evicted.filter((entry) => entry.kind === 'preKey'),
		[{ kind: 'preKey', key: 1 }],
		'the oldest pre-key eviction must be reported with its numeric key id'
	)
	assert.equal(await store.loadPreKey(1), undefined, 'the evicted pre-key must be gone')
	assert.equal(store.evictionCounts().preKey, 1, 'the pre-key eviction must be counted')
	assert.equal(store.evictionCounts().signedPreKey, 0, 'untouched collections must count zero')
})

test('signal store: a throwing eviction hook cannot break the save', async () => {
	const store = new InMemorySignalStore({
		onEvict: () => {
			throw new Error('hook must not break the store')
		}
	})
	for (let i = 0; i < 2_001; i += 1) {
		await store.saveSession(`${100000 + i}.1`, SESSION_TEXT)
	}
	assert.equal(await store.loadSession('102000.1'), SESSION_TEXT, 'the newest session must survive a throwing hook')
	assert.equal(store.evictionCounts().session, 1, 'the eviction must still be counted when the hook throws')
})

test('signal store: an evicted session fails the next encrypt, and a fresh peer bundle rebuilds it', async () => {
	const evicted = []
	const storeA = new InMemorySignalStore({ onEvict: (eviction) => evicted.push(eviction) })
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider()
	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 100))

	// Control round-trip first: the pair works before any eviction.
	const first = await a.encryptForPeer(B_ID, enc.encode('sebelum eviksi'))
	assert.equal(first.kind, 'pkmsg', 'the first message of a fresh session is a pre-key message')
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, first.kind, first.body)), 'sebelum eviksi')

	// Fill the session budget: the live session is the oldest entry, so
	// the 2.001st save evicts exactly it.
	for (let i = 0; i < 2_000; i += 1) {
		await storeA.saveSession(`${100000 + i}.1`, SESSION_TEXT)
	}
	assert.deepEqual(
		evicted,
		[{ kind: 'session', key: '628222.0' }],
		'the eviction of the live session must be reported, not silent'
	)
	assert.equal(await storeA.loadSession('628222.1'), undefined, 'the evicted session must be gone from the store')
	await assert.rejects(
		() => a.encryptForPeer(B_ID, enc.encode('sesudah eviksi')),
		(err) => err.name === 'SignalError' && typeof err.code === 'string' && err.code.startsWith('signal/'),
		'encrypting on an evicted session must fail with a structured SignalError, not a silent stale send'
	)

	// Recovery: a fresh peer bundle rebuilds the session, and the peer
	// can decrypt the new pre-key message — the retry-receipt path that
	// supplies a fresh bundle therefore heals an evicted session.
	await a.processPeerBundle(B_ID, await bundleFor(b, 500))
	const recovered = await a.encryptForPeer(B_ID, enc.encode('pulih sesudah eviksi'))
	assert.equal(recovered.kind, 'pkmsg', 'the rebuilt session starts with a fresh pre-key message')
	assert.equal(
		dec.decode(await b.decryptFromPeer(A_ID, recovered.kind, recovered.body)),
		'pulih sesudah eviksi',
		'the peer must decrypt the post-recovery message'
	)
})

// ---- HB-533 addendum, secure-meta fold-in -----------------------------------

const hasBizNode = (node) => Array.isArray(node.content) && node.content.some((child) => child.tag === 'biz')

test('HB-533 addendum: a retry re-send of a secure-meta-labelled message rebuilds the <biz> companion node', async () => {
	const { b, portA, serviceA, portB, upsertsB } = await pairedServices()
	try {
		const sent = await serviceA.send(B_JID, { text: 'layanan' }, { messageId: 'BIZ-1', secureMetaServiceLabel: true })
		assert.equal(sent.id, 'BIZ-1')
		const stored = serviceA.messageStore.get(B_JID, 'BIZ-1')
		assert.equal(
			stored?.secureMetaServiceLabel,
			true,
			'the outbound commit must keep the secure-meta label (it is not recoverable from the parsed proto)'
		)
		const first = portA.messagesTo(B_JID)[0]
		assert.ok(hasBizNode(first), 'the original send carries the <biz> companion node')
		portB.inject(stampFrom(first, A_JID))
		await waitFor(() => upsertsB.length === 1, 'B upserts the labelled message')

		portA.inject({ tag: 'receipt', attrs: { from: B_JID, id: 'BIZ-1', type: 'retry' } })
		await waitFor(() => portA.messagesTo(B_JID).length === 2, 'retry receipt is answered with a re-send')
		const resent = portA.messagesTo(B_JID)[1]
		assert.ok(hasBizNode(resent), 'the retry re-send must rebuild the <biz> companion node')
		const parsed = await decryptParsed(b, A_SESSION_ID, resent)
		assert.deepEqual(parsed.content, { text: 'layanan' })
		assert.deepEqual(
			parsed.messageSecret,
			stored?.messageSecret,
			'the re-send reuses the same stamped secret, not a fresh one'
		)

		// Control: a plain message re-send invents no <biz> node.
		await serviceA.send(B_JID, { text: 'tanpa label' }, { messageId: 'BIZ-PLAIN' })
		const plainFirst = portA.messagesTo(B_JID)[2]
		assert.equal(hasBizNode(plainFirst), false, 'a plain send carries no <biz> node')
		portB.inject(stampFrom(plainFirst, A_JID))
		await waitFor(() => upsertsB.length === 2, 'B upserts the plain message')
		portA.inject({ tag: 'receipt', attrs: { from: B_JID, id: 'BIZ-PLAIN', type: 'retry' } })
		await waitFor(() => portA.messagesTo(B_JID).length === 4, 'retry receipt is answered for the plain message')
		assert.equal(
			hasBizNode(portA.messagesTo(B_JID)[3]),
			false,
			'a plain message must not gain a <biz> node on re-send'
		)
	} finally {
		serviceA.dispose()
	}
})

// ---- HB-526 addendum: distributions go through the tracked send ------------

/** Deliver A's stanzas to B the way the server would stamp them. */
const deliverToB = (portA, portB, only) => {
	for (const node of portA.messagesTo(B_JID).concat(portA.sent.filter((n) => n.attrs.to === GROUP))) {
		if (only === 'dist' && node.attrs.to !== B_JID) continue
		if (only === 'group' && node.attrs.to !== GROUP) continue
		const attrs = { ...node.attrs }
		if (node.attrs.to === GROUP) {
			attrs.from = GROUP
			attrs.participant = A_JID
		} else {
			attrs.from = A_JID
		}

		portB.inject({ ...node, attrs })
	}
}

test('HB-526 addendum: a dropped distribution fails loudly and is re-supplied on the next send', async () => {
	const { portA, busA, serviceA, portB, busB, serviceB, upsertsB } = await pairedServices()
	try {
		const deadLettersA = []
		const failuresB = []
		busA.on('messages.dead-letter', ({ entry }) => deadLettersA.push(entry))
		busB.on('messages.decrypt-failure', (ev) => failuresB.push(ev))

		// T1: the distribution frame never leaves (HB-526 async failure
		// mode). Pre-fix the send resolved normally and the member was
		// recorded delivered; now the tracked rejection must surface.
		portA.dropOneToOne = true
		await assert.rejects(
			() => serviceA.send(GROUP, { text: 'hilang' }, { groupMembers: [B_JID] }),
			(err) => err.name === 'SessionError' && err.code === 'session/send-failed',
			'a dropped distribution must reject with the structured tracked-send error'
		)
		assert.equal(
			portA.droppedTracked,
			15,
			'fifteen tracked distribution attempts must have failed: 3 distribution attempts x 5 send attempts (spec Bagian 7 budget, HB-603)'
		)
		assert.equal(deadLettersA.length, 1, 'the failed group send must land in the dead-letter list')
		assert.equal(
			portA.sent.filter((node) => node.attrs.to === GROUP).length,
			0,
			'no group ciphertext may go out while its distribution has not been delivered'
		)
		assert.equal(upsertsB.length, 0, 'B received nothing undecryptable')

		// T2: transport healthy again. A false delivered record would
		// skip B entirely; the honest record re-supplies the chain.
		portA.dropOneToOne = false
		const sent2 = await serviceA.send(GROUP, { text: 'kedua' }, { groupMembers: [B_JID] })
		assert.ok(sent2.id, 'the second send resolves once the transport is healthy')
		assert.equal(
			portA.sent.filter((node) => node.attrs.to === B_JID).length,
			1,
			'the second send must re-supply the distribution to B'
		)
		assert.equal(
			portA.sent.filter((node) => node.attrs.to === GROUP).length,
			1,
			'the second group ciphertext goes out'
		)
		deliverToB(portA, portB, 'dist')
		await waitFor(() => upsertsB.length === 1, 'B upserts the distribution')
		deliverToB(portA, portB, 'group')
		await waitFor(() => upsertsB.length === 2, 'B upserts the group message')
		assert.deepEqual(upsertsB[1].content, { text: 'kedua' }, 'B decrypts the second group message')
		assert.equal(failuresB.length, 0, 'B must see no decrypt failure once the distribution is re-supplied')
	} finally {
		serviceA.dispose()
		serviceB.dispose()
	}
})
