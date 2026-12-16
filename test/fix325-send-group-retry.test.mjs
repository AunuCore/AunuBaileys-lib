// fix325-send-group-retry.test.mjs — batch 3.0.25 SEND
// regressions: HB-688 addendum 3 (group-retry requester
// must be a user address), HB-1044 addenda 11 + 13 (the
// rotation branch re-reads the current record — a departed
// member is never resurrected from a stale snapshot, and
// a fresher record is never overwritten). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const B = '628222@s.whatsapp.net'
const C = '628333@s.whatsapp.net'
const GROUP = '120363091111111111@g.us'
const instantSleep = async () => {}

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 300; i += 1) {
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
		plaintext: buildOutgoing({ text: 'halo' }).protoBytes,
		encryptDelayFor: undefined,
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
		if (signal.encryptDelayFor !== undefined && slot.startsWith(signal.encryptDelayFor)) {
			await new Promise((r) => setTimeout(r, 60))
		}
		return { kind: 'msg', body: pt }
	}
	signal.processPeerBundle = async () => {}
	signal.resetPeer = async () => {}
	return signal
}

const makeService = (signal, port) => {
	const bus = new TypedBus()
	const events = { retryNotFound: [] }
	bus.on('messages.retry-not-found', (e) => events.retryNotFound.push(e))
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()
	return { service, events }
}

test('HB-688 addendum 3: a group-domain participant does not shadow the user requester', async () => {
	const signal = mkSignal()
	const port = new FakePort(signal)
	const { service } = makeService(signal, port)
	const sent = await service.send(GROUP, { text: 'first' }, { groupMembers: [B, C] })
	const before = port.to(B).length
	// participant names the group itself; from names the member.
	port.inject({ tag: 'receipt', attrs: { from: B, to: GROUP, id: sent.id, type: 'retry', participant: GROUP } })
	await waitFor(() => port.to(B).length === before + 1, 'B resupplied via the from requester')
	service.dispose()
})

test('HB-688 addendum 3: no user-address candidate is an observable drop', async () => {
	const signal = mkSignal()
	const port = new FakePort(signal)
	const { service, events } = makeService(signal, port)
	const sent = await service.send(GROUP, { text: 'first' }, { groupMembers: [B, C] })
	port.sent = []
	port.inject({ tag: 'receipt', attrs: { from: GROUP, to: GROUP, id: sent.id, type: 'retry', participant: GROUP } })
	await settle()
	assert.equal(port.to(B).length + port.to(C).length, 0, 'no distribution leaves')
	assert.ok(events.retryNotFound.length >= 1, 'the drop is observable')
	service.dispose()
})

test('HB-1044 addenda 11+13: a rotation re-supply never resurrects a departed member', async () => {
	const signal = mkSignal()
	const port = new FakePort(signal)
	const { service, events } = makeService(signal, port)
	const sent = await service.send(GROUP, { text: 'first' }, { groupMembers: [B, C] })
	// B's retry receipt under a rotated chain: the
	// distribution encrypt is slow, and while it runs a
	// group send departs C (record replaced without C).
	signal.keyId = 200
	signal.encryptDelayFor = '628222'
	port.inject({ tag: 'receipt', attrs: { from: B, to: GROUP, id: sent.id, type: 'retry', participant: B } })
	await new Promise((r) => setTimeout(r, 10))
	signal.encryptDelayFor = undefined
	await service.send(GROUP, { text: 'depart C' }, { groupMembers: [B] })
	await settle()
	// C departed: its retry receipt must be refused, not
	// answered from a resurrected previousMembers entry.
	const beforeC = port.to(C).length
	port.inject({ tag: 'receipt', attrs: { from: C, to: GROUP, id: sent.id, type: 'retry', participant: C } })
	await settle()
	assert.equal(port.to(C).length, beforeC, 'the departed member receives no chain')
	assert.ok(
		events.retryNotFound.some((e) => e.reason === 'distribution-record-missing'),
		'the refusal is observable'
	)
	service.dispose()
})
