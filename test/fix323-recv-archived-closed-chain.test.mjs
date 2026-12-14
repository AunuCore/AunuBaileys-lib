// HB-609 addendum 80 regression tests (receive-side contract):
// a message addressed to a closed receiving chain of an ARCHIVED
// session entry classifies as 'signal/invalid-ciphertext'
// (counter past the closed chain) or 'signal/replayed-message'
// (consumed counter), never as a strike — the provider's
// archived bookkeeping draws those verdicts, and this layer
// must keep them strike-free even now that MAC-class
// validation failures carry persistence accounting (addendum
// 79). Three archived-chain stanzas in a row must not
// escalate, reset the healthy open session, or draw a retry
// receipt.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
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

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

class StubSignal {
	constructor() {
		this.plaintext = buildOutgoing({ text: 'halo masuk' }).protoBytes
		this.mode = 'ok'
		this.resetPeerIds = []
	}

	async encryptForPeer(_peerId, protoBytes) {
		return { kind: 'msg', body: protoBytes }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 42 }
	}

	async processPeerBundle() {}

	async processGroupDistribution() {}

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

	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async decryptFromPeer(_peerId, _kind, _body) {
		if (this.mode === 'archived-closed') {
			throw new SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet counter runs past a closed receiving chain')
		}

		if (this.mode === 'archived-replay') {
			throw new SignalError('replayed-message', 'decryptFromPeer: the message key was already consumed by an earlier decrypt of this message')
		}

		return this.plaintext
	}

	async decryptFromGroup(_groupId, _senderId, _body) {
		return this.plaintext
	}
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

	receipts() {
		return this.sent.filter((node) => node.tag === 'receipt')
	}
}

const makeService = () => {
	const signal = new StubSignal()
	const port = new FakePort(signal, ME_JID)
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailures: [], escalations: [] }
	bus.on('messages.upsert', (e) => events.upserts.push(e))
	bus.on('messages.decrypt-failure', (e) => events.decryptFailures.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => events.escalations.push(e))
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()
	return { signal, port, events, service }
}

const incomingFrom = (id) => ({
	tag: 'message',
	attrs: { from: B_JID, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2, 3]) }]
})

test('HB-609 add.80: archived closed-chain verdicts never strike, escalate or reset', async () => {
	const { signal, port, events, service } = makeService()
	signal.mode = 'archived-closed'
	for (const id of ['ARC-1', 'ARC-2', 'ARC-3', 'ARC-4']) {
		port.inject(incomingFrom(id))
	}

	await waitFor(() => events.decryptFailures.length === 4, 'four archived-chain failure events')
	await settle()
	assert.equal(events.escalations.length, 0, 'a closed-chain verdict is not a MAC failure and never escalates')
	assert.equal(signal.resetPeerIds.length, 0, 'the healthy open session is never reset')
	assert.equal(port.receipts().length, 0, 'no retry receipt for an archived-chain stanza')
	assert.ok(events.decryptFailures.every((e) => e.code === 'signal/invalid-ciphertext'))

	// The open session still decrypts genuine messages.
	signal.mode = 'ok'
	port.inject(incomingFrom('OK-1'))
	await waitFor(() => events.upserts.length === 1, 'genuine message on the open session commits')
	service.dispose()
})

test('HB-609 add.80: archived replay verdicts never strike either', async () => {
	const { signal, port, events, service } = makeService()
	signal.mode = 'archived-replay'
	for (const id of ['REP-1', 'REP-2', 'REP-3']) {
		port.inject(incomingFrom(id))
	}

	await waitFor(() => events.decryptFailures.length === 3, 'three replay failure events')
	await settle()
	assert.equal(events.escalations.length, 0)
	assert.equal(signal.resetPeerIds.length, 0)
	assert.ok(events.decryptFailures.every((e) => e.code === 'signal/replayed-message'))
	service.dispose()
})
