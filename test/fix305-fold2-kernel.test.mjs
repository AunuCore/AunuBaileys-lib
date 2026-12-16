// FIX 3.0.5 fold-2 regression tests — KERNEL cluster.
//
// Covers: HB-792 (ClientFacade.query(null/undefined) on an open
// session threw a synchronous raw TypeError instead of a structured
// promise rejection) and HB-702 addendum 4 (EngineSignalProvider
// .seedIdentity dereferenced the store unwrapped, so a null /
// non-object / throwing store escaped as a raw TypeError or host
// Error instead of a structured SignalError).

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import {
	FrameReassembler,
	MemoryCredsStore,
	NoiseResponder,
	STREAM_HEADER,
	xeddsaSign,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
} from '../dist/esm/kernel/session/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const FAR_FUTURE = 4_102_444_800

const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		notAfter: FAR_FUTURE,
		key: intermediatePair.publicKey,
		issuerSerial: 0
	})
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({
		serial: 2,
		notAfter: FAR_FUTURE,
		key: serverIdentity.publicKey
	})
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
}

const makeRig = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	return {
		rootPair,
		serverIdentity,
		certChain: buildChain(rootPair, serverIdentity),
		connectCount: 0,
		receivedPlain: [],
		receivedRaw: [],
		script: (node) => node
	}
}

class FakeTransport {
	constructor(rig) {
		this.rig = rig
		this._state = 'idle'
		this.dataHandlers = new Set()
		this.closeHandlers = new Set()
		this.errorHandlers = new Set()
		this.responder = new NoiseResponder({
			identity: rig.serverIdentity,
			prologue: STREAM_HEADER,
			certChain: rig.certChain
		})
		this.reassembler = new FrameReassembler()
		this.cipher = undefined
		this.introChecked = false
		this.helloDone = false
	}

	get state() {
		return this._state
	}

	get handlerCount() {
		return this.dataHandlers.size + this.closeHandlers.size + this.errorHandlers.size
	}

	async connect() {
		this._state = 'open'
		this.rig.connectCount += 1
	}

	send(data) {
		if (this._state !== 'open') {
			throw new Error(`fake transport cannot send while ${this._state}`)
		}

		let chunk = data
		if (!this.introChecked) {
			this.introChecked = true
			assert.ok(STREAM_HEADER.every((b, i) => chunk[i] === b), 'first client bytes must start with the stream intro')
			chunk = chunk.subarray(STREAM_HEADER.length)
		}

		for (const frame of this.reassembler.push(chunk)) {
			if (!this.cipher) {
				if (!this.helloDone) {
					this.helloDone = true
					this.deliver(frameMessage(this.responder.acceptClientHello(frame)))
					continue
				}

				const finish323 = this.responder.acceptClientFinish(frame)
				this.cipher = this.responder.transport()
				if (payloadIsLogin(finish323.clientPayload)) {
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(SUCCESS_STANZA))))
				}
				continue
			}

			const node = decodeNode(this.cipher.decrypt(frame))
			this.rig.receivedPlain.push(node)
			this.rig.receivedRaw.push(Buffer.from(frame))
			const reply = this.rig.script(node)
			if (reply) {
				this.deliver(frameMessage(this.cipher.encrypt(encodeNode(reply))))
			}
		}
	}

	deliver(bytes) {
		queueMicrotask(() => {
			for (const handler of [...this.dataHandlers]) {
				handler(bytes)
			}
		})
	}

	async close() {
		if (this._state === 'closed') {
			return
		}

		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler({ code: 1000, reason: 'closed', unexpected: false })
		}
	}

	dispose() {
		this._state = 'closed'
		this.dataHandlers.clear()
		this.closeHandlers.clear()
		this.errorHandlers.clear()
	}

	onData(handler) {
		this.dataHandlers.add(handler)
		return () => this.dataHandlers.delete(handler)
	}

	onClose(handler) {
		this.closeHandlers.add(handler)
		return () => this.closeHandlers.delete(handler)
	}

	onError(handler) {
		this.errorHandlers.add(handler)
		return () => this.errorHandlers.delete(handler)
	}
}

const registeredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const makeClient = (rig, extra = {}) => {
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			return holder.transport
		},
		...extra
	})
	return { client, holder }
}

const isSessionError = (code) => (err) => err.name === 'SessionError' && err.code === code
const isSignalStoreFailed = (err) =>
	err.name === 'SignalError' && err.code === 'signal/store-failed' && !(err instanceof TypeError)

// ---- HB-792 ---------------------------------------------------------------

test('HB-792: query(null) on an open session rejects with SessionError session/bad-query-node, not a synchronous TypeError', async () => {
	const rig = makeRig()
	const store = new MemoryCredsStore()
	const { client } = makeClient(rig, { credsStore: store, initialCreds: registeredRaw() })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		let pending
		assert.doesNotThrow(() => {
			pending = client.session.query(null)
		})
		await assert.rejects(pending, isSessionError('session/bad-query-node'))
	} finally {
		await client.end()
	}
})

test('HB-792: query(undefined) on an open session rejects with SessionError session/bad-query-node, not a synchronous TypeError', async () => {
	const rig = makeRig()
	const store = new MemoryCredsStore()
	const { client } = makeClient(rig, { credsStore: store, initialCreds: registeredRaw() })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		let pending
		assert.doesNotThrow(() => {
			pending = client.session.query(undefined)
		})
		await assert.rejects(pending, isSessionError('session/bad-query-node'))
	} finally {
		await client.end()
	}
})

test('HB-792: a valid query still works on an open session', async () => {
	const rig = makeRig()
	const store = new MemoryCredsStore()
	const { client } = makeClient(rig, { credsStore: store, initialCreds: registeredRaw() })
	try {
		await client.connect()
		const node = { tag: 'iq', attrs: { type: 'get', to: 's.whatsapp.net' }, content: [{ tag: 'ping', attrs: {} }] }
		const reply = await client.session.query(node, 2000)
		assert.equal(reply.tag, 'iq')
		assert.ok(reply.attrs.id, 'the facade assigns a query id')
	} finally {
		await client.end()
	}
})

// ---- HB-702 addendum 4 ------------------------------------------------------

const validSeed = async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await donor.identityKeyPair()
	const registrationId = await donor.registrationId()
	return { identity, registrationId }
}

test('HB-702 add.4: a null store refuses at construction with SignalError signal/invalid-argument', async () => {
	// HB-975 addendum 53: required store slots are validated
	// at construction, so a non-store never reaches seedIdentity.
	assert.throws(
		() => new EngineSignalProvider(null),
		(err) => err instanceof SignalError && err.code === 'signal/invalid-argument'
	)
})

test('HB-702 add.4: a non-object store refuses at construction with SignalError signal/invalid-argument', async () => {
	assert.throws(
		() => new EngineSignalProvider('not-a-store'),
		(err) => err instanceof SignalError && err.code === 'signal/invalid-argument'
	)
})

test('HB-702 add.4: seedIdentity with a throwing store rejects with SignalError signal/store-failed', async () => {
	const seed = await validSeed()
	class ThrowingStore extends InMemorySignalStore {
		async loadIdentity() {
			throw new Error('host store boom')
		}
	}
	const provider = new EngineSignalProvider(new ThrowingStore())
	await assert.rejects(() => provider.seedIdentity(seed), isSignalStoreFailed)
})

test('HB-702 add.4: seedIdentity with a healthy store still seeds an empty store', async () => {
	const seed = await validSeed()
	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	await provider.seedIdentity(seed)
	const storedIdentity = await store.loadIdentity()
	assert.ok(storedIdentity)
	assert.deepEqual(Buffer.from(storedIdentity.publicKey), Buffer.from(seed.identity.publicKey))
	assert.equal(await store.loadRegistrationId(), seed.registrationId)
})
