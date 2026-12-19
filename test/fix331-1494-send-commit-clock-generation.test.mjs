// fix331-fix1494 — batch 3.0.31 (HB-698 addendum 53,
// run-3057): the send commit read the host clock
// (safeNow) while constructing the outbound record,
// after the post-flush generation check — a clock that
// reentrantly disposed and restarted the service left
// the primary upsert running in the new generation and
// the send resolving as its own success. The generation
// is now re-checked immediately before the primary
// upsert, raising the same flushed disposed refusal.
// Fully offline: real signal providers paired in-process,
// the run-3057 probe rig.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const A_ID = '628111'
const B_ID = '628222'
const FIXED_NOW = 1700000000000
const instantSleep = async () => {}

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
		this.onMessageFrame = undefined
	}

	sendNode(node) {
		this.sent.push(node)
		if (node.tag === 'message') {
			this.onMessageFrame?.(node)
		}
	}

	async query() {
		throw new Error('query unused')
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
		return { me: { id: this.meJid } }
	}

	messages() {
		return this.sent.filter((n) => n.tag === 'message')
	}
}

const bundleFor = async (provider, preKeyStart = 1) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

const paired = async () => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 100))
	return a
}

test('fix1494: a clock cycling dispose+start at the commit point refuses the send as disposed (flushed)', async () => {
	const a = await paired()
	const store = new MemoryMessageStore()
	const port = new FakePort(a, A_JID)
	const bus = new TypedBus()
	let flushed = false
	let fired = false
	let service
	const now = () => {
		if (flushed && !fired) {
			fired = true
			service.dispose()
			service.start()
		}

		return FIXED_NOW
	}
	service = new MessagesService(port, bus, { store, sleep: instantSleep, now })
	service.start()
	port.onMessageFrame = () => {
		flushed = true
	}
	await assert.rejects(
		service.send(B_JID, { text: 'clock-commit' }, { messageId: 'CLK-1' }),
		(err) => err instanceof KernelError && err.code === 'messages/disposed' && err.context?.flushed === true
	)
	assert.equal(fired, true)
	assert.equal(port.messages().length, 1)
	assert.equal(store.get(B_JID, 'CLK-1'), undefined)
	service.dispose()
})

test('fix1494 control: a plain clock commits and resolves', async () => {
	const a = await paired()
	const store = new MemoryMessageStore()
	const port = new FakePort(a, A_JID)
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { store, sleep: instantSleep, now: () => FIXED_NOW })
	service.start()
	const result = await service.send(B_JID, { text: 'plain' }, { messageId: 'CLK-2' })
	assert.equal(result.id, 'CLK-2')
	assert.notEqual(store.get(B_JID, 'CLK-2'), undefined)
	service.dispose()
})
