// Follow-up 3 regression tests for the group retry-receipt path: the
// rotation branch must not record a delivery it did not make (HB-541).
// Same rig as the run-1450 probe — stub signal provider whose
// distribution bytes encode the current keyId, scriptable fake port.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError, SignalError } from '../dist/esm/kernel/errors.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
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

// Stub signal provider: distribution bytes encode the current keyId, so a
// sent distribution stanza is attributable to its chain.
class StubSignal {
	constructor() {
		this.keyId = 100
		this.failEncrypt = false
		this.createCalls = 0
	}

	async createGroupSession() {
		this.createCalls += 1
		return { distributionMessage: new Uint8Array([this.keyId & 0xff, 0xaa, 0x55]), keyId: this.keyId }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async encryptForPeer(_peerId, protoBytes) {
		if (this.failEncrypt) {
			throw new SignalError('signal/no-session', 'stub: no 1:1 session for peer')
		}

		return { kind: 'msg', body: protoBytes }
	}

	async processPeerBundle() {
		throw new SignalError('signal/no-session', 'stub: no bundle path in this probe')
	}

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
	const events = { distributionFailed: [], deadLetters: [] }
	bus.on('messages.distribution-failed', (e) => events.distributionFailed.push(e))
	bus.on('messages.dead-letter', ({ entry }) => events.deadLetters.push(entry))
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()
	return { signal, port, bus, events, service }
}

const retryReceiptFromB = (id) => ({
	tag: 'receipt',
	attrs: { from: B_JID, to: GROUP, id, type: 'retry', participant: B_JID }
})

test('HB-541: a failed rotated re-send leaves the honest record, so the next group send fails loudly', async () => {
	const { signal, port, events, service } = makeService()
	const sent = await service.send(GROUP, { text: 'grup satu' }, { groupMembers: [B_JID] })
	assert.equal(port.to(B_JID).length, 1, 'setup: one distribution to B (keyId 100)')
	assert.equal(port.toGroup().length, 1, 'setup: one group stanza')

	// Rotation + broken 1:1 at the same time.
	signal.keyId = 200
	signal.failEncrypt = true
	port.inject(retryReceiptFromB(sent.id))
	await waitFor(() => events.distributionFailed.length === 1, 'distribution-failed event')
	assert.equal(port.to(B_JID).length, 1, 'failed re-send left no new stanza to B')

	// The record must still say B holds the OLD chain, so this send
	// attempts the distribution to B and fails loudly instead of
	// resolving while silently skipping them.
	await assert.rejects(
		() => service.send(GROUP, { text: 'grup dua' }, { groupMembers: [B_JID] }),
		(err) => {
			assert.ok(err instanceof KernelError, `expected a KernelError, got ${err?.constructor?.name}`)
			assert.equal(err.code, 'messages/no-session')
			return true
		}
	)
	assert.equal(port.to(B_JID).length, 1, 'no distribution left on the failed send')
	assert.equal(port.toGroup().length, 1, 'no second group ciphertext on the failed send')
	assert.equal(events.deadLetters.length, 1, 'the failed send recorded a dead letter')
	service.dispose()
})

test('HB-541: a successful rotated re-send updates the record, so the next group send skips the re-supply', async () => {
	const { signal, port, events, service } = makeService()
	const sent = await service.send(GROUP, { text: 'grup satu' }, { groupMembers: [B_JID] })
	assert.equal(port.to(B_JID).length, 1)

	signal.keyId = 200
	port.inject(retryReceiptFromB(sent.id))
	await waitFor(() => port.to(B_JID).length === 2, 'rotated distribution re-sent to B')
	assert.equal(events.distributionFailed.length, 0)

	// B now holds the new chain: the next send must NOT re-distribute.
	const sent2 = await service.send(GROUP, { text: 'grup dua' }, { groupMembers: [B_JID] })
	assert.ok(sent2.id)
	assert.equal(port.to(B_JID).length, 2, 'no further distribution to B')
	assert.equal(port.toGroup().length, 2, 'group ciphertext sent')
	assert.equal(events.deadLetters.length, 0)
	service.dispose()
})
