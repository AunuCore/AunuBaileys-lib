// fix328-fix1169 — batch 3.0.28 item 3 (HB-609 addendum 117):
// a stored sender-key signingPublicKey diverged from the
// sender's made every genuine group message fail its
// signature as a plain content failure — no named verdict,
// no persistence run, no escalation — and the genuine
// re-distribution that heals every other sender-key failure
// was refused as a forgery (distribution-mismatch), so the
// channel wedged until a sender rotation nobody requested.
// The provider now names the verdict with the structured
// signatureFailure marker, the service counts a persistent
// run to escalation, and a chain-consistent re-distribution
// heals the diverged stored signing key. Trials fail
// without the fix; controls pin the forgery refusal and
// the healthy roundtrip.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { EngineSignalProvider } from '../dist/esm/signal/engine-provider.js'
import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'

const enc = new TextEncoder()
const dec = new TextDecoder()
const GROUP = '120363123456789012@g.us'
const SENDER = '628444'

const divergedReceiver = async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const recvStore = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(recvStore)
	const { distributionMessage } = await sender.createGroupSession(GROUP)
	const ciphertexts = []
	for (let i = 0; i < 3; i += 1) {
		ciphertexts.push(await sender.encryptForGroup(GROUP, enc.encode(`pesan-${i}`)))
	}

	await receiver.processGroupDistribution(GROUP, SENDER, distributionMessage)
	const first = await receiver.decryptFromGroup(GROUP, SENDER, ciphertexts[0])
	assert.equal(dec.decode(first), 'pesan-0')
	// Diverge the stored signing key to another well-formed
	// key: the chain still steps correctly, but no genuine
	// signature verifies against the stored key.
	const stateKeys = await recvStore.senderKeyStateKeys()
	const stateKey = stateKeys.find((key) => key.includes(SENDER))
	assert.ok(stateKey, `no sender-key state stored for ${SENDER}: ${JSON.stringify(stateKeys)}`)
	const stored = await recvStore.loadSenderKeyState(stateKey)
	assert.ok(stored, 'stored sender-key state missing')
	const other = new EngineSignalProvider(new InMemorySignalStore())
	const otherSession = await other.createGroupSession(GROUP)
	const otherDist = JSON.parse(dec.decode(otherSession.distributionMessage))
	const wrongSigning = new Uint8Array(Buffer.from(otherDist.signingPublicKey, 'base64'))
	await recvStore.saveSenderKeyState(stateKey, { ...stored, signingPublicKey: wrongSigning })
	return { sender, receiver, distributionMessage, ciphertexts, otherSession }
}

test('fix1169: the signature verdict carries the structured marker', async () => {
	const { receiver, ciphertexts } = await divergedReceiver()
	await assert.rejects(receiver.decryptFromGroup(GROUP, SENDER, ciphertexts[1]), (error) => {
		return error instanceof SignalError && error.code === 'signal/invalid-ciphertext' && error.context?.signatureFailure === true
	})
})

test('fix1169: a chain-consistent genuine re-distribution heals the diverged signing key', async () => {
	const { receiver, distributionMessage, ciphertexts } = await divergedReceiver()
	await receiver.processGroupDistribution(GROUP, SENDER, distributionMessage)
	const healed = await receiver.decryptFromGroup(GROUP, SENDER, ciphertexts[1])
	assert.equal(dec.decode(healed), 'pesan-1')
	const next = await receiver.decryptFromGroup(GROUP, SENDER, ciphertexts[2])
	assert.equal(dec.decode(next), 'pesan-2')
})

test('fix1169 control: a forged distribution with a foreign chain still refuses', async () => {
	const { receiver, distributionMessage, otherSession } = await divergedReceiver()
	// Same key id as the stored chain, but the signing key
	// AND the chain key are a foreign chain's: no chain
	// consistency proof exists, so the forgery verdict
	// stands.
	const genuine = JSON.parse(dec.decode(distributionMessage))
	const foreign = JSON.parse(dec.decode(otherSession.distributionMessage))
	const forged = enc.encode(JSON.stringify({ ...genuine, iteration: genuine.iteration + 1, chainKey: foreign.chainKey, signingPublicKey: foreign.signingPublicKey }))
	await assert.rejects(receiver.processGroupDistribution(GROUP, SENDER, forged), (error) => {
		return error instanceof SignalError && error.code === 'signal/distribution-mismatch'
	})
})

class StubSignal {
	constructor() {
		this.groupDecryptError = undefined
	}

	async encryptForPeer(peerId, plaintext) {
		return { kind: 'pkmsg', body: plaintext }
	}

	async decryptFromPeer() {
		return buildOutgoing({ text: 'balasan' }).protoBytes
	}

	async processPeerBundle() {}

	async ownPreKeyBundle() {
		return {
			registrationId: 1,
			identityKey: new Uint8Array([1]),
			signedPreKey: { keyId: 1, publicKey: new Uint8Array([2]), signature: new Uint8Array([3]) },
			preKey: { keyId: 1, publicKey: new Uint8Array([4]) }
		}
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async rotateGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 2 }
	}

	async processGroupDistribution() {}

	async encryptForGroup(groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		if (this.groupDecryptError !== undefined) {
			throw this.groupDecryptError
		}

		return buildOutgoing({ text: 'grup' }).protoBytes
	}

	async resetPeer() {}

	async peerSessionInfo() {
		return { registrationId: 4242, baseKey: 'base-key' }
	}

	async identityKeyPair() {
		const publicKey = new Uint8Array(33)
		publicKey[0] = 5
		publicKey.fill(12, 1)
		return { publicKey, privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}
}

class FakePort {
	constructor(signal) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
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
		return { me: { id: '628111@s.whatsapp.net' } }
	}

	async query() {
		throw new Error('query is not used')
	}

	sendNode(node) {
		this.sent.push(node)
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}
}

test('fix1169: a persistent group signature run escalates at the threshold', async () => {
	const signal = new StubSignal()
	signal.groupDecryptError = new SignalError('invalid-ciphertext', 'group ciphertext signature does not verify', {
		signatureFailure: true
	})
	const port = new FakePort(signal)
	const bus = new TypedBus()
	const failures = []
	const escalations = []
	bus.on('messages.decrypt-failure', (event) => failures.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => escalations.push(event))
	const service = new MessagesService(port, bus, { sleep: () => Promise.resolve() })
	service.start()
	const groupNode = (id) => ({
		tag: 'message',
		attrs: { from: '120363001@g.us', participant: '628222@s.whatsapp.net', id, type: 'text' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([9]) }]
	})
	for (const id of ['GS-1', 'GS-2', 'GS-3']) {
		port.inject(groupNode(id))
	}

	for (let i = 0; i < 100 && failures.length < 3; i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	await new Promise((resolve) => setTimeout(resolve, 40))
	assert.equal(failures.length, 3)
	assert.equal(escalations.length, 1)
	assert.equal(escalations[0].code, 'signal/invalid-ciphertext')
	service.dispose()
})

test('fix1169 control: one signature failure alone does not escalate', async () => {
	const signal = new StubSignal()
	signal.groupDecryptError = new SignalError('invalid-ciphertext', 'group ciphertext signature does not verify', {
		signatureFailure: true
	})
	const port = new FakePort(signal)
	const bus = new TypedBus()
	const failures = []
	const escalations = []
	bus.on('messages.decrypt-failure', (event) => failures.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => escalations.push(event))
	const service = new MessagesService(port, bus, { sleep: () => Promise.resolve() })
	service.start()
	port.inject({
		tag: 'message',
		attrs: { from: '120363001@g.us', participant: '628222@s.whatsapp.net', id: 'GS-1', type: 'text' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([9]) }]
	})
	for (let i = 0; i < 100 && failures.length < 1; i += 1) {
		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	await new Promise((resolve) => setTimeout(resolve, 40))
	assert.equal(failures.length, 1)
	assert.equal(escalations.length, 0)
	service.dispose()
})
