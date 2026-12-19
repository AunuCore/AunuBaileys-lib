// fix332-fix1664-lockwork-progress-forms — HB-981
// addendum 9 (batch 3.0.32 item 96): the per-device
// lock-work progress notes bumped fresh
// addressFormsOf sets while noteFanoutEncryptEnd
// deleted only the forms captured at note start — a
// LID<->PN link landing mid-fan-out minted a progress
// entry for the fresh form that no end ever deleted,
// one permanent entry per such link in an uncapped
// map (the watchdog sums over forms captured at
// acquire, so the fresh form never helped it either).
// The notes now ride the captured form sets, and the
// map takes the same cap as its handoff-expiry
// neighbour.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628999@s.whatsapp.net'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
	async sendNodeTracked(node) {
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
		return { me: { id: SELF } }
	}
}

class StubSignal {
	constructor(port) {
		this.port = port
		this.linkOnEncrypt = undefined
	}
	async encryptForPeer(peerId, plaintext) {
		if (this.linkOnEncrypt !== undefined) {
			const [pn, lid] = this.linkOnEncrypt
			this.linkOnEncrypt = undefined
			this.port.identity.link(pn, lid)
			// The primary device then fails permanently:
			// the send ends before any handoff note can
			// capture (and later delete) the fresh form,
			// so a progress entry minted for it by the
			// next device's note is orphaned for good.
			throw new SignalError('invalid-bundle', 'the peer bundle is invalid')
		}
		return { kind: 'pkmsg', body: plaintext }
	}
	async decryptFromPeer() {
		return buildOutgoing({ text: 'balasan' }).protoBytes
	}
	async processPeerBundle() {}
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
	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1]), keyId: 1 }
	}
	async processGroupDistribution() {}
	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}
	async decryptFromGroup() {
		return buildOutgoing({ text: 'grup' }).protoBytes
	}
	async resetPeer() {}
}

test('a link landing mid-fan-out leaves no orphaned progress entry', async () => {
	const port = new FakePort(undefined)
	const signal = new StubSignal(port)
	port.signal = signal
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: async () => {}, lockTimeoutMs: 1000 })
	service.start()
	const progress = service['lockWorkProgress']
	try {
		for (const [pn, lid] of [
			['628111@s.whatsapp.net', '456@lid'],
			['628222@s.whatsapp.net', '789@lid'],
			['628333@s.whatsapp.net', '101112@lid']
		]) {
			const user = pn.split('@')[0]
			signal.linkOnEncrypt = [pn, lid]
			await assert.rejects(service.send(pn, { text: 'halo' }, { peerDevices: [`${user}:2@s.whatsapp.net`] }), (err) => err?.code === 'signal/invalid-bundle')
			await sleep(20)
			assert.equal(progress.has(lid), false, `no orphaned progress entry for the mid-fan-out link form ${lid}`)
			assert.equal(progress.size, 0, 'every progress entry is shadowed by a live note and dropped with it')
		}
	} finally {
		service.dispose()
	}
})

test('control: a fan-out without a mid-flight link also leaves the map empty', async () => {
	const port = new FakePort(undefined)
	const signal = new StubSignal(port)
	port.signal = signal
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: async () => {}, lockTimeoutMs: 1000 })
	service.start()
	try {
		await service.send('628111@s.whatsapp.net', { text: 'halo' }, { peerDevices: ['628111:2@s.whatsapp.net'] })
		await sleep(20)
		assert.equal(service['lockWorkProgress'].size, 0)
	} finally {
		service.dispose()
	}
})
