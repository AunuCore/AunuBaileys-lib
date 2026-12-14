// fix323-send-group-retry-device-gate.test.mjs — HB-1045
// addendum 4 regression.
//
// The group retry-receipt gate compared the requesting device
// slot exactly against the distribution record's holder set.
// The server fans group ciphertext out to every device of a
// holder account, so a companion device's retry receipt named
// a holder the exact-device gate refused as
// distribution-record-missing — the device never received the
// chain. Membership is now per account: a holder entry matches
// when its account is the requester's, the re-supply encrypts
// for the requesting device's own slot, and that device joins
// the record. Fully offline with a stub signal.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const ME_JID = '628999@s.whatsapp.net'
const MEMBER_JID = '628222@s.whatsapp.net'
const MEMBER_COMPANION = '628222:5@s.whatsapp.net'
const OTHER_JID = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'
const instantSleep = async () => {}

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i++) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

class FakePort {
	constructor(signal) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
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
		return { me: { id: ME_JID } }
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	messages() {
		return this.sent.filter((node) => node.tag === 'message')
	}

	to(jid) {
		return this.messages().filter((node) => node.attrs.to === jid)
	}
}

class StubSignal {
	constructor() {
		this.keyId = 100
		this.encryptCalls = []
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([this.keyId & 0xff, 0xaa]), keyId: this.keyId }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async encryptForPeer(peerId, protoBytes) {
		this.encryptCalls.push(peerId)
		return { kind: 'msg', body: protoBytes }
	}

	async processPeerBundle() {}

	async decryptFromGroup() {
		throw new Error('not used')
	}

	async decryptFromPeer() {
		throw new Error('not used')
	}

	async processGroupDistribution() {}

	async resetPeer() {}

	async ownPreKeyBundle() {
		const pub = (fill) => {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(fill, 1)
			return out
		}

		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}

	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}
}

const makeRig = () => {
	const signal = new StubSignal()
	const port = new FakePort(signal)
	const bus = new TypedBus()
	const failures = []
	bus.on('messages.distribution-failed', (e) => failures.push(e))
	const notFound = []
	bus.on('messages.retry-not-found', (e) => notFound.push(e))
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	return { signal, port, service, failures, notFound }
}

const retryReceiptFrom = (jid, id) => ({
	tag: 'receipt',
	attrs: { from: jid, to: GROUP, id, type: 'retry', participant: jid }
})

test('HB-1045 addendum 4: a companion device of a recorded holder is re-supplied', async () => {
	const { signal, port, service, failures } = makeRig()
	try {
		const sent = await service.send(GROUP, { text: 'grup satu' }, { groupMembers: [MEMBER_JID] })
		assert.equal(port.to(MEMBER_JID).length, 1, 'setup: distribution to the primary device')

		// The companion asks: before the fix the exact-device
		// gate refused it as distribution-record-missing.
		port.inject(retryReceiptFrom(MEMBER_COMPANION, sent.id))
		await waitFor(() => port.to(MEMBER_COMPANION).length === 1, 'distribution re-supplied to the companion')
		assert.equal(failures.length, 0, 'no distribution-record-missing for a holder account device')
		assert.ok(signal.encryptCalls.includes('628222.5'), 'the re-supply encrypted for the requesting device slot')

		// The companion now holds the chain itself: the next
		// group send supplies it directly instead of leaving
		// it to another retry receipt.
		signal.keyId = 200
		const before = port.to(MEMBER_COMPANION).length
		await service.send(GROUP, { text: 'grup dua' }, { groupMembers: [MEMBER_JID, MEMBER_COMPANION] })
		assert.equal(port.to(MEMBER_COMPANION).length, before + 1, 'the rotated chain reaches the companion directly')
	} finally {
		service.dispose()
	}
})

test('HB-1045 addendum 4: the mirror case — primary asks for a chain recorded under its companion', async () => {
	const { port, service, failures } = makeRig()
	try {
		const sent = await service.send(GROUP, { text: 'grup satu' }, { groupMembers: [MEMBER_COMPANION] })
		assert.equal(port.to(MEMBER_COMPANION).length, 1, 'setup: distribution recorded under the companion slot')

		port.inject(retryReceiptFrom(MEMBER_JID, sent.id))
		await waitFor(() => port.to(MEMBER_JID).length === 1, 'distribution re-supplied to the primary')
		assert.equal(failures.length, 0)
	} finally {
		service.dispose()
	}
})

test('HB-1045 addendum 4 control: a non-member account is still refused', async () => {
	const { port, service, failures, notFound } = makeRig()
	try {
		const sent = await service.send(GROUP, { text: 'grup satu' }, { groupMembers: [MEMBER_JID] })
		port.inject(retryReceiptFrom(OTHER_JID, sent.id))
		await waitFor(() => notFound.length === 1, 'the non-member refusal is announced')
		assert.equal(notFound[0].reason, 'distribution-record-missing')
		assert.equal(failures.length, 0)
		assert.equal(port.to(OTHER_JID).length, 0, 'no distribution left for the non-member')
	} finally {
		service.dispose()
	}
})
