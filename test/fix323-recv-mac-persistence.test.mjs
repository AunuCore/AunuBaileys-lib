// HB-609 addendum 79 regression tests: a persistent MAC failure
// from a diverged stored chain was classified forever as a
// content failure — the validation branch emitted an event and
// acked, with no counter, no escalation and no recovery, so the
// channel wedged permanently. MAC-class validation failures now
// carry per-channel persistence accounting: below three
// consecutive failures they draw the bundled retry receipt
// without a reset (fix1758 amendment, owner order 2026-12-22 —
// originally they behaved exactly like validation failures and
// drew nothing), at the threshold they escalate and run
// the strike path's recovery, and a successful decrypt breaks
// the run.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const B_ID = '628222'
const GROUP = '120363091111111111@g.us'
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
	constructor(order) {
		this.order = order
		this.plaintext = buildOutgoing({ text: 'halo masuk' }).protoBytes
		// 'mac' models a diverged stored chain: every genuine
		// message fails its MAC on a known receiving chain.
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
		this.order.push('reset')
		// The rebuilt session accepts the peer's re-send again.
		this.mode = 'ok'
	}

	async decryptFromPeer(_peerId, _kind, _body) {
		if (this.mode === 'mac') {
			throw new SignalError('invalid-ciphertext', 'decryptFromPeer: ratchet message fails its MAC on a known receiving chain')
		}

		return this.plaintext
	}

	async decryptFromGroup(_groupId, _senderId, _body) {
		if (this.mode === 'mac') {
			throw new SignalError('invalid-ciphertext', 'group ciphertext does not decrypt under the derived message key')
		}

		return this.plaintext
	}
}

class FakePort {
	constructor(signal, meJid, order) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
		this.order = order
	}

	sendNode(node) {
		if (node.tag === 'receipt' && node.attrs?.type === 'retry') {
			this.order.push('retry-receipt')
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

	receipts() {
		return this.sent.filter((node) => node.tag === 'receipt')
	}

	retryReceipts() {
		return this.receipts().filter((node) => node.attrs?.type === 'retry')
	}
}

const makeService = () => {
	const order = []
	const signal = new StubSignal(order)
	const port = new FakePort(signal, ME_JID, order)
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailures: [], escalations: [], resetFailed: [] }
	bus.on('messages.upsert', (e) => events.upserts.push(e))
	bus.on('messages.decrypt-failure', (e) => events.decryptFailures.push(e))
	bus.on('messages.decrypt-failure-escalation', (e) => events.escalations.push(e))
	bus.on('messages.session-reset-failed', (e) => events.resetFailed.push(e))
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()
	return { signal, port, events, service, order }
}

const incomingFrom = (from, id) => ({
	tag: 'message',
	attrs: { from, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1, 2, 3]) }]
})

const incomingGroup = (id) => ({
	tag: 'message',
	attrs: { from: GROUP, id, type: 'text', participant: B_JID },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([4, 5, 6]) }]
})

test('HB-609 add.79: three consecutive MAC failures escalate, reset and draw the retry receipt', async () => {
	const { signal, port, events, service, order } = makeService()
	signal.mode = 'mac'
	port.inject(incomingFrom(B_JID, 'MAC-1'))
	port.inject(incomingFrom(B_JID, 'MAC-2'))
	await waitFor(() => events.decryptFailures.length === 2, 'two MAC failure events')
	await settle()
	assert.equal(events.escalations.length, 0, 'below the persistence threshold a MAC failure does not escalate')
	assert.equal(signal.resetPeerIds.length, 0, 'below the threshold there is no reset')
	// fix1758 amendment: each below-threshold MAC failure now
	// draws its own bundled retry receipt (no reset), so the
	// peer rebuilds and re-sends instead of the DM acking away.
	assert.deepEqual(port.retryReceipts().map((node) => node.attrs.id), ['MAC-1', 'MAC-2'], 'one retry receipt per lost message below the threshold (fix1758)')

	port.inject(incomingFrom(B_JID, 'MAC-3'))
	await waitFor(() => port.retryReceipts().length === 3, 'threshold recovery receipt after the two below-threshold receipts')
	assert.deepEqual(signal.resetPeerIds, [`${B_ID}.0`], 'the diverged session is reset for the canonical peer id')
	// fix1758 amendment: the two below-threshold receipts come
	// first; at the threshold the bundle-first recovery still
	// completes the reset before its receipt.
	assert.deepEqual(order, ['retry-receipt', 'retry-receipt', 'reset', 'retry-receipt'], 'below-threshold receipts first, then reset before the threshold receipt')
	assert.equal(events.escalations.length, 1)
	assert.equal(events.escalations[0].code, 'signal/invalid-ciphertext')
	assert.equal(events.escalations[0].failures, 3)
	assert.equal(port.retryReceipts()[2].attrs.id, 'MAC-3')
	assert.equal(events.upserts.length, 0, 'no MAC-failed message was committed')

	// The peer re-sends under the rebuilt session and commits.
	port.inject(incomingFrom(B_JID, 'MAC-3'))
	await waitFor(() => events.upserts.length === 1, 're-send committed after recovery')
	service.dispose()
})

test('HB-609 add.79: a successful decrypt breaks the MAC run — interleaved transit corruption never escalates', async () => {
	const { signal, port, events, service } = makeService()
	signal.mode = 'mac'
	port.inject(incomingFrom(B_JID, 'MAC-1'))
	port.inject(incomingFrom(B_JID, 'MAC-2'))
	await waitFor(() => events.decryptFailures.length === 2, 'two MAC failures')
	signal.mode = 'ok'
	port.inject(incomingFrom(B_JID, 'OK-1'))
	await waitFor(() => events.upserts.length === 1, 'interleaved success committed')
	signal.mode = 'mac'
	port.inject(incomingFrom(B_JID, 'MAC-3'))
	port.inject(incomingFrom(B_JID, 'MAC-4'))
	await waitFor(() => events.decryptFailures.length === 4, 'two more MAC failures after the success')
	await settle()
	assert.equal(events.escalations.length, 0, 'the success broke the run: 2 + success + 2 never reaches three in a row')
	assert.equal(signal.resetPeerIds.length, 0)
	service.dispose()
})

test('HB-609 add.79: a persistent group MAC failure publishes the group escalation', async () => {
	const { signal, port, events, service } = makeService()
	signal.mode = 'mac'
	for (const id of ['GMAC-1', 'GMAC-2', 'GMAC-3']) {
		port.inject(incomingGroup(id))
	}

	await waitFor(() => events.escalations.length === 1, 'group escalation at the persistence crossing')
	await settle()
	assert.equal(events.escalations[0].chatId, GROUP)
	assert.equal(signal.resetPeerIds.length, 0, 'resetPeer preserves sender-key state, so the group path stops at the escalation')
	assert.equal(port.retryReceipts().length, 0)
	service.dispose()
})

test('HB-609 add.79 control: a healthy channel commits with no failure accounting', async () => {
	const { port, events, service } = makeService()
	port.inject(incomingFrom(B_JID, 'OK-1'))
	await waitFor(() => events.upserts.length === 1, 'healthy message committed')
	assert.equal(events.decryptFailures.length, 0)
	assert.equal(events.escalations.length, 0)
	service.dispose()
})
