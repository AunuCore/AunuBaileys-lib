// fix1526 (HB-795 addendum 111): storeUpsert's disposed re-race
// branch returned the committed verdict without retaining the
// message secret — a send whose commit write was in flight across a
// dispose+start landed in the store, but the secret its
// secure-meta label needed was never retained, so a later
// secret-dependent path (bot msmsg decrypt) had nothing to open
// the payload with. The re-race branch now retains exactly like
// the plain commit path.
import assert from 'node:assert/strict'
import test from 'node:test'
import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const flush = async () => {
	for (let i = 0; i < 20; i++) {
		await sleep(2)
	}
}

class StubSignal {
	constructor() {
		this.plaintext = buildOutgoing({ text: 'halo masuk' }).protoBytes
		this.secretRetentions = []
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2]), keyId: 100 }
	}

	async encryptForGroup(_g, p) {
		return p
	}

	async encryptForPeer(_p, b) {
		return { kind: 'msg', body: b }
	}

	async processPeerBundle() {}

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
	}

	async identityKeyPair() {
		const o = new Uint8Array(33)
		o[0] = 5
		o.fill(12, 1)
		return { publicKey: o, privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}

	async resetPeer() {}

	async decryptFromGroup() {
		return this.plaintext
	}

	async decryptFromPeer() {
		return this.plaintext
	}

	async processGroupDistribution() {}

	async rememberMessageSecret(chatId, messageId, secret, expiresAtMs) {
		this.secretRetentions.push({ chatId, messageId, secretLen: secret?.length, expiresAtMs })
	}
}

class Port {
	constructor(signal) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.handlers = new Map()
		this.sent = []
	}

	sendNode(node) {
		this.sent.push(node)
		return undefined
	}

	async query() {
		throw new Error('no query')
	}

	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}

		set.add(handler)
		return () => { set.delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: A_JID } }
	}
}

const makeGatedService = () => {
	const signal = new StubSignal()
	const port = new Port(signal)
	const bus = new TypedBus()
	const inner = new MemoryMessageStore()
	let gateResolve
	const gate = new Promise((r) => {
		gateResolve = r
	})
	let gateArmed = true
	const store = {
		upsert: async (chatId, message) => {
			if (gateArmed) {
				gateArmed = false
				await gate
			}

			return inner.upsert(chatId, message)
		},
		get: (chatId, id) => inner.get(chatId, id),
		getInbound: (chatId, id) => inner.getInbound(chatId, id)
	}
	const service = new MessagesService(port, bus, { sleep: async () => {}, lockTimeoutMs: 60_000, store })
	service.start()
	return { signal, port, service, inner, openGate: () => gateResolve() }
}

test('control: a plain secure-meta send retains its secret', async () => {
	const { signal, service, openGate } = makeGatedService()
	openGate()
	await service.send(B_JID, { text: 'kontrol' }, { secureMetaServiceLabel: true })
	await flush()
	assert.equal(signal.secretRetentions.length, 1)
	service.dispose()
})

test('a commit re-raced across dispose+start still retains its secret', async () => {
	const { signal, service, inner, openGate } = makeGatedService()
	const sendPromise = service.send(B_JID, { text: 're-race' }, { secureMetaServiceLabel: true, messageId: 'K2-RERACE-1' })
	await flush()
	service.dispose()
	service.start()
	openGate()
	const sent = await sendPromise
	await flush()
	const stored = await inner.get(B_JID, sent.id)
	assert.ok(stored !== undefined, 'the commit landed')
	assert.equal(signal.secretRetentions.length, 1, 'the secret was retained on the re-race path')
	service.dispose()
})
