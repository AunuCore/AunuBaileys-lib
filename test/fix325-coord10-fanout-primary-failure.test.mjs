// fix325-coord10-fanout-primary-failure.test.mjs —
// batch 3.0.25 COORD10 item 355 (HB-1057 addendum 7).
//
// The 1:1 fan-out isolated every device failure alike: when
// the peer's PRIMARY device failed but a companion took the
// message, the send resolved with no dead letter — recorded
// as sent while the device the account reads on never
// received it. A primary-device failure is now the send's
// failure (retry budget, then an observable dead letter);
// companion failures stay isolated and announced.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'

const ME_JID = '628999@s.whatsapp.net'
const PEER_JID = '628111@s.whatsapp.net'
const PEER_D1 = '628111:1@s.whatsapp.net'
const PEER_D2 = '628111:2@s.whatsapp.net'
const instantSleep = async () => {}

const u32be = (value) => {
	const out = new Uint8Array(4)
	new DataView(out.buffer).setUint32(0, value)
	return out
}

const u24be = (value) => Uint8Array.of((value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff)

const rawKey = (key) => (key.length === 33 && key[0] === 0x05 ? key.subarray(1) : key)

const bundleFor = async (provider, preKeyStart) => {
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

const bundleReply = (node, jid, bundle) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id ?? 'q1', type: 'result', from: 's.whatsapp.net' },
	content: [
		{
			tag: 'list',
			attrs: {},
			content: [
				{
					tag: 'user',
					attrs: { jid },
					content: [
						{ tag: 'registration', attrs: {}, content: u32be(bundle.registrationId) },
						{ tag: 'type', attrs: {}, content: Uint8Array.of(5) },
						{ tag: 'identity', attrs: {}, content: rawKey(bundle.identityKey) },
						{
							tag: 'skey',
							attrs: {},
							content: [
								{ tag: 'id', attrs: {}, content: u24be(bundle.signedPreKey.keyId) },
								{ tag: 'value', attrs: {}, content: rawKey(bundle.signedPreKey.publicKey) },
								{ tag: 'signature', attrs: {}, content: bundle.signedPreKey.signature }
							]
						},
						{
							tag: 'key',
							attrs: {},
							content: [
								{ tag: 'id', attrs: {}, content: u24be(bundle.oneTimePreKey.keyId) },
								{ tag: 'value', attrs: {}, content: rawKey(bundle.oneTimePreKey.publicKey) }
							]
						}
					]
				}
			]
		}
	]
})

class FakePort {
	constructor(signal, bundlesByJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.bundlesByJid = bundlesByJid
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async query(node) {
		const jid = node.content?.find((child) => child.tag === 'key')?.attrs?.jid
		const bundle = this.bundlesByJid.get(jid)
		return bundle === undefined
			? { tag: 'iq', attrs: { id: node.attrs.id ?? 'q1', type: 'result' }, content: [] }
			: bundleReply(node, jid, bundle)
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
		return { me: { id: ME_JID } }
	}

	messages() {
		return this.sent.filter((node) => node.tag === 'message')
	}
}

const makeRig = async () => {
	const sender = new EngineSignalProvider()
	const devices = new Map([
		[PEER_JID, new EngineSignalProvider()],
		[PEER_D1, new EngineSignalProvider()],
		[PEER_D2, new EngineSignalProvider()]
	])
	const bundles = new Map()
	let start = 100
	for (const [jid, provider] of devices) {
		bundles.set(jid, await bundleFor(provider, start))
		start += 100
	}

	const port = new FakePort(sender, bundles)
	const bus = new TypedBus()
	const fanoutFailures = []
	bus.on('messages.fanout-failed', (e) => fanoutFailures.push(e))
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	return { sender, devices, port, bus, service, fanoutFailures }
}

test('item 355 / HB-1057 add. 7: a primary-device failure fails the send with a dead letter', async () => {
	const { port, service, fanoutFailures } = await makeRig()
	try {
		// The primary device's bundle is withdrawn: its
		// session can never be established, while the
		// companion's can. The send must not resolve on the
		// companion copy alone.
		port.bundlesByJid.delete(PEER_JID)
		service.noteDevices(PEER_JID, [PEER_JID, PEER_D1])
		await assert.rejects(
			service.send(PEER_JID, { text: 'halo primer' }, { messageId: 'PRI-1' }),
			(err) => err instanceof KernelError && err.code === 'messages/no-session',
			'the primary failure is the send verdict'
		)
		assert.equal(port.messages().length, 0, 'no stanza left on the companion copy alone')
		assert.equal(service.deadLetters().length, 1, 'the failure lands in the dead-letter list')
		assert.ok(fanoutFailures.some((failure) => failure.device === PEER_JID), 'the primary failure is announced')
	} finally {
		service.dispose()
	}
})

test('item 355 control: a companion failure stays isolated and the send lands', async () => {
	const { port, service, fanoutFailures } = await makeRig()
	try {
		port.bundlesByJid.delete(PEER_D2)
		service.noteDevices(PEER_JID, [PEER_JID, PEER_D1, PEER_D2])
		await service.send(PEER_JID, { text: 'halo sebagian' }, { messageId: 'PRI-2' })
		const stanza = port.messages().find((n) => n.attrs.id === 'PRI-2')
		assert.ok(stanza !== undefined, 'the stanza left')
		const participants = stanza.content.find((c) => c.tag === 'participants')?.content ?? []
		assert.equal(participants.length, 2, 'the reachable devices are addressed')
		assert.equal(fanoutFailures.length, 1)
		assert.equal(fanoutFailures[0].device, PEER_D2)
		assert.equal(service.deadLetters().length, 0, 'a companion-only partial fan-out is a delivery')
	} finally {
		service.dispose()
	}
})

test('item 355 control: an addressed-companion failure with a healthy primary still lands', async () => {
	const { port, service } = await makeRig()
	try {
		// Address the companion directly; its bundle is gone
		// but the primary device takes the message — the
		// account received it on its main device.
		port.bundlesByJid.delete(PEER_D1)
		service.noteDevices(PEER_JID, [PEER_JID, PEER_D1])
		await service.send(PEER_D1, { text: 'halo utama' }, { messageId: 'PRI-3' })
		const stanza = port.messages().find((n) => n.attrs.id === 'PRI-3')
		assert.ok(stanza !== undefined, 'the stanza left')
		const participants = stanza.content.find((c) => c.tag === 'participants')?.content ?? []
		assert.equal(participants.length, 1)
		assert.equal(participants[0].attrs.jid, PEER_JID, 'the primary device is addressed')
		assert.equal(service.deadLetters().length, 0)
	} finally {
		service.dispose()
	}
})
