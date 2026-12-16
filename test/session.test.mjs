// L2 session tests: credentials normalization, the pairing state
// machine, and a full Noise XX handshake against the offline fake
// server with encrypted binary-node exchange.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	FrameReassembler,
	MemoryCredsStore,
	NoiseInitiator,
	PairingMachine,
	STREAM_HEADER,
	frameMessage,
	generateX25519KeyPair,
	normalizeCredentials,
	normalizeKeyMaterial
} from '../dist/esm/kernel/session/index.js'
import { WsTransport } from '../dist/esm/kernel/transport/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

// HB-625 addendum 19 / HB-795 addendum 30: normalize proves
// pair consistency and identity != noise.
const genuineIdentity = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const genuineNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const ID_PUB = Buffer.from(genuineIdentity.publicKey.slice(1)).toString('base64')
const ID_PRIV = Buffer.from(genuineIdentity.privateKey).toString('base64')
const NOISE_PUB = Buffer.from(genuineNoise.publicKey.slice(1)).toString('base64')
const NOISE_PRIV = Buffer.from(genuineNoise.privateKey).toString('base64')

test('key material normalization accepts Buffer, Uint8Array and base64', () => {
	const raw = Buffer.alloc(32, 3)
	assert.deepEqual(normalizeKeyMaterial(raw, 32, 'k'), raw)
	assert.deepEqual(normalizeKeyMaterial(new Uint8Array(raw), 32, 'k'), raw)
	assert.deepEqual(normalizeKeyMaterial(raw.toString('base64'), 32, 'k'), raw)
})

test('key material normalization rejects bad shapes with structured errors', () => {
	assert.throws(
		() => normalizeKeyMaterial(Buffer.alloc(16), 32, 'noiseKey'),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-key-material'
	)
	assert.throws(
		() => normalizeKeyMaterial('not base64!!', 32, 'noiseKey'),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-key-material'
	)
	assert.throws(
		() => normalizeKeyMaterial(42, 32, 'noiseKey'),
		(err) => err.name === 'SessionError'
	)
})

test('credentials normalize through the single boundary and snapshot-isolate', async () => {
	const raw = {
		identityKey: { public: ID_PUB, private: ID_PRIV },
		noiseKey: { public: NOISE_PUB, private: NOISE_PRIV },
		registrationId: 42,
		me: { id: '6212345@s.whatsapp.net' }
	}
	const creds = normalizeCredentials(raw)
	assert.equal(creds.registrationId, 42)
	assert.equal(creds.identityKey.publicKey.length, 32)

	const store = new MemoryCredsStore()
	await store.save(creds)
	const loaded = await store.load()
	assert.deepEqual(loaded, creds)
	loaded.identityKey.publicKey.fill(0) // mutating the loaded copy must not corrupt the store
	const reloaded = await store.load()
	assert.equal(reloaded.identityKey.publicKey[0], genuineIdentity.publicKey[1])
})

test('credentials reject an out-of-range registration id', () => {
	// HB-795 add. 43 (3.0.22): genuine distinct pairs, so the
	// registrationId range — not pair consistency or cross-role
	// reuse — is the refusal cause.
	assert.throws(
		() =>
			normalizeCredentials({
				identityKey: { public: ID_PUB, private: ID_PRIV },
				noiseKey: { public: NOISE_PUB, private: NOISE_PRIV },
				registrationId: 99_999
			}),
		(err) => err.name === 'SessionError' && err.code === 'session/bad-credentials'
	)
})

test('pairing machine walks the QR path to registered', () => {
	const machine = new PairingMachine()
	assert.equal(machine.state, 'idle')
	machine.dispatch('begin')
	machine.dispatch('transport-open')
	machine.dispatch('handshake-done')
	assert.equal(machine.state, 'awaiting-scan')
	machine.dispatch('scan-completed')
	machine.dispatch('validation-ok')
	assert.equal(machine.state, 'registered')
})

test('pairing machine rejects illegal transitions and enforces the attempt budget', () => {
	const machine = new PairingMachine({ maxAttempts: 2 })
	assert.throws(
		() => machine.dispatch('scan-completed'),
		(err) => err.name === 'SessionError' && err.code === 'session/illegal-transition'
	)
	machine.dispatch('begin')
	machine.dispatch('attempt-failed')
	machine.dispatch('retry')
	machine.dispatch('attempt-failed')
	assert.throws(
		() => machine.dispatch('retry'),
		(err) => err.code === 'session/attempts-exhausted'
	)
	machine.dispatch('attempts-exhausted')
	assert.equal(machine.state, 'failed')
	machine.dispatch('reset')
	assert.equal(machine.state, 'idle')
	assert.equal(machine.attempts, 0)
})

const runClientHandshake = async (rig, rootPublicKey) => {
	const transport = new WsTransport({ url: rig.url })
	const frames = []
	let notify
	const nextFrame = new Promise((resolve) => (notify = resolve))
	transport.onData((data) => {
		for (const frame of reassembler.push(data)) {
			frames.push(frame)
		}

		if (frames.length > 0 && notify) {
			const n = notify
			notify = undefined
			n(frames.shift())
		}
	})
	const reassembler = new FrameReassembler()
	const initiator = new NoiseInitiator({
		identity: generateX25519KeyPair(),
		prologue: STREAM_HEADER,
		clientPayload: { username: 12345, passive: true },
		certRootPublicKey: rootPublicKey,
		certRootSerial: 0
	})
	await transport.connect()
	const intro = Buffer.concat([Buffer.from(STREAM_HEADER), frameMessage(initiator.clientHello())])
	await transport.send(intro)
	const serverHello = await nextFrame
	const finish = initiator.acceptServerHello(serverHello)
	await transport.send(frameMessage(finish))
	return { transport, cipher: initiator.transport(), serverIdentity: initiator.serverIdentityKey }
}

test('Noise XX handshake + encrypted node echo against the fake server', async () => {
	const rig = await startFakeServer()
	try {
		const { transport, cipher } = await runClientHandshake(rig, rig.rootPublicKey)
		try {
			const node = {
				tag: 'message',
				attrs: { id: 'T1', type: 'text' },
				content: [{ tag: 'body', attrs: {}, content: Buffer.from('hello v3', 'utf8') }]
			}
			const echoed = await new Promise((resolve, reject) => {
				const reassembler = new FrameReassembler()
				transport.onData((data) => {
					for (const frame of reassembler.push(data)) {
						try {
							resolve(decodeNode(cipher.decrypt(frame)))
						} catch (err) {
							reject(err)
						}
					}
				})
				try {
					transport.send(frameMessage(cipher.encrypt(encodeNode(node))))
				} catch (err) {
					reject(err)
				}
			})
			assert.deepEqual(echoed, node)
		} finally {
			transport.dispose()
		}
	} finally {
		await rig.close()
	}
})

test('handshake rejects a chain rooted at an unknown key', async () => {
	const rig = await startFakeServer()
	try {
		const wrongRoot = generateX25519KeyPair()
		await assert.rejects(
			(async () => {
				const transport = new WsTransport({ url: rig.url })
				const reassembler = new FrameReassembler()
				let notify
				const nextFrame = new Promise((resolve) => (notify = resolve))
				transport.onData((data) => {
					for (const frame of reassembler.push(data)) {
						notify?.(frame)
					}
				})
				const initiator = new NoiseInitiator({
					identity: generateX25519KeyPair(),
					prologue: STREAM_HEADER,
					clientPayload: { username: 1, passive: true },
					certRootPublicKey: wrongRoot.publicKey,
					certRootSerial: 0
				})
				await transport.connect()
				await transport.send(Buffer.concat([Buffer.from(STREAM_HEADER), frameMessage(initiator.clientHello())]))
				const serverHello = await nextFrame
				try {
					initiator.acceptServerHello(serverHello)
				} finally {
					transport.dispose()
				}
			})(),
			(err) => err.name === 'SessionError' && err.code === 'session/cert-intermediate-signature'
		)
	} finally {
		await rig.close()
	}
})
