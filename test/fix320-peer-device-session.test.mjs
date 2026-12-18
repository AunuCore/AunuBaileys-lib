// fix320-peer-device-session.test.mjs — HB-1045 regression.
//
// The service derived the signal peer id by stripping the JID
// device, so a peer's primary device and a companion device
// shared one session slot: the companion's pre-key message hit
// the primary's identity pin, was refused, and the escalation
// reset deleted the healthy primary session — after which the
// companion pinned and the primary was refused in turn. The
// derivation now preserves the device (`name.device`, bare form
// = device 0) on the session/distribution paths, while dedup,
// lock and queue keys stay cross-form.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import * as messagesModule from '../dist/esm/services/messages.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'

const { MemoryMessageStore, MessagesService } = messagesModule

const ME_JID = '628999@s.whatsapp.net'
const ME_ID = '628999'
const PRIMARY_JID = '628111@s.whatsapp.net'
const PRIMARY_ZERO_JID = '628111:0@s.whatsapp.net'
const COMPANION_JID = '628111:5@s.whatsapp.net'
const GROUP = '120363001@g.us'
const instantSleep = async () => {}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const settle = () => sleep(60)

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 400; i++) {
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
	}

	sendNode(node) {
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

	messages() {
		return this.sent.filter((node) => node.tag === 'message')
	}

	messagesTo(jid) {
		return this.messages().filter((node) => node.attrs.to === jid)
	}

	receipts() {
		return this.sent.filter((node) => node.tag === 'receipt')
	}

	retryReceipts() {
		return this.receipts().filter((node) => node.attrs?.type === 'retry')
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

const collectEvents = (bus) => {
	const events = { upserts: [], decryptFailures: [], escalations: [] }
	bus.on('messages.upsert', ({ message }) => events.upserts.push(message))
	bus.on('messages.decrypt-failure', (e) => events.decryptFailures.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => events.escalations.push(e))
	return events
}

// Receiver service plus the peer's two devices (distinct
// identities, one account). Each device builds its session
// toward the receiver from the receiver's own bundle.
const makeRig = async () => {
	const receiver = new EngineSignalProvider()
	const primary = new EngineSignalProvider()
	const companion = new EngineSignalProvider()
	let resets = 0
	const origReset = receiver.resetPeer.bind(receiver)
	receiver.resetPeer = async (...args) => {
		resets += 1
		return origReset(...args)
	}

	await primary.processPeerBundle(ME_ID, await bundleFor(receiver, 100))
	await companion.processPeerBundle(ME_ID, await bundleFor(receiver, 200))
	const port = new FakePort(receiver, ME_JID)
	const bus = new TypedBus()
	const events = collectEvents(bus)
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	return { receiver, primary, companion, port, bus, events, service, resets: () => resets }
}

const stanzaFrom = async (device, fromJid, text, id) => {
	const encrypted = await device.encryptForPeer(ME_ID, buildOutgoing({ text }).protoBytes)
	return {
		tag: 'message',
		attrs: { from: fromJid, id, type: 'text' },
		content: [{ tag: 'enc', attrs: { v: '2', type: encrypted.kind }, content: encrypted.body }]
	}
}

const upsertText = (events, id) => events.upserts.find((m) => m.id === id)?.content?.text

test('HB-1045: the session derivation preserves the device, bare form is device 0', () => {
	assert.equal(typeof messagesModule.sessionPeerIdFromJid, 'function', 'sessionPeerIdFromJid is exported')
	const derive = messagesModule.sessionPeerIdFromJid
	assert.equal(derive(PRIMARY_JID), '628111.0')
	assert.equal(derive(PRIMARY_ZERO_JID), '628111.0', 'an explicit :0 names the same primary slot as the bare form')
	assert.equal(derive(COMPANION_JID), '628111.5')
	assert.equal(derive('628111:05@s.whatsapp.net'), '628111.5', 'leading zeros normalise to one slot')
})

test('HB-1045: two devices of one peer decrypt side by side without a reset', async () => {
	const rig = await makeRig()
	const { primary, companion, port, events, service } = rig
	try {
		port.inject(await stanzaFrom(primary, PRIMARY_JID, 'dari utama', 'P-1'))
		await waitFor(() => upsertText(events, 'P-1') === 'dari utama', 'primary pre-key message commits')

		// Pre-fix this companion pre-key message landed in the
		// primary's slot, failed the trust check and never
		// committed.
		port.inject(await stanzaFrom(companion, COMPANION_JID, 'dari pendamping', 'C-1'))
		await waitFor(() => upsertText(events, 'C-1') === 'dari pendamping', 'companion pre-key message commits beside the primary')

		// Both ratchets keep running: a follow-up from each
		// device decrypts under its own session.
		port.inject(await stanzaFrom(primary, PRIMARY_JID, 'utama lagi', 'P-2'))
		port.inject(await stanzaFrom(companion, COMPANION_JID, 'pendamping lagi', 'C-2'))
		await waitFor(() => upsertText(events, 'P-2') === 'utama lagi', 'primary follow-up commits')
		await waitFor(() => upsertText(events, 'C-2') === 'pendamping lagi', 'companion follow-up commits')

		// Control: the same device keeps ONE session — a third
		// companion message still decrypts, and a verbatim
		// redelivery of C-2 is deduped cross-form (no second
		// commit, no strike).
		port.inject(await stanzaFrom(companion, COMPANION_JID, 'pendamping ketiga', 'C-3'))
		await waitFor(() => upsertText(events, 'C-3') === 'pendamping ketiga', 'third companion message commits on the same session')
		const upsertsBefore = events.upserts.length
		port.inject(await stanzaFrom(companion, COMPANION_JID, 'pendamping lagi', 'C-2'))
		await settle()
		assert.equal(events.upserts.length, upsertsBefore, 'a redelivery under the same id is deduped, not re-committed')

		await settle()
		assert.equal(events.decryptFailures.length, 0, 'no decrypt failure across both devices')
		assert.equal(events.escalations.length, 0, 'no escalation')
		assert.equal(rig.resets(), 0, 'no session was reset')
		assert.equal(port.retryReceipts().length, 0, 'no retry receipt was drawn')
	} finally {
		service.dispose()
	}
})


// HB-1057 add. 8 (3.0.28): a companion-addressed send also
// synthesises the primary copy, so its stanza carries the
// participants fan-out shape; read the addressed device's enc
// from either shape.
const encForDevice = (stanza, jid) => {
	const direct = stanza.content.find((c) => c.tag === 'enc')
	if (direct !== undefined) {
		return direct
	}
	const participants = stanza.content.find((c) => c.tag === 'participants')
	const entry = participants?.content?.find((c) => c.tag === 'to' && c.attrs.jid === jid)
	return entry?.content?.find((c) => c.tag === 'enc')
}

test('HB-1045: sends encrypt under the addressed device session', async () => {
	const rig = await makeRig()
	const { primary, companion, port, events, service } = rig
	try {
		port.inject(await stanzaFrom(primary, PRIMARY_JID, 'halo utama', 'P-1'))
		port.inject(await stanzaFrom(companion, COMPANION_JID, 'halo pendamping', 'C-1'))
		await waitFor(() => upsertText(events, 'P-1') === 'halo utama' && upsertText(events, 'C-1') === 'halo pendamping', 'both device sessions established')

		await service.send(COMPANION_JID, { text: 'untuk pendamping' }, { messageId: 'OUT-C' })
		const companionStanza = port.messages().find((n) => n.attrs.id === 'OUT-C')
		const companionEnc = encForDevice(companionStanza, COMPANION_JID)
		const companionPlain = await companion.decryptFromPeer(ME_ID, companionEnc.attrs.type, companionEnc.content)
		assert.equal(parseMessageProto(companionPlain).content.text, 'untuk pendamping', 'the companion opens the send addressed to it')

		await service.send(PRIMARY_JID, { text: 'untuk utama' }, { messageId: 'OUT-P' })
		const primaryStanza = port.messages().find((n) => n.attrs.id === 'OUT-P')
		const primaryEnc = encForDevice(primaryStanza, PRIMARY_JID)
		const primaryPlain = await primary.decryptFromPeer(ME_ID, primaryEnc.attrs.type, primaryEnc.content)
		assert.equal(parseMessageProto(primaryPlain).content.text, 'untuk utama', 'the primary still opens its own send')
	} finally {
		service.dispose()
	}
})

test('HB-1045: group distribution reaches each device of a member', async () => {
	const rig = await makeRig()
	const { primary, companion, port, events, service } = rig
	try {
		port.inject(await stanzaFrom(primary, PRIMARY_JID, 'halo utama', 'P-1'))
		port.inject(await stanzaFrom(companion, COMPANION_JID, 'halo pendamping', 'C-1'))
		await waitFor(() => upsertText(events, 'P-1') === 'halo utama' && upsertText(events, 'C-1') === 'halo pendamping', 'both device sessions established')

		await service.send(GROUP, { text: 'halo grup' }, { messageId: 'G-1', groupMembers: [PRIMARY_JID, COMPANION_JID] })
		// Pre-fix the member dedup collapsed both spellings to
		// one distribution; the companion never received the
		// sender key.
		assert.ok(port.messagesTo(PRIMARY_JID).length >= 1, 'the primary device receives a distribution stanza')
		assert.ok(port.messagesTo(COMPANION_JID).length >= 1, 'the companion device receives its own distribution stanza')

		const groupStanza = port.messages().find((n) => n.attrs.id === 'G-1')
		const groupEnc = groupStanza.content.find((c) => c.tag === 'enc')
		for (const [device, jid] of [[primary, PRIMARY_JID], [companion, COMPANION_JID]]) {
			const distributionStanza = port.messagesTo(jid).at(-1)
			const distributionEnc = distributionStanza.content.find((c) => c.tag === 'enc')
			const plain = await device.decryptFromPeer(ME_ID, distributionEnc.attrs.type, distributionEnc.content)
			const parsed = parseMessageProto(plain)
			const distribution = parsed.content.senderKeyDistribution
			assert.ok(distribution, 'the distribution stanza carries a sender-key distribution')
			await device.processGroupDistribution(distribution.groupId, ME_ID, distribution.distribution)
			const groupPlain = await device.decryptFromGroup(GROUP, ME_ID, groupEnc.content)
			assert.equal(parseMessageProto(groupPlain).content.text, 'halo grup', 'each device opens the group message')
		}
	} finally {
		service.dispose()
	}
})

test('HB-1045 control: an own-device echo still draws no strike (HB-684 intact)', async () => {
	const rig = await makeRig()
	const { port, events, service } = rig
	try {
		// Our own companion device's echo: undecryptable here by
		// design, and never a peer failure.
		port.inject({
			tag: 'message',
			attrs: { from: '628999:7@s.whatsapp.net', id: 'ECHO-1', type: 'text' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: Buffer.alloc(64, 9) }]
		})
		await settle()
		assert.equal(events.decryptFailures.length, 0, 'the echo surfaces no decrypt failure')
		assert.equal(events.escalations.length, 0, 'the echo escalates nothing')
		assert.equal(rig.resets(), 0, 'our own session is not reset')
		assert.equal(port.retryReceipts().length, 0, 'no retry receipt is sent to ourselves')
	} finally {
		service.dispose()
	}
})
