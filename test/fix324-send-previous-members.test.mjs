// fix324-send-previous-members.test.mjs — HB-541 addendum 2
// regression (batch 3.0.24 SEND): persistDelivered wrote the
// distribution record without previousMembers, so a
// previous-chain holder whose distribution had just failed
// lost retry-receipt answerability — the receipt that exists
// to recover exactly that member was refused as
// distribution-record-missing. Fully offline: stub signal
// provider + fake port.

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
const GROUP = '120363091111111111@g.us'
const instantSleep = async () => {}

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i += 1) {
		if (predicate()) return
		await new Promise((r) => setTimeout(r, 5))
	}
	throw new Error(`timeout waiting ${label}`)
}
const settle = async () => {
	for (let i = 0; i < 40; i += 1) await new Promise((r) => setTimeout(r, 5))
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
		for (const h of [...(this.handlers.get(node.tag) ?? [])]) h(node)
	}
	to(jid) {
		return this.sent.filter((n) => n.tag === 'message' && n.attrs.to === jid)
	}
}

const mkSignal = () => {
	const signal = {
		keyId: 100,
		failC: false,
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
		if (signal.failC && slot.startsWith('628333')) throw new SignalError('encrypt-failed', 'transient stall')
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

test('HB-541 addendum 2: a previous holder whose distribution failed keeps retry-receipt answerability', async () => {
	const signal = mkSignal()
	const port = new FakePort(signal)
	const { service, events } = makeService(signal, port)
	const sent = await service.send(GROUP, { text: 'first' }, { groupMembers: [B, C] })
	// Rotate the chain out from under the record, then let
	// B's retry receipt move B onto the new chain: C now
	// lives in previousMembers.
	signal.keyId = 200
	port.inject(receiptFrom(B, sent.id))
	await waitFor(() => port.to(B).length === 2, 'B resupplied after rotation')
	// The next send tries to distribute to C and fails
	// (per-member isolation: the send still resolves).
	signal.failC = true
	const sent2 = await service.send(GROUP, { text: 'second' }, { groupMembers: [B, C] })
	assert.ok(sent2.id, 'the send resolves despite C failing')
	assert.equal(events.distributionFailed.length, 1, 'C distribution failure is announced')
	signal.failC = false
	// C's retry receipt must still be answered from
	// previousMembers — persistDelivered used to drop it.
	const beforeC = port.to(C).length
	port.inject(receiptFrom(C, sent.id))
	await waitFor(() => port.to(C).length === beforeC + 1, 'C resupplied from previousMembers')
	assert.equal(events.retryNotFound.length, 0, 'no distribution-record-missing refusal')
	service.dispose()
})

test('HB-541 addendum 2 control: a previous holder is answered when no send intervenes', async () => {
	const signal = mkSignal()
	const port = new FakePort(signal)
	const { service, events } = makeService(signal, port)
	const sent = await service.send(GROUP, { text: 'first' }, { groupMembers: [B, C] })
	signal.keyId = 200
	port.inject(receiptFrom(B, sent.id))
	await waitFor(() => port.to(B).length === 2, 'B resupplied after rotation')
	const beforeC = port.to(C).length
	port.inject(receiptFrom(C, sent.id))
	await waitFor(() => port.to(C).length === beforeC + 1, 'C resupplied from previousMembers')
	await settle()
	assert.equal(events.retryNotFound.length, 0, 'no refusal on the control path')
	service.dispose()
})
