// secureMetaServiceLabel inbound recovery + interop recognition.
//
// The label is not a proto field: on the wire its only proto trace is
// the messageSecret stamp it forces. These tests pin the recorded
// recovery chain end to end —
//   1. the parser infers the label from a stamp on a kind that does
//      not stamp for its own reasons (and never infers it for kinds
//      that do),
//   2. a relay of a labelled message rebuilds the <biz> requirement
//      and the stamp without the caller restating the option,
//   3. the inbound commit restores the label onto the stored record,
//   4. a committed inbound message from an interop JID is re-emitted
//      on the service bus as an 'interop' event (and a normal JID
//      message is not).
// Every test fails against the pre-fix build. All offline, against
// the built dist output.

import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing, relayOutgoing } from '../dist/esm/services/content.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const A_ID = '628111'
const B_ID = '628222'
const INTEROP_JID = '2-628333@interop'
const INTEROP_PEER_ID = '2-628333'
const secret = new Uint8Array(randomBytes(32))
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

// ---- (a) parser inference ---------------------------------------------------

test('parser: a labelled plain-text proto parses back with the label and the secret', () => {
	const built = buildOutgoing({ text: 'berlabel' }, { secureMetaServiceLabel: true })
	assert.equal(built.requiresBiz, true)
	const parsed = parseMessageProto(built.protoBytes)
	assert.equal(parsed.secureMetaServiceLabel, true, 'the parser must recover the label from the forced stamp')
	assert.deepEqual(parsed.messageSecret, built.messageSecret, 'the stamped secret must round-trip')
	assert.deepEqual(parsed.content, { text: 'berlabel' })
})

test('parser: a plain text without the label infers nothing', () => {
	const built = buildOutgoing({ text: 'tanpa label' })
	assert.equal(built.messageSecret, undefined)
	const parsed = parseMessageProto(built.protoBytes)
	assert.equal(parsed.secureMetaServiceLabel, undefined)
	assert.equal(parsed.messageSecret, undefined)
})

test('parser: a biz-required kind with a stamped secret is not inferred as labelled', () => {
	const built = buildOutgoing(
		{ interactive: { bodyText: 'Kartu', buttons: [{ name: 'cta', paramsJson: '{"id":"p1"}' }] } },
		{ messageSecret: secret }
	)
	const parsed = parseMessageProto(built.protoBytes)
	assert.deepEqual(parsed.messageSecret, secret, 'the biz stamp itself must still round-trip')
	assert.equal(
		parsed.secureMetaServiceLabel,
		undefined,
		'an interactive message stamps for its own reasons — no label may be inferred'
	)
})

// ---- (b) relay carries the label ---------------------------------------------

test('relay: relaying a labelled message without options rebuilds the biz requirement and the stamp', () => {
	const built = buildOutgoing({ text: 'berlabel' }, { secureMetaServiceLabel: true })
	const relayed = relayOutgoing(built.protoBytes)
	assert.equal(relayed.requiresBiz, true, 'the relay must rebuild the <biz> requirement from the recovered label')
	assert.deepEqual(relayed.messageSecret, built.messageSecret, 'the relay must preserve the stamped secret')
	const parsed = parseMessageProto(relayed.protoBytes)
	assert.equal(parsed.secureMetaServiceLabel, true)
	assert.deepEqual(parsed.content, { text: 'berlabel' })

	const plain = relayOutgoing(buildOutgoing({ text: 'tanpa label' }).protoBytes)
	assert.equal(plain.requiresBiz, false, 'a relay of a plain message must not gain the biz requirement')
	assert.equal(plain.messageSecret, undefined)
})

// ---- two-service rig (the massive-hb533-addendum pattern) --------------------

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

	async sendNodeTracked(node) {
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

const pairedServices = async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 100))
	const portA = new FakePort(a, A_JID)
	const busA = new TypedBus()
	const serviceA = new MessagesService(portA, busA, { sleep: instantSleep })
	serviceA.start()
	const portB = new FakePort(b, B_JID)
	const busB = new TypedBus()
	const upsertsB = []
	const interopB = []
	busB.on('messages.upsert', ({ message }) => upsertsB.push(message))
	busB.on('interop', (event) => interopB.push(event))
	const serviceB = new MessagesService(portB, busB, { sleep: instantSleep })
	serviceB.start()
	return { a, b, portA, busA, serviceA, portB, busB, serviceB, upsertsB, interopB }
}

const stampFrom = (node, fromJid) => ({ ...node, attrs: { ...node.attrs, from: fromJid } })

// ---- (c) inbound commit restores the label -----------------------------------

test('commit: B stores the secure-meta label of a labelled inbound message, and none for a plain one', async () => {
	const { portA, serviceA, portB, serviceB, upsertsB, interopB } = await pairedServices()
	try {
		await serviceA.send(B_JID, { text: 'berlabel' }, { messageId: 'LBL-1', secureMetaServiceLabel: true })
		portB.inject(stampFrom(portA.messagesTo(B_JID)[0], A_JID))
		await waitFor(() => upsertsB.length === 1, 'B upserts the labelled message')
		const stored = serviceB.messageStore.get(A_JID, 'LBL-1')
		assert.equal(stored?.secureMetaServiceLabel, true, "B's inbound commit must restore the label onto the stored record")
		assert.equal(upsertsB[0]?.secureMetaServiceLabel, true, 'the upserted record carries the label too')

		await serviceA.send(B_JID, { text: 'tanpa label' }, { messageId: 'LBL-PLAIN' })
		portB.inject(stampFrom(portA.messagesTo(B_JID)[1], A_JID))
		await waitFor(() => upsertsB.length === 2, 'B upserts the plain message')
		const plainStored = serviceB.messageStore.get(A_JID, 'LBL-PLAIN')
		assert.equal(plainStored?.secureMetaServiceLabel, undefined, 'a plain message must store no label')
		assert.equal(interopB.length, 0, 'normal JID traffic fires no interop event')
	} finally {
		serviceA.dispose()
		serviceB.dispose()
	}
})

// ---- (d) interop recognition ---------------------------------------------------

test('interop: an inbound message from an interop JID fires a bus interop event; a normal one does not', async () => {
	const x = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await x.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(INTEROP_PEER_ID, await bundleFor(x, 100))
	const portB = new FakePort(b, B_JID)
	const busB = new TypedBus()
	const upsertsB = []
	const interopB = []
	busB.on('messages.upsert', ({ message }) => upsertsB.push(message))
	busB.on('interop', (event) => interopB.push(event))
	const serviceB = new MessagesService(portB, busB, { sleep: instantSleep })
	serviceB.start()
	try {
		const proto = buildOutgoing({ text: 'halo dari interop' }).protoBytes
		const encrypted = await x.encryptForPeer(B_ID, proto)
		portB.inject({
			tag: 'message',
			attrs: { from: INTEROP_JID, id: 'INT-1' },
			content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: encrypted.body }]
		})
		await waitFor(() => upsertsB.length === 1, 'B upserts the interop message')
		await waitFor(() => interopB.length === 1, 'B fires the interop event')
		assert.equal(interopB[0]?.type, 'message')
		assert.equal(interopB[0]?.payload?.id, 'INT-1', 'the payload is the committed stored message')
		assert.equal(interopB[0]?.payload?.from, INTEROP_JID)
		assert.deepEqual(interopB[0]?.payload?.content, { text: 'halo dari interop' })
	} finally {
		serviceB.dispose()
	}
})
