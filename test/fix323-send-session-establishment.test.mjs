// fix323-send-session-establishment.test.mjs — HB-1056 regression.
//
// The 1:1 send path never fetched a peer bundle from the server:
// a first send to a peer who had never messaged us failed
// permanently with 'messages/no-session' and a dead letter, with
// zero iq attempts. The send path now fetches the device's
// bundle over the recorded encrypt iq, processes it, and sends;
// a failed fetch keeps the permanent verdict (and announces
// itself), and the group distribution path establishes the same
// way. Fully offline: a fake port answers the bundle iq from
// real engine providers.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'

const ME_JID = '628999@s.whatsapp.net'
const ME_ID = '628999'
const PEER_JID = '628111@s.whatsapp.net'
const GROUP = '120363001@g.us'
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
	constructor(signal, bundlesByJid, { failFetch = false } = {}) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.bundlesByJid = bundlesByJid
		this.failFetch = failFetch
		this.queryCalls = []
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async query(node) {
		this.queryCalls.push(node)
		if (this.failFetch) {
			throw new KernelError('iq/error', 'the server refused the bundle fetch')
		}

		const keyNode = node.content?.find((child) => child.tag === 'key')
		const jid = keyNode?.attrs?.jid
		const bundle = this.bundlesByJid.get(jid)
		if (bundle === undefined) {
			return { tag: 'iq', attrs: { id: node.attrs.id ?? 'q1', type: 'result' }, content: [] }
		}

		return bundleReply(node, jid, bundle)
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

const makeRig = async ({ failFetch = false } = {}) => {
	const sender = new EngineSignalProvider()
	const peer = new EngineSignalProvider()
	const bundles = new Map([[PEER_JID, await bundleFor(peer, 100)]])
	const port = new FakePort(sender, bundles, { failFetch })
	const bus = new TypedBus()
	const fetchFailures = []
	bus.on('messages.bundle-fetch-failed', (e) => fetchFailures.push(e))
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	return { sender, peer, port, bus, service, fetchFailures }
}

test('HB-1056: a first send to a new peer fetches the bundle and delivers a pkmsg', async () => {
	const rig = await makeRig()
	const { peer, port, service } = rig
	try {
		const sent = await service.send(PEER_JID, { text: 'halo pertama' }, { messageId: 'FIRST-1' })
		assert.equal(sent.id, 'FIRST-1')
		assert.equal(port.queryCalls.length, 1, 'exactly one bundle fetch iq')
		assert.equal(port.queryCalls[0].attrs.xmlns, 'encrypt')
		assert.equal(port.queryCalls[0].attrs.type, 'get')

		const stanza = port.messages().find((n) => n.attrs.id === 'FIRST-1')
		const enc = stanza.content.find((c) => c.tag === 'enc')
		assert.equal(enc.attrs.type, 'pkmsg', 'the established session opens with a pre-key message')
		const plain = await peer.decryptFromPeer(ME_ID, enc.attrs.type, enc.content)
		assert.equal(parseMessageProto(plain).content.text, 'halo pertama', 'the peer opens the first send')

		// The session now exists: a second send fetches nothing.
		await service.send(PEER_JID, { text: 'kedua' }, { messageId: 'FIRST-2' })
		assert.equal(port.queryCalls.length, 1, 'no second fetch once the session stands')
		assert.equal(service.deadLetters().length, 0)
	} finally {
		service.dispose()
	}
})

test('HB-1056: a failed fetch keeps the permanent no-session verdict, announced', async () => {
	const rig = await makeRig({ failFetch: true })
	const { port, service, fetchFailures } = rig
	try {
		await assert.rejects(
			service.send(PEER_JID, { text: 'halo' }, { messageId: 'FAIL-1' }),
			(err) => err instanceof KernelError && err.code === 'messages/no-session',
			'the send fails permanently, not as a hang or a raw throw'
		)
		assert.equal(port.messages().length, 0, 'no frame left')
		assert.equal(service.deadLetters().length, 1, 'the failure dead-letters observably')
		assert.equal(service.deadLetters()[0].errorCode, 'messages/no-session')
		assert.ok(fetchFailures.length >= 1, 'the fetch failure is announced')
		assert.equal(fetchFailures[0].peerId, '628111.0')
	} finally {
		service.dispose()
	}
})

test('HB-1056: a port without query keeps the pre-existing caller-driven establishment', async () => {
	const sender = new EngineSignalProvider()
	const peer = new EngineSignalProvider()
	const port = new FakePort(sender, new Map())
	delete port.query
	port.query = undefined
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	try {
		await assert.rejects(
			service.send(PEER_JID, { text: 'halo' }, { messageId: 'NOQ-1' }),
			(err) => err instanceof KernelError && err.code === 'messages/no-session',
			'no query surface: the old permanent verdict, no crash'
		)
		// The caller-supplied bundle path still works.
		await service.send(PEER_JID, { text: 'halo' }, { messageId: 'NOQ-2', peerBundle: await bundleFor(peer, 300) })
		assert.equal(port.messages().length, 1)
	} finally {
		service.dispose()
	}
})

test('HB-1056: fetchPeerBundle is a public surface answering the parsed bundle', async () => {
	const rig = await makeRig()
	const { peer, service } = rig
	try {
		const bundle = await service.fetchPeerBundle(PEER_JID)
		assert.equal(bundle.registrationId, await peer.registrationId())
		assert.equal(bundle.signedPreKey.keyId, 1)
		assert.ok(bundle.oneTimePreKey !== undefined)
		await assert.rejects(
			service.fetchPeerBundle('abc@s.whatsapp.net'),
			(err) => err instanceof KernelError && err.code === 'messages/invalid-input',
			'a ghost address is refused structurally'
		)
	} finally {
		service.dispose()
	}
})

test('HB-1056: group distribution establishes a member session from a fetched bundle', async () => {
	const rig = await makeRig()
	const { peer, port, service } = rig
	try {
		await service.send(GROUP, { text: 'halo grup' }, { messageId: 'G-FIRST', groupMembers: [PEER_JID] })
		assert.equal(port.queryCalls.length, 1, 'the member bundle was fetched')
		const distribution = port.messages().find((n) => n.attrs.to === PEER_JID)
		assert.ok(distribution !== undefined, 'the distribution stanza left')
		const enc = distribution.content.find((c) => c.tag === 'enc')
		assert.equal(enc.attrs.type, 'pkmsg')
		const plain = await peer.decryptFromPeer(ME_ID, enc.attrs.type, enc.content)
		const parsed = parseMessageProto(plain)
		assert.ok(parsed.content.senderKeyDistribution !== undefined, 'the member receives the sender-key distribution')
		const groupStanza = port.messages().find((n) => n.attrs.id === 'G-FIRST')
		const groupEnc = groupStanza.content.find((c) => c.tag === 'enc')
		await peer.processGroupDistribution(GROUP, ME_ID, parsed.content.senderKeyDistribution.distribution)
		const groupPlain = await peer.decryptFromGroup(GROUP, ME_ID, groupEnc.content)
		assert.equal(parseMessageProto(groupPlain).content.text, 'halo grup', 'the member opens the group message')
	} finally {
		service.dispose()
	}
})
