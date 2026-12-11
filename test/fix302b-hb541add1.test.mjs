// Follow-up 3.0.2 regression tests for HB-541 addendum 1: the
// rotation branch of the group retry-receipt handler overwrote the
// delivery record with the requester alone, so the other members'
// retry receipts were silently ignored until the next group send
// re-supplied them. Same rig as test/followup3-retry.test.mjs
// (HB-541), extended to 2 members. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const C_JID = '628333@s.whatsapp.net'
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

	to(jid) {
		return this.messages().filter((node) => node.attrs.to === jid)
	}

	toGroup() {
		return this.messages().filter((node) => node.attrs.to === GROUP)
	}
}

class StubSignal {
	constructor() {
		this.keyId = 100
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([this.keyId & 0xff, 0xaa, 0x55]), keyId: this.keyId }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async encryptForPeer(_peerId, protoBytes) {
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

	// HB-789 add. 3: the constructor now requires the full
	// receive surface too, not only the send surface; the stub
	// is completed so construction reaches the behaviour under
	// test. Assertions are unchanged.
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

const makeService = () => {
	const signal = new StubSignal()
	const port = new FakePort(signal, A_JID)
	const bus = new TypedBus()
	const events = { distributionFailed: [], retryNotFound: [], retryUnresolvable: [] }
	bus.on('messages.distribution-failed', (e) => events.distributionFailed.push(e))
	bus.on('messages.retry-not-found', (e) => events.retryNotFound.push(e))
	bus.on('messages.retry-unresolvable', (e) => events.retryUnresolvable.push(e))
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()
	return { signal, port, bus, events, service }
}

const retryReceiptFrom = (jid, id) => ({
	tag: 'receipt',
	attrs: { from: jid, to: GROUP, id, type: 'retry', participant: jid }
})

const eventTotal = (events) => events.distributionFailed.length + events.retryNotFound.length + events.retryUnresolvable.length

test('HB-541 add. 1: a non-requesting member’s post-rotation retry is answered, and the next group send does not double-supply', async () => {
	const { signal, port, events, service } = makeService()
	const sent = await service.send(GROUP, { text: 'grup satu' }, { groupMembers: [B_JID, C_JID] })
	assert.equal(port.to(B_JID).length, 1, 'setup: distribution to B (keyId 100)')
	assert.equal(port.to(C_JID).length, 1, 'setup: distribution to C (keyId 100)')
	assert.equal(port.toGroup().length, 1, 'setup: one group stanza')

	// Control: before any rotation, C's retry receipt IS answered.
	port.inject(retryReceiptFrom(C_JID, sent.id))
	await waitFor(() => port.to(C_JID).length === 2, 'control distribution re-sent to C')
	assert.equal(eventTotal(events), 0)

	// Rotation, then B asks first: B gets the new chain.
	signal.keyId = 200
	port.inject(retryReceiptFrom(B_JID, sent.id))
	await waitFor(() => port.to(B_JID).length === 2, 'rotated distribution re-sent to B')
	assert.equal(events.distributionFailed.length, 0)

	// C now asks for the SAME rotated chain. Before the fix the
	// rotation overwrite had dropped C from the record, so this
	// receipt was silently ignored (0 stanza, 0 event).
	const beforeC = port.to(C_JID).length
	const beforeEvents = eventTotal(events)
	port.inject(retryReceiptFrom(C_JID, sent.id))
	await waitFor(() => port.to(C_JID).length === beforeC + 1, 'rotated distribution re-sent to C')
	assert.equal(eventTotal(events), beforeEvents, 'no failure event for the answered retry')

	// C now holds the new chain: the next group send must NOT
	// re-supply C (or B) again.
	const sent2 = await service.send(GROUP, { text: 'grup dua' }, { groupMembers: [B_JID, C_JID] })
	assert.ok(sent2.id)
	assert.equal(port.to(B_JID).length, 2, 'B not re-supplied (holds new chain)')
	assert.equal(port.to(C_JID).length, 3, 'C not re-supplied (holds new chain after its retry)')
	assert.equal(port.toGroup().length, 2, 'group ciphertext sent')
	service.dispose()
})

test('HB-541 add. 1: a member that never retries is still re-supplied on the next group send (no false record)', async () => {
	const { signal, port, events, service } = makeService()
	const sent = await service.send(GROUP, { text: 'grup satu' }, { groupMembers: [B_JID, C_JID] })
	assert.equal(port.to(B_JID).length, 1)
	assert.equal(port.to(C_JID).length, 1)

	// Rotation, B asks first and gets the new chain. C never retries.
	signal.keyId = 200
	port.inject(retryReceiptFrom(B_JID, sent.id))
	await waitFor(() => port.to(B_JID).length === 2, 'rotated distribution re-sent to B')
	assert.equal(events.distributionFailed.length, 0)

	// The fix must NOT claim C holds the new chain: the next group
	// send re-supplies C (and only C).
	const sent2 = await service.send(GROUP, { text: 'grup dua' }, { groupMembers: [B_JID, C_JID] })
	assert.ok(sent2.id)
	assert.equal(port.to(B_JID).length, 2, 'B not re-supplied (holds new chain)')
	assert.equal(port.to(C_JID).length, 2, 'C re-supplied (never received the new chain)')
	assert.equal(port.toGroup().length, 2, 'group ciphertext sent')
	service.dispose()
})

test('HB-541 add. 1: a second rotation carries the still-owed member forward', async () => {
	const { signal, port, events, service } = makeService()
	const sent = await service.send(GROUP, { text: 'grup satu' }, { groupMembers: [B_JID, C_JID] })
	assert.equal(port.to(B_JID).length, 1)
	assert.equal(port.to(C_JID).length, 1)

	// First rotation: B asks, C is carried forward as still owed.
	signal.keyId = 200
	port.inject(retryReceiptFrom(B_JID, sent.id))
	await waitFor(() => port.to(B_JID).length === 2, 'first rotated distribution re-sent to B')

	// Second rotation before C asks: C asks for the newest chain and
	// is answered; B is now the still-owed one and must stay
	// answerable too.
	signal.keyId = 300
	port.inject(retryReceiptFrom(C_JID, sent.id))
	await waitFor(() => port.to(C_JID).length === 2, 'second rotated distribution re-sent to C')
	assert.equal(events.distributionFailed.length, 0)

	port.inject(retryReceiptFrom(B_JID, sent.id))
	await waitFor(() => port.to(B_JID).length === 3, 'second rotated distribution re-sent to B')
	assert.equal(eventTotal(events), 0)

	// Both now hold the newest chain: the next group send supplies
	// neither again.
	const sent2 = await service.send(GROUP, { text: 'grup dua' }, { groupMembers: [B_JID, C_JID] })
	assert.ok(sent2.id)
	assert.equal(port.to(B_JID).length, 3, 'B not re-supplied')
	assert.equal(port.to(C_JID).length, 2, 'C not re-supplied')
	assert.equal(port.toGroup().length, 2, 'group ciphertext sent')
	service.dispose()
})
