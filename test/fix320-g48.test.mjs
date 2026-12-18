// fix320-g48.test.mjs — batch 3.0.20 group G48 (run-2752, focus 3
// signal) regressions, items 656-660:
//
//   HB-1039 addendum 1 (656): a successful alternate-form fallback
//   decrypt wrote the sender identity pin into the alternate slot
//   (legacy device-1 slot or linked LID slot) with no verified
//   binding — a trust refusal at the canonical slot was bypassed
//   by TOFU-pinning the new identity under another form.
//   HB-966 addendum 3 (657): the signed pre-key mint landed on a
//   live id when the occupancy probe budget ran out (rotation on
//   a store without enumeration, and the bootstrap heal minting
//   blindly at current+1 over a stale current read).
//   HB-1044 addendum 1 (658): group departure detection kept its
//   holder snapshot in service memory only, so a restart forgot
//   who held the chain and a member who left while offline kept
//   decrypting under the unrotated chain.
//   HB-1045 addendum 1 (659): the stale-registration reset only
//   cleared the canonical per-device slot and its legacy name,
//   leaving a session stored under the linked alternate form
//   alive across the reset.
//   HB-1048 (660): a same-chain distribution more than one
//   chain-jump window ahead of the stored chain was refused, so
//   a receiver more than 1000 messages behind could never heal
//   even when a fresh distribution arrived.
//
// Trials mirror the run-2752 parent adjudication probe and fail
// without their fix; controls pin the behaviour that must not
// change (legitimate alternate-session fallback, honest rotation,
// stable membership, canonical-slot reset, small-jump healing).
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { engine } from '../dist/esm/signal/engine-api.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const C_JID = '628333@s.whatsapp.net'
const A_LID = '100000000000001@lid'
const A_ID = '628111.0'
const B_ID = '628222.0'
const C_ID = '628333.0'
const A_LID_ID = 'lid-100000000000001.0'
const GROUP = '120363001@g.us'
const instantSleep = async () => {}
const enc = new TextEncoder()
const dec = new TextDecoder()

const eqBytes = (a, b) => a !== undefined && b !== undefined && a.length === b.length && a.every((v, i) => v === b[i])
const includesText = (bytes, text) => {
	const needle = enc.encode(text)
	for (let i = 0; i + needle.length <= bytes.length; i++) {
		if (needle.every((v, j) => bytes[i + j] === v)) return true
	}
	return false
}
const codeOf = (err) => (err && typeof err.code === 'string' ? err.code : `raw:${err && err.name}`)
const attempt = async (fn) => {
	try {
		return { ok: true, value: await fn() }
	} catch (err) {
		return { ok: false, code: codeOf(err) }
	}
}
const waitFor = async (predicate, label) => {
	for (let i = 0; i < 400; i++) {
		if (predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timed out waiting for ${label}`)
}
const settle = async () => {
	await new Promise((resolve) => setTimeout(resolve, 250))
}

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async query() {
		throw new Error('query unused')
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
		return { me: { id: this.meJid } }
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) handler(node)
	}

	messages() {
		return this.sent.filter((node) => node.tag === 'message')
	}
}

const bundleFor = async (provider, preKeyStart = 1) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

const makeService = (signal, meJid) => {
	const port = new FakePort(signal, meJid)
	const bus = new TypedBus()
	const events = { upserts: [], failures: [], escalations: [], retryNotFound: [] }
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	bus.on('messages.decrypt-failure', (e) => events.failures.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => events.escalations.push(e))
	bus.on('messages.retry-not-found', (e) => events.retryNotFound.push(e))
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	return { port, bus, events, service }
}

const incomingFrom = (from, id, encrypted) => ({
	tag: 'message',
	attrs: { from, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: encrypted.body }]
})

// ---------- 656: HB-1039 addendum 1 ----------

const pinMoveRig = async ({ link, stanzaFrom }) => {
	const store = new InMemorySignalStore()
	const alice = new EngineSignalProvider(store)
	const bob1 = new EngineSignalProvider()
	await alice.processPeerBundle(A_ID, await bundleFor(bob1))
	await bob1.processPeerBundle(B_ID, await bundleFor(alice, 100))
	const { port, events, service } = makeService(alice, B_JID)
	const ct1 = await bob1.encryptForPeer(B_ID, buildOutgoing({ text: 'halo satu' }).protoBytes)
	port.inject(incomingFrom(A_JID, 'K1-1', ct1))
	await waitFor(() => events.upserts.length === 1, 'first upsert')
	const bob1Idk = (await bob1.identityKeyPair()).publicKey
	if (link) port.identity.link(A_JID, A_LID)
	const bob2 = new EngineSignalProvider()
	await bob2.processPeerBundle(B_ID, await bundleFor(alice, 200))
	const bob2Idk = (await bob2.identityKeyPair()).publicKey
	const ct2 = await bob2.encryptForPeer(B_ID, buildOutgoing({ text: 'halo dua' }).protoBytes)
	port.inject(incomingFrom(stanzaFrom, 'K1-2', ct2))
	await settle()
	const pinPN = await store.loadPeerIdentity(A_ID)
	const pinLID = await store.loadPeerIdentity(A_LID_ID)
	const pinDev1 = await store.loadPeerIdentity('628111.1')
	const out = {
		upserts: events.upserts.length,
		failures: events.failures.length,
		pinPN: eqBytes(pinPN, bob1Idk) ? 'bob1' : eqBytes(pinPN, bob2Idk) ? 'bob2' : 'other',
		pinLID: pinLID === undefined ? 'none' : eqBytes(pinLID, bob2Idk) ? 'bob2' : 'other',
		pinDev1: pinDev1 === undefined ? 'none' : eqBytes(pinDev1, bob2Idk) ? 'bob2' : 'other'
	}
	service.dispose()
	return out
}

test('HB-1039 addendum 1 (fix320-pin-move-alt-form): an unlinked new identity cannot TOFU-pin through the legacy slot fallback', async () => {
	const out = await pinMoveRig({ link: false, stanzaFrom: A_JID })
	assert.equal(out.pinPN, 'bob1', 'the canonical pin must stay with the first identity')
	assert.equal(out.pinDev1, 'none', 'the fallback must not write a pin into the legacy device-1 slot')
	assert.equal(out.pinLID, 'none')
	assert.equal(out.upserts, 1, 'the new identity message must not be delivered past the trust refusal')
	assert.ok(out.failures >= 1, 'the refusal surfaces as a decrypt failure')
})

test('HB-1039 addendum 1 (fix320-pin-move-alt-form): a linked stanza under the LID form cannot move the pin to the LID slot', async () => {
	const out = await pinMoveRig({ link: true, stanzaFrom: A_LID })
	assert.equal(out.pinPN, 'bob1')
	assert.equal(out.pinLID, 'none', 'the fallback must not write a pin into the alternate-form slot')
	assert.equal(out.pinDev1, 'none')
	assert.equal(out.upserts, 1)
})

test('HB-1039 addendum 1 (fix320-pin-move-alt-form): a linked stanza under the PN form cannot move the pin to the LID slot', async () => {
	const out = await pinMoveRig({ link: true, stanzaFrom: A_JID })
	assert.equal(out.pinPN, 'bob1')
	assert.equal(out.pinLID, 'none')
	assert.equal(out.pinDev1, 'none')
	assert.equal(out.upserts, 1)
})

test('HB-1039 addendum 1 (fix320-pin-move-alt-form) (control): a session held under the alternate form still decrypts via fallback', async () => {
	const store = new InMemorySignalStore()
	const alice = new EngineSignalProvider(store)
	const bob = new EngineSignalProvider()
	// The session lives only under the LID slot: it was established
	// before the link was learned.
	await alice.processPeerBundle(A_LID_ID, await bundleFor(bob))
	await bob.processPeerBundle(B_ID, await bundleFor(alice, 100))
	const ct1 = await bob.encryptForPeer(B_ID, buildOutgoing({ text: 'satu' }).protoBytes)
	await alice.decryptFromPeer(A_LID_ID, ct1.kind, ct1.body)
	// A reply clears the pending state so the next ciphertext is a
	// ratchet message against the established alternate session.
	const reply = await alice.encryptForPeer(A_LID_ID, buildOutgoing({ text: 'balas' }).protoBytes)
	await bob.decryptFromPeer(B_ID, reply.kind, reply.body)
	const bobIdk = (await bob.identityKeyPair()).publicKey
	const { port, events, service } = makeService(alice, B_JID)
	port.identity.link(A_JID, A_LID)
	const ct2 = await bob.encryptForPeer(B_ID, buildOutgoing({ text: 'dua' }).protoBytes)
	assert.equal(ct2.kind, 'msg', 'the control ciphertext must be a ratchet message')
	port.inject(incomingFrom(A_JID, 'K1-ctl', ct2))
	await waitFor(() => events.upserts.length === 1, 'fallback upsert')
	assert.equal(events.upserts[0].content.text, 'dua')
	const pinLID = await store.loadPeerIdentity(A_LID_ID)
	assert.ok(eqBytes(pinLID, bobIdk), 'the established alternate pin is unchanged')
	const pinPN = await store.loadPeerIdentity(A_ID)
	assert.equal(pinPN, undefined, 'the fallback writes no new pin at the canonical slot either')
	service.dispose()
})

// ---------- 657: HB-966 addendum 3 ----------

class StaleCurrentStore extends InMemorySignalStore {
	async loadSignedPreKey(keyId) {
		if (keyId === undefined) return super.loadSignedPreKey(1)
		return super.loadSignedPreKey(keyId)
	}
}

test('HB-966 addendum 3 (fix320-spk-mint-probe-cap): the bootstrap heal mints above the live signed pre-key, not over it', async () => {
	const donorA = new EngineSignalProvider()
	const donorB = new EngineSignalProvider()
	const idA = await donorA.identityKeyPair()
	const regA = await donorA.registrationId()
	const idB = await donorB.identityKeyPair()
	const regB = await donorB.registrationId()
	const spk1B = await donorB.generateSignedPreKey(1)
	const spk2A = await donorA.generateSignedPreKey(2)
	const store = new StaleCurrentStore()
	// Genuine stale-current residue: identity B's signed pre-key
	// 1 was saved while B was the stored identity (so the store
	// stamps it as B's and loads it verbatim as superseded),
	// then identity A replaced B and minted its live signed
	// pre-key 2. The stale current read still names id 1, whose
	// signature does not verify under A — the heal must mint
	// above the live id 2, not over it.
	// Batch 3.0.26 amendment (item 74, HB-729 add. 34): the
	// identity record's key set is closed — registrationId
	// is its own store slot, not an identity field the save
	// may silently drop. Seed each registration id through
	// its slot, exactly as the provider does.
	await store.saveIdentity({ publicKey: idB.publicKey, privateKey: idB.privateKey })
	await store.saveRegistrationId(regB)
	await store.saveSignedPreKey({ keyId: 1, keyPair: spk1B.keyPair, signature: spk1B.signature })
	await store.saveIdentity({ publicKey: idA.publicKey, privateKey: idA.privateKey })
	await store.saveRegistrationId(regA)
	await store.saveSignedPreKey({ keyId: 2, keyPair: spk2A.keyPair, signature: spk2A.signature })
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()
	const spk2After = await store.loadSignedPreKey(2)
	assert.ok(eqBytes(spk2After?.keyPair?.publicKey, spk2A.keyPair.publicKey), 'the live signed pre-key 2 must not be overwritten')
	const preKeys = await provider.generatePreKeys(1, 1)
	const peer = new EngineSignalProvider()
	await peer.processPeerBundle(B_ID, {
		registrationId: regA,
		identityKey: idA.publicKey,
		signedPreKey: { keyId: 2, publicKey: spk2A.keyPair.publicKey, signature: spk2A.signature },
		oneTimePreKey: { keyId: preKeys[0].keyId, publicKey: preKeys[0].keyPair.publicKey }
	})
	const ct = await peer.encryptForPeer(B_ID, buildOutgoing({ text: 'k2 halo' }).protoBytes)
	const dec = await attempt(() => provider.decryptFromPeer(A_ID, ct.kind, ct.body))
	assert.ok(dec.ok && includesText(dec.value, 'k2 halo'), 'an in-flight pkmsg built on signed pre-key 2 still decrypts')
})

class NoEnumStore extends InMemorySignalStore {
	constructor() {
		super()
		this.spkMap = new Map()
	}

	async saveSignedPreKey(record) {
		this.spkMap.set(record.keyId, {
			keyId: record.keyId,
			keyPair: {
				publicKey: Uint8Array.from(record.keyPair.publicKey),
				privateKey: Uint8Array.from(record.keyPair.privateKey)
			},
			signature: Uint8Array.from(record.signature)
		})
	}

	async loadSignedPreKey(keyId) {
		const record = keyId === undefined ? this.spkMap.get(1) : this.spkMap.get(keyId)
		if (!record) return undefined
		return {
			keyId: record.keyId,
			keyPair: {
				publicKey: Uint8Array.from(record.keyPair.publicKey),
				privateKey: Uint8Array.from(record.keyPair.privateKey)
			},
			signature: Uint8Array.from(record.signature)
		}
	}
}

const fillNoEnumStore = async (highestId) => {
	const idPair = engine.keyhelper.generateIdentityKeyPair()
	const store = new NoEnumStore()
	store.signedPreKeyIds = undefined
	await store.saveIdentity({
		publicKey: Uint8Array.from(idPair.pubKey),
		privateKey: Uint8Array.from(idPair.privKey)
	})
	await store.saveRegistrationId(1234)
	let highestPub
	for (let i = 1; i <= highestId; i++) {
		const signed = engine.keyhelper.generateSignedPreKey(idPair, i)
		if (i === highestId) highestPub = Uint8Array.from(signed.keyPair.pubKey)
		await store.saveSignedPreKey({
			keyId: i,
			keyPair: { publicKey: Uint8Array.from(signed.keyPair.pubKey), privateKey: Uint8Array.from(signed.keyPair.privKey) },
			signature: Uint8Array.from(signed.signature)
		})
	}
	return { store, highestPub }
}

test('HB-966 addendum 3 (fix320-spk-mint-probe-cap): rotation fails structured instead of overwriting when the probe budget runs out', async () => {
	const { store, highestPub } = await fillNoEnumStore(1003)
	const provider = new EngineSignalProvider(store)
	await assert.rejects(
		provider.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: true }),
		(err) => err instanceof SignalError && err.code === 'signal/signed-pre-key-id-exhausted',
		'an exhausted probe budget is a structured refusal, never a mint over a live id'
	)
	const after = await store.loadSignedPreKey(1003)
	assert.ok(eqBytes(after?.keyPair?.publicKey, highestPub), 'signed pre-key 1003 must survive the refused rotation')
})

test('HB-966 addendum 3 (fix320-spk-mint-probe-cap) (control): rotation mints the first verified-empty id within the probe budget', async () => {
	const { store, highestPub } = await fillNoEnumStore(1001)
	const provider = new EngineSignalProvider(store)
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 0, rotateSignedPreKey: true })
	assert.equal(bundle.signedPreKey.keyId, 1002, 'the mint lands on the first verified-empty id')
	const after = await store.loadSignedPreKey(1001)
	assert.ok(eqBytes(after?.keyPair?.publicKey, highestPub), 'the highest live signed pre-key is untouched')
})

// ---------- 658: HB-1044 addendum 1 ----------

const groupFrameCt = (port, nth) => {
	const frames = port.messages().filter((node) => node.attrs.to === GROUP)
	const node = frames[nth]
	const encNode = node.content.find((child) => child.tag === 'enc')
	return encNode.content
}

const departureRig = async ({ restartProvider = false } = {}) => {
	const aliceStore = new InMemorySignalStore()
	const alice = new EngineSignalProvider(aliceStore)
	const bob = new EngineSignalProvider()
	const carol = new EngineSignalProvider()
	await alice.processPeerBundle(A_ID, await bundleFor(bob))
	await bob.processPeerBundle(B_ID, await bundleFor(alice, 100))
	await alice.processPeerBundle(C_ID, await bundleFor(carol))
	await carol.processPeerBundle(B_ID, await bundleFor(alice, 200))
	const dist0 = (await alice.createGroupSession(GROUP)).distributionMessage
	await bob.processGroupDistribution(GROUP, B_ID, dist0)
	await carol.processGroupDistribution(GROUP, B_ID, dist0)
	const keyIdBefore = (await alice.createGroupSession(GROUP)).keyId
	const first = makeService(alice, B_JID)
	await first.service.send(GROUP, { text: 'grup satu' }, { groupMembers: [A_JID, C_JID] })
	const ct1 = groupFrameCt(first.port, 0)
	const carolCt1 = await attempt(() => carol.decryptFromGroup(GROUP, B_ID, ct1))
	first.service.dispose()
	const aliceAfter = restartProvider ? new EngineSignalProvider(aliceStore) : alice
	const second = makeService(aliceAfter, B_JID)
	await second.service.send(GROUP, { text: 'grup dua' }, { groupMembers: [A_JID] })
	const ct2 = groupFrameCt(second.port, 0)
	const distributionFrames = second.port.messages().filter((node) => node.attrs.to === A_JID)
	const keyIdAfter = (await aliceAfter.createGroupSession(GROUP)).keyId
	second.service.dispose()
	const carolCt2 = await attempt(() => carol.decryptFromGroup(GROUP, B_ID, ct2))
	return { carolCt1, carolCt2, ct2, distributionFrames, keyIdBefore, keyIdAfter, bob, aliceAfter }
}

test('HB-1044 addendum 1 (fix320-group-departure-restart): a departure during downtime rotates the chain after a service restart', async () => {
	const out = await departureRig()
	assert.ok(out.carolCt1.ok && includesText(out.carolCt1.value, 'grup satu'), 'the member decrypts while still a member')
	assert.notEqual(out.keyIdAfter, out.keyIdBefore, 'the persisted holder snapshot must trigger rotation after restart')
	assert.equal(out.carolCt2.ok, false, 'the departed member must not decrypt post-restart ciphertext')
	assert.equal(out.carolCt2.code, 'signal/no-sender-key')
	// The remaining member is re-supplied under the rotated chain
	// and decrypts once the distribution reaches it.
	assert.equal(out.distributionFrames.length, 1, 'the remaining member receives the rotated distribution')
	const frame = out.distributionFrames[0]
	const encNode = frame.content.find((child) => child.tag === 'enc')
	const plaintext = await out.bob.decryptFromPeer(B_ID, encNode.attrs.type, encNode.content)
	const parsed = parseMessageProto(plaintext)
	assert.ok('senderKeyDistribution' in parsed.content, 'the frame carries the sender-key distribution')
	await out.bob.processGroupDistribution(GROUP, B_ID, parsed.content.senderKeyDistribution.distribution)
	const bobCt2 = await attempt(() => out.bob.decryptFromGroup(GROUP, B_ID, out.ct2))
	assert.ok(bobCt2.ok && includesText(bobCt2.value, 'grup dua'), 'the remaining member decrypts under the rotated chain')
})

test('HB-1044 addendum 1 (fix320-group-departure-restart): the holder snapshot survives a provider restart over the same store', async () => {
	const out = await departureRig({ restartProvider: true })
	assert.notEqual(out.keyIdAfter, out.keyIdBefore, 'rotation must trigger from the store-persisted snapshot')
	assert.equal(out.carolCt2.ok, false)
	assert.equal(out.carolCt2.code, 'signal/no-sender-key')
})

test('HB-1044 addendum 1 (fix320-group-departure-restart) (control): stable membership across a restart does not rotate', async () => {
	const alice = new EngineSignalProvider()
	const bob = new EngineSignalProvider()
	const carol = new EngineSignalProvider()
	await alice.processPeerBundle(A_ID, await bundleFor(bob))
	await bob.processPeerBundle(B_ID, await bundleFor(alice, 100))
	await alice.processPeerBundle(C_ID, await bundleFor(carol))
	await carol.processPeerBundle(B_ID, await bundleFor(alice, 200))
	const dist0 = (await alice.createGroupSession(GROUP)).distributionMessage
	await bob.processGroupDistribution(GROUP, B_ID, dist0)
	await carol.processGroupDistribution(GROUP, B_ID, dist0)
	const keyIdBefore = (await alice.createGroupSession(GROUP)).keyId
	const first = makeService(alice, B_JID)
	await first.service.send(GROUP, { text: 'grup satu' }, { groupMembers: [A_JID, C_JID] })
	first.service.dispose()
	const second = makeService(alice, B_JID)
	await second.service.send(GROUP, { text: 'grup dua' }, { groupMembers: [A_JID, C_JID] })
	const ct2 = groupFrameCt(second.port, 0)
	const keyIdAfter = (await alice.createGroupSession(GROUP)).keyId
	second.service.dispose()
	assert.equal(keyIdAfter, keyIdBefore, 'no departure, no rotation')
	const carolCt2 = await attempt(() => carol.decryptFromGroup(GROUP, B_ID, ct2))
	assert.ok(carolCt2.ok && includesText(carolCt2.value, 'grup dua'), 'a continuing member keeps decrypting')
})

// ---------- 659: HB-1045 addendum 1 ----------

const beBytes = (value, length) => {
	const out = new Uint8Array(length)
	let remaining = value
	for (let i = length - 1; i >= 0; i--) {
		out[i] = remaining & 0xff
		remaining = Math.floor(remaining / 256)
	}
	return out
}

const staleResetRig = async (sessionSlot) => {
	const alice = new EngineSignalProvider()
	const bob1 = new EngineSignalProvider()
	await alice.processPeerBundle(sessionSlot, await bundleFor(bob1))
	await bob1.processPeerBundle(B_ID, await bundleFor(alice, 100))
	const reg1 = await bob1.registrationId()
	const { port, events, service } = makeService(alice, B_JID)
	port.identity.link(A_JID, A_LID)
	const sent = await service.send(A_JID, { text: 'k4 halo' })
	const framesBefore = port.messages().length
	let bob2 = new EngineSignalProvider()
	for (let i = 0; i < 8 && (await bob2.registrationId()) === reg1; i++) bob2 = new EngineSignalProvider()
	const reg2 = await bob2.registrationId()
	port.inject({
		tag: 'receipt',
		attrs: { type: 'retry', from: A_JID, id: sent.id },
		content: [{ tag: 'registration', attrs: {}, content: beBytes(reg2, 4) }]
	})
	await settle()
	const info = await alice.peerSessionInfo(sessionSlot)
	const out = {
		framesBefore,
		framesAfter: port.messages().length,
		sessionAfter: info === undefined ? 'gone' : 'present',
		retryNotFound: events.retryNotFound.length
	}
	service.dispose()
	return out
}

test('HB-1045 addendum 1 (fix320-stale-reset-alt-slots): the stale-registration reset clears the alternate-form session slot', async () => {
	const out = await staleResetRig(A_LID_ID)
	assert.equal(out.sessionAfter, 'gone', 'the LID-slot session must not survive the reset')
	assert.equal(out.framesAfter, out.framesBefore, 'no re-send goes out under the stale session')
})

test('HB-1045 addendum 1 (fix320-stale-reset-alt-slots) (control): the canonical-slot session still resets', async () => {
	const out = await staleResetRig(A_ID)
	assert.equal(out.sessionAfter, 'gone')
	assert.equal(out.framesAfter, out.framesBefore)
})

// ---------- 660: HB-1048 ----------

// The sender chain is parked directly at iteration 1002 through
// the store: encrypting 1002 messages to get there costs minutes
// of per-save state validation and proves nothing extra — the
// ciphertext, distribution and decrypts under test all run
// through the real provider paths.
const chainJumpRig = async () => {
	const aliceStore = new InMemorySignalStore()
	const alice = new EngineSignalProvider(aliceStore)
	const bob = new EngineSignalProvider()
	const signing = engine.curve.generateKeyPair()
	const keyId = 424242
	const chainKey0 = new Uint8Array(32).fill(9)
	const encodeDist = (iteration, chainKey) =>
		enc.encode(
			JSON.stringify({
				v: 1,
				keyId,
				iteration,
				chainKey: Buffer.from(chainKey).toString('base64'),
				signingPublicKey: Buffer.from(signing.pubKey).toString('base64')
			})
		)
	const dist0 = encodeDist(0, chainKey0)
	let chainKey = chainKey0
	for (let i = 0; i < 1002; i++) {
		chainKey = new Uint8Array(engine.crypto.calculateMAC(Buffer.from(chainKey), Buffer.from([0x02])))
	}
	await aliceStore.saveSenderKeyState(`own:${GROUP}`, {
		keyId,
		iteration: 1002,
		chainKey,
		signingPublicKey: new Uint8Array(signing.pubKey),
		signingPrivateKey: new Uint8Array(signing.privKey),
		skippedMessageKeys: [],
		distributionMessage: dist0
	})
	await bob.processGroupDistribution(GROUP, B_ID, dist0)
	const jumpedCt = await alice.encryptForGroup(GROUP, buildOutgoing({ text: 'k5 jumped' }).protoBytes)
	const dec1 = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, jumpedCt))
	const distNow = (await alice.createGroupSession(GROUP)).distributionMessage
	const heal = await attempt(() => bob.processGroupDistribution(GROUP, B_ID, distNow))
	const dec2 = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, jumpedCt))
	const nextCt = await alice.encryptForGroup(GROUP, buildOutgoing({ text: 'k5 next' }).protoBytes)
	const dec3 = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, nextCt))
	return { dec1, heal, dec2, dec3 }
}

test('HB-1048 (fix320-group-chain-jump-heal): a fresh distribution resyncs a receiver more than one jump window behind', async () => {
	const out = await chainJumpRig()
	assert.equal(out.dec1.ok, false, 'the in-chain jump cap still refuses the ciphertext itself')
	assert.ok(out.heal.ok, 'the fresh distribution must be accepted as a resync')
	assert.ok(out.dec2.ok && includesText(out.dec2.value, 'k5 jumped'), 'the jumped-over message decrypts from the resynced chain')
	assert.ok(out.dec3.ok && includesText(out.dec3.value, 'k5 next'), 'the chain keeps decrypting after the resync')
})

test('HB-1048 (fix320-group-chain-jump-heal) (control): a small jump still decrypts and heals through the verified re-delivery', async () => {
	const alice = new EngineSignalProvider()
	const bob = new EngineSignalProvider()
	const dist0 = (await alice.createGroupSession(GROUP)).distributionMessage
	await bob.processGroupDistribution(GROUP, B_ID, dist0)
	let lastCt
	for (let i = 0; i < 5; i++) {
		lastCt = await alice.encryptForGroup(GROUP, buildOutgoing({ text: `k5 m${i}` }).protoBytes)
	}
	// A jump inside the window decrypts directly, buffering the
	// skipped keys; the re-delivered distribution then verifies
	// against the advanced chain and the next message decrypts.
	const dec1 = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, lastCt))
	assert.ok(dec1.ok && includesText(dec1.value, 'k5 m4'), 'a small jump decrypts without any distribution')
	const distNow = (await alice.createGroupSession(GROUP)).distributionMessage
	const heal = await attempt(() => bob.processGroupDistribution(GROUP, B_ID, distNow))
	assert.ok(heal.ok, 'the verified re-delivery is accepted')
	const nextCt = await alice.encryptForGroup(GROUP, buildOutgoing({ text: 'k5 next' }).protoBytes)
	const dec2 = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, nextCt))
	assert.ok(dec2.ok && includesText(dec2.value, 'k5 next'))
})

test('HB-1048 (fix320-group-chain-jump-heal): a distribution beyond the resync stepping budget still replaces the chain state', async () => {
	const alice = new EngineSignalProvider()
	const bob = new EngineSignalProvider()
	const dist0 = (await alice.createGroupSession(GROUP)).distributionMessage
	await bob.processGroupDistribution(GROUP, B_ID, dist0)
	const parsed0 = JSON.parse(dec.decode(dist0))
	// Step the chain key far past any stepping budget and hand the
	// receiver a distribution at that iteration: the resync
	// replaces the stored chain instead of refusing it.
	let chainKey = new Uint8Array(Buffer.from(parsed0.chainKey, 'base64'))
	const farIteration = 200_000
	for (let i = 0; i < farIteration; i++) {
		chainKey = new Uint8Array(engine.crypto.calculateMAC(Buffer.from(chainKey), Buffer.from([0x02])))
	}
	const farDistribution = enc.encode(
		JSON.stringify({
			v: 1,
			keyId: parsed0.keyId,
			iteration: farIteration,
			chainKey: Buffer.from(chainKey).toString('base64'),
			signingPublicKey: parsed0.signingPublicKey
		})
	)
	const heal = await attempt(() => bob.processGroupDistribution(GROUP, B_ID, farDistribution))
	assert.ok(heal.ok, 'a far-ahead distribution is a resync, not a refusal')
	// The replaced state is live: a further distribution one step
	// ahead is accepted against it.
	const nextKey = new Uint8Array(engine.crypto.calculateMAC(Buffer.from(chainKey), Buffer.from([0x02])))
	const nextDistribution = enc.encode(
		JSON.stringify({
			v: 1,
			keyId: parsed0.keyId,
			iteration: farIteration + 1,
			chainKey: Buffer.from(nextKey).toString('base64'),
			signingPublicKey: parsed0.signingPublicKey
		})
	)
	const heal2 = await attempt(() => bob.processGroupDistribution(GROUP, B_ID, nextDistribution))
	assert.ok(heal2.ok)
	// A forked chain key inside the stepping budget still refuses:
	// resync trust starts only where verification cannot reach.
	const forkedDistribution = enc.encode(
		JSON.stringify({
			v: 1,
			keyId: parsed0.keyId,
			iteration: farIteration + 2,
			chainKey: Buffer.from(new Uint8Array(32).fill(7)).toString('base64'),
			signingPublicKey: parsed0.signingPublicKey
		})
	)
	const forked = await attempt(() => bob.processGroupDistribution(GROUP, B_ID, forkedDistribution))
	assert.equal(forked.ok, false)
	assert.equal(forked.code, 'signal/distribution-mismatch')
})

test('HB-1039/HB-966/HB-1044/HB-1045/HB-1048: no unhandled rejections leaked', () => {
	assert.equal(unhandled, 0)
})
