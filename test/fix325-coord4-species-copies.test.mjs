// fix325-coord4-species-copies.test.mjs — batch 3.0.25
// COORD4 item 307 (HB-1004 addendum 302).
//
// Three copy sites materialized through the intrinsic
// subarray, whose result is built through Symbol.species:
// a subclass whose species fabricates another buffer
// silently substituted its bytes for the measured view
// (payload keys, protobuf bytes fields, pairing refs and
// the companion-hello ephemeral). Copies are per-index
// into an owned allocation.

import assert from 'node:assert/strict'
import test from 'node:test'

import { composeClientPayload } from '../dist/esm/client/payload.js'
import { buildPairingCompanionHelloNode, pairingRefsEqual } from '../dist/esm/kernel/session/pairing-code.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { generateX25519KeyPair, normalizeCredentials } from '../dist/esm/kernel/session/index.js'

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

test('item 307 / HB-1004 add. 302: ProtoWriter.bytesField copies the measured bytes, not the species fabrication', () => {
	const writer = new ProtoWriter()
	writer.bytesField(1, fabricating(Buffer.from([1, 2, 3, 4, 5, 6, 7, 8])))
	const encoded = writer.finish()
	// tag(1, wire 2) + length 8 + the eight genuine bytes.
	assert.deepEqual([...encoded], [0x0a, 8, 1, 2, 3, 4, 5, 6, 7, 8])
})

test('item 307 / HB-1004 add. 302: pairing refs compare by their genuine bytes', () => {
	const genuine = Buffer.from('ref-genuine-01', 'utf8')
	assert.equal(pairingRefsEqual(fabricating(genuine), genuine), true)
})

test('item 307 / HB-1004 add. 302: the companion-hello ephemeral carries the genuine key', () => {
	const ephemeral = generateX25519KeyPair()
	const node = buildPairingCompanionHelloNode({
		phone: '628123456789',
		code: 'ABCD1234',
		ephemeralPublicKey: fabricating(ephemeral.publicKey)
	})
	const stage = node.content[0]
	const ephemeralNode = stage.content.find((entry) => entry.tag === 'ephemeral')
	assert.deepEqual(Buffer.from(ephemeralNode.content), Buffer.from(ephemeral.publicKey))
})

test('item 307 / HB-1004 add. 302: payload key material is copied from the measured view', () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const signed = generateX25519KeyPair()
	const creds = normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242
	})
	const payload = composeClientPayload(creds, {}, {
		signedPreKey: {
			keyId: 1,
			publicKey: fabricating(signed.publicKey),
			signature: fabricating(Buffer.alloc(64, 7))
		}
	})
	const pairing = payload.devicePairingData
	// eSkeyVal is the 33-byte prefixed form of the genuine key.
	assert.deepEqual(Buffer.from(pairing.eSkeyVal.subarray(1)), Buffer.from(signed.publicKey))
	assert.deepEqual(Buffer.from(pairing.eSkeySig), Buffer.alloc(64, 7))
})
