// fix1365-send-rotation-previous-members.test.mjs —
// HB-541 addendum 3 (batch 3.0.29 item 98): the send-side
// rotation branches dropped the whole distribution record,
// so a previous-chain holder whose new distribution failed
// was in neither members nor previousMembers, and its
// retry receipt was refused distribution-record-missing
// (the member's frame count stayed 1->1 where a supplied
// member's went 2->3). Rotation now carries the
// still-named previous holders into previousMembers; a
// departed holder's answerability still closes. Fully
// offline: stub signal provider + fake port.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const B = '628222@s.whatsapp.net'
const C = '628333@s.whatsapp.net'
const D = '628444@s.whatsapp.net'
const GROUP = '120363091111111111@g.us'
const instantSleep = async () => {}

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i += 1) {
		if (predicate()) {
			return
		}

		await new Promise((r) => setTimeout(r, 5))
	}

	throw new Error(`timeout waiting ${label}`)
}
const settle = async () => {
	for (let i = 0; i < 40; i += 1) {
		await new Promise((r) => setTimeout(r, 5))
	}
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
		return { me: { id: ME } }
	}
	inject(node) {
		for (const h of [...(this.handlers.get(node.tag) ?? [])]) {
			h(node)
		}
	}
	to(jid) {
		return this.sent.filter((n) => n.tag === 'message' && n.attrs.to === jid)
	}
}

const mkSignal = () => {
	const signal = {
		keyId: 100,
		failSlots: new Set(),
		plaintext: buildOutgoing({ text: 'halo' }).protoBytes,
		async createGroupSession() {
			return { distributionMessage: new Uint8Array([this.keyId & 0xff, 0xaa]), keyId: this.keyId }
		},
		async rotateGroupSession() {
			this.keyId += 100
			return { distributionMessage: new Uint8Array([this.keyId & 0xff, 0xbb]), keyId: this.keyId }
		},
		async encryptForGroup(_g, pt) {
			return pt
		},
		async decryptFromGroup() {
			throw new Error('unused')
		},
		async decryptFromPeer() {
			throw new Error('unused')
		},
		async processGroupDistribution() {},
		async ownPreKeyBundle() {
			const pub = (f) => {
				const o = new Uint8Array(33)
				o[0] = 5
				o.fill(f, 1)
				return o
			}
			return {
				signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
				preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
			}
		},
		async identityKeyPair() {
			const o = new Uint8Array(33)
			o[0] = 5
			o.fill(12, 1)
			return { publicKey: o, privateKey: new Uint8Array(32).fill(13) }
		},
		async registrationId() {
			return 4242
		}
	}
	signal.encryptForPeer = async (slot, pt) => {
		for (const failing of signal.failSlots) {
			if (slot.startsWith(failing)) {
				throw new SignalError('encrypt-failed', 'transient stall')
			}
		}

		return { kind: 'msg', body: pt }
	}
	signal.processPeerBundle = async () => {}
	signal.resetPeer = async () => {}
	return signal
}

const makeService = (signal, port) => {
	const bus = new TypedBus()
	const events = { distributionFailed: [], retryNotFound: [] }
	bus.on('messages.distribution-failed', (e) => events.distributionFailed.push(e))
	bus.on('messages.retry-not-found', (e) => events.retryNotFound.push(e))
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()
	return { service, events }
}

const receiptFrom = (jid, id) => ({ tag: 'receipt', attrs: { from: jid, to: GROUP, id, type: 'retry', participant: jid } })

test('fix1365: a keyId-mismatch rotation keeps a failed member retry-answerable', async () => {
	const signal = mkSignal()
	const port = new FakePort(signal)
	const { service, events } = makeService(signal, port)
	try {
		const sent = await service.send(GROUP, { text: 'first' }, { groupMembers: [B, C] })
		assert.equal(port.to(B).length, 1, 'B supplied on the first chain')
		// The session rotated out from under the record:
		// createGroupSession now reports keyId 200, so the
		// send takes the keyId-mismatch rotation branch.
		// B's new distribution fails; C's lands.
		signal.keyId = 200
		signal.failSlots.add('628222')
		const sent2 = await service.send(GROUP, { text: 'second' }, { groupMembers: [B, C] })
		assert.ok(sent2.id, 'the send resolves despite B failing')
		assert.equal(events.distributionFailed.length, 1, 'B distribution failure is announced')
		signal.failSlots.clear()
		// B's retry receipt must find the record through
		// previousMembers — the rotation used to drop it.
		const beforeB = port.to(B).length
		port.inject(receiptFrom(B, sent.id))
		await waitFor(() => port.to(B).length === beforeB + 1, 'B resupplied after send-side rotation')
		assert.equal(events.retryNotFound.length, 0, 'no distribution-record-missing refusal')
	} finally {
		service.dispose()
	}
})

test('fix1365: a departure rotation carries still-named holders, not the departed one', async () => {
	const signal = mkSignal()
	const port = new FakePort(signal)
	const { service, events } = makeService(signal, port)
	try {
		const sent = await service.send(GROUP, { text: 'first' }, { groupMembers: [B, C, D] })
		// D departs: the shrink rotates the chain. C's new
		// distribution fails, B's lands.
		signal.failSlots.add('628333')
		const sent2 = await service.send(GROUP, { text: 'second' }, { groupMembers: [B, C] })
		assert.ok(sent2.id, 'the send resolves despite C failing')
		signal.failSlots.clear()
		const beforeC = port.to(C).length
		port.inject(receiptFrom(C, sent.id))
		await waitFor(() => port.to(C).length === beforeC + 1, 'C resupplied after departure rotation')
		assert.equal(events.retryNotFound.length, 0, 'C is answered from previousMembers')
		// The departed D stays unanswerable: its receipt
		// must not draw the current chain.
		const beforeD = port.to(D).length
		port.inject(receiptFrom(D, sent.id))
		await settle()
		assert.equal(port.to(D).length, beforeD, 'the departed holder draws no distribution')
	} finally {
		service.dispose()
	}
})
