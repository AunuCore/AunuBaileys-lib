// fix323-send-device-fanout.test.mjs — HB-1057 regression.
//
// A 1:1 send encrypted for exactly one device slot: companion
// devices of the peer never received the primary copy, our own
// companion devices never saw our sent messages, and a status
// post was refused outright. Sends now fan out per device under
// <participants> (one <to> entry per device, each under its own
// session), own devices receive a deviceSentMessage copy, and
// status@broadcast posts fan out to the named audience. Fully
// offline: real engine providers per device behind a fake port
// that answers bundle fetches.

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
const OWN_COMPANION_JID = '628999:7@s.whatsapp.net'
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
		this.queryCalls = []
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async query(node) {
		this.queryCalls.push(node)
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
		[PEER_D2, new EngineSignalProvider()],
		[OWN_COMPANION_JID, new EngineSignalProvider()]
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

const participantsOf = (stanza) => stanza.content.find((c) => c.tag === 'participants')?.content ?? []

const entryFor = (stanza, jid) => participantsOf(stanza).find((entry) => entry.attrs.jid === jid)

const decryptEntry = async (provider, entry) => {
	const enc = entry.content.find((c) => c.tag === 'enc')
	return parseMessageProto(await provider.decryptFromPeer(ME_ID, enc.attrs.type, enc.content))
}

test('HB-1057: a 1:1 send fans out to every peer device under <participants>', async () => {
	const rig = await makeRig()
	const { devices, port, service, fanoutFailures } = rig
	try {
		service.noteDevices(PEER_JID, [PEER_JID, PEER_D1, PEER_D2])
		await service.send(PEER_JID, { text: 'halo semua perangkat' }, { messageId: 'FAN-1' })
		const stanza = port.messages().find((n) => n.attrs.id === 'FAN-1')
		assert.equal(stanza.content.some((c) => c.tag === 'enc'), false, 'no bare enc beside the participants node')
		assert.equal(participantsOf(stanza).length, 3, 'one entry per peer device')
		for (const [jid, provider] of devices) {
			if (jid === OWN_COMPANION_JID) {
				continue
			}

			const entry = entryFor(stanza, jid)
			assert.ok(entry !== undefined, `an entry names ${jid}`)
			const parsed = await decryptEntry(provider, entry)
			assert.equal(parsed.content.text, 'halo semua perangkat', `${jid} opens its own copy`)
		}

		assert.equal(fanoutFailures.length, 0)
		assert.equal(port.queryCalls.length, 3, 'each device session was established by fetch')
	} finally {
		service.dispose()
	}
})

test('HB-1057: own companion devices receive a deviceSentMessage copy', async () => {
	const rig = await makeRig()
	const { devices, port, service } = rig
	try {
		await service.send(PEER_JID, { text: 'terkirim dari utama' }, { messageId: 'OWN-1', ownDevices: [ME_JID, OWN_COMPANION_JID] })
		const stanza = port.messages().find((n) => n.attrs.id === 'OWN-1')
		const ownEntry = entryFor(stanza, OWN_COMPANION_JID)
		assert.ok(ownEntry !== undefined, 'the own companion is a participants entry')
		assert.equal(entryFor(stanza, ME_JID), undefined, 'the sending device itself gets no copy')
		const parsed = await decryptEntry(devices.get(OWN_COMPANION_JID), ownEntry)
		assert.equal(parsed.content.text, 'terkirim dari utama', 'the companion opens the copy')
		assert.equal(parsed.deviceSentTo, PEER_JID, 'the copy names the destination chat')
	} finally {
		service.dispose()
	}
})

test('HB-1057: a status post fans out to the audience devices', async () => {
	const rig = await makeRig()
	const { devices, port, service } = rig
	try {
		service.noteDevices(PEER_JID, [PEER_JID, PEER_D1])
		const sent = await service.send('status@broadcast', { text: 'status pagi' }, { messageId: 'ST-1', statusAudience: [PEER_JID] })
		assert.equal(sent.chatId, 'status@broadcast')
		const stanza = port.messages().find((n) => n.attrs.id === 'ST-1')
		assert.equal(stanza.attrs.to, 'status@broadcast')
		assert.equal(participantsOf(stanza).length, 2, 'the audience account expanded to its devices')
		for (const jid of [PEER_JID, PEER_D1]) {
			const parsed = await decryptEntry(devices.get(jid), entryFor(stanza, jid))
			assert.equal(parsed.content.text, 'status pagi', `${jid} opens the status`)
		}
	} finally {
		service.dispose()
	}
})

test('HB-1057: a status post without an audience keeps the structured refusal', async () => {
	const rig = await makeRig()
	const { port, service } = rig
	try {
		await assert.rejects(
			service.send('status@broadcast', { text: 'status' }, { messageId: 'ST-0' }),
			(err) => err instanceof KernelError && err.code === 'messages/broadcast-unsupported',
			'no audience, no post — and no dead letter'
		)
		assert.equal(port.messages().length, 0)
		assert.equal(service.deadLetters().length, 0)
	} finally {
		service.dispose()
	}
})

test('HB-1057 control: without a roster the send keeps the single-device <enc> shape', async () => {
	const rig = await makeRig()
	const { devices, port, service } = rig
	try {
		await service.send(PEER_JID, { text: 'satu perangkat' }, { messageId: 'ONE-1' })
		const stanza = port.messages().find((n) => n.attrs.id === 'ONE-1')
		assert.equal(stanza.content.some((c) => c.tag === 'participants'), false, 'no participants node for a single device')
		const enc = stanza.content.find((c) => c.tag === 'enc')
		const parsed = parseMessageProto(await devices.get(PEER_JID).decryptFromPeer(ME_ID, enc.attrs.type, enc.content))
		assert.equal(parsed.content.text, 'satu perangkat')
	} finally {
		service.dispose()
	}
})

test('HB-1057: a device list naming another account is refused structurally', async () => {
	const rig = await makeRig()
	const { port, service } = rig
	try {
		await assert.rejects(
			service.send(PEER_JID, { text: 'halo' }, { messageId: 'BAD-1', peerDevices: ['628777@s.whatsapp.net'] }),
			(err) => err instanceof KernelError && err.code === 'messages/invalid-input',
			'a foreign device never receives this peer ciphertext'
		)
		assert.equal(port.messages().length, 0)
		assert.equal(service.deadLetters().length, 0, 'a caller input error dead-letters nothing')
	} finally {
		service.dispose()
	}
})

test('HB-1057: one unreachable companion device is isolated and announced, the send still lands', async () => {
	const rig = await makeRig()
	const { devices, port, service, fanoutFailures } = rig
	try {
		// D2's bundle is withdrawn: its session can never be
		// established, but the other devices must still
		// receive the message.
		port.bundlesByJid.delete(PEER_D2)
		service.noteDevices(PEER_JID, [PEER_JID, PEER_D1, PEER_D2])
		await service.send(PEER_JID, { text: 'halo sebagian' }, { messageId: 'ISO-1' })
		const stanza = port.messages().find((n) => n.attrs.id === 'ISO-1')
		assert.ok(stanza !== undefined, 'the stanza left')
		assert.equal(participantsOf(stanza).length, 2, 'the reachable devices are addressed')
		assert.equal(entryFor(stanza, PEER_D2), undefined)
		assert.equal(fanoutFailures.length, 1, 'the isolated failure is announced')
		assert.equal(fanoutFailures[0].device, PEER_D2)
		assert.equal(fanoutFailures[0].code, 'messages/no-session')
		for (const jid of [PEER_JID, PEER_D1]) {
			const parsed = await decryptEntry(devices.get(jid), entryFor(stanza, jid))
			assert.equal(parsed.content.text, 'halo sebagian', `${jid} opens its copy`)
		}

		assert.equal(service.deadLetters().length, 0, 'a partial fan-out is a delivery, not a dead letter')
	} finally {
		service.dispose()
	}
})
