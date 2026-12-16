// fix325-coord10-noise-crypto-species-copies.test.mjs —
// batch 3.0.25 COORD10 item 357 (HB-1004 addendum 303).
//
// The intrinsic subarray in noise/crypto/client built its
// result through Symbol.species: a subclass whose species
// fabricates another buffer substituted its bytes for the
// measured view while every length gate still passed —
// frameMessage framed a fabricated body under a sound
// header, TransportCipher keyed itself on fabricated keys,
// deriveX25519PublicKey derived a wrong public key, and the
// client's cert-root copy stored fabricated bytes. Copies
// are per-index into owned allocations now.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { deriveX25519PublicKey } from '../dist/esm/kernel/session/crypto.js'
import {
	TransportCipher,
	buildStreamIntro,
	frameMessage,
	generateX25519KeyPair
} from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

class FabricatingBytes extends Uint8Array {
	static get [Symbol.species]() {
		return class extends Uint8Array {
			constructor(length) {
				super(length)
				this.fill(9)
			}
		}
	}
}

const fabricating = (bytes) => {
	const view = new FabricatingBytes(bytes.length)
	view.set(bytes)
	return view
}

test('item 357 / HB-1004 add. 303: frameMessage frames the measured bytes, not the species fabrication', () => {
	const genuine = Uint8Array.from({ length: 32 }, (_, index) => index + 1)
	const framed = frameMessage(fabricating(genuine))
	assert.deepEqual([...framed.subarray(0, 3)], [0, 0, 32], 'the header declares the genuine length')
	assert.deepEqual(Buffer.from(framed.subarray(3)), Buffer.from(genuine), 'the body is the genuine payload')
})

test('item 357 / HB-1004 add. 303: buildStreamIntro writes the genuine routing bytes', () => {
	const routing = Uint8Array.from([0xde, 0xad, 0xbe, 0xef, 1, 2, 3])
	const intro = buildStreamIntro(fabricating(routing))
	// 'ED' + 0 + 1 + 3-byte length + routing + stream header.
	assert.deepEqual(Buffer.from(intro.subarray(7, 7 + routing.length)), Buffer.from(routing))
})

test('item 357 / HB-1004 add. 303: TransportCipher keys itself on the genuine keys', () => {
	const sendKey = Uint8Array.from({ length: 32 }, (_, index) => index + 11)
	const recvKey = Uint8Array.from({ length: 32 }, (_, index) => index + 71)
	const ours = new TransportCipher(fabricating(sendKey), fabricating(recvKey))
	const peer = new TransportCipher(recvKey, sendKey)
	const ciphertext = ours.encrypt(new TextEncoder().encode('genuine key material'))
	assert.equal(new TextDecoder().decode(peer.decrypt(ciphertext)), 'genuine key material', 'the peer opens our frame under the genuine key')
})

test('item 357 / HB-1004 add. 303: deriveX25519PublicKey derives from the genuine private bytes', () => {
	const pair = generateX25519KeyPair()
	const derived = deriveX25519PublicKey(fabricating(pair.privateKey))
	assert.deepEqual(Buffer.from(derived), Buffer.from(pair.publicKey))
})

test('item 357 / HB-1004 add. 303: the client cert-root copy stores the genuine root key', async () => {
	const rig = await startFakeServer()
	const store = {
		saved: undefined,
		load: async () => store.saved,
		save: async (creds) => {
			store.saved = creds
		},
		clear: async () => {
			store.saved = undefined
		}
	}
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const client = createClient({
		url: rig.url,
		certRootPublicKey: fabricating(rig.rootPublicKey),
		certRootSerial: 0,
		credsStore: store,
		initialCreds: {
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 4242
		},
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	try {
		// With the fabricated root copy (32 bytes of 9) the
		// certificate chain could never verify and connect
		// failed; the genuine copy lets the handshake open.
		await client.connect()
		const deadline = Date.now() + 5000
		while (rig.clientPayloads.length < 1 && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, 5))
		}

		assert.ok(rig.clientPayloads.length >= 1, 'the handshake completed and the payload reached the server')
	} finally {
		await client.end()
		await rig.close()
	}
})
