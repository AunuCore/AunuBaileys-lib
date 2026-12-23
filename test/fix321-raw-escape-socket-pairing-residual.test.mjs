// fix321-raw-escape-socket-pairing-residual.test.mjs — HB-1004 add. 187.
// Eight socket/pairing sites let raw host throws escape without a
// code: subarray-member copies (noise keypair/cert chain, pairing
// ref, payload keys), the finishPairing spread, version-resolver
// option reads, iq node reads, and the live bus.emit read.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient, composeClientPayload, createConnectVersionResolver } from '../dist/esm/client/index.js'
import {
	NoiseInitiator,
	NoiseResponder,
	STREAM_HEADER,
	generateX25519KeyPair,
	pairingRefsEqual
} from '../dist/esm/kernel/session/index.js'
import { PresenceService, requireIqResult, stanzaErrorOf } from '../dist/esm/services/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const shadowSubarray = (bytes) => {
	Object.defineProperty(bytes, 'subarray', {
		value() {
			throw new Error('shadow-subarray')
		}
	})
	return bytes
}

const isStructured = (err) => err && typeof err.code === 'string' && !(err instanceof TypeError)

test('HB-1004 add. 187: NoiseInitiator identity copy survives a subarray shadow', () => {
	const identity = generateX25519KeyPair()
	const initiator = new NoiseInitiator({
		identity: { publicKey: shadowSubarray(new Uint8Array(identity.publicKey)), privateKey: identity.privateKey },
		prologue: STREAM_HEADER,
		clientPayload: { passive: false }
	})
	assert.ok(initiator.clientHello().length > 0)
})

test('HB-1004 add. 187: NoiseResponder cert-chain copy survives a subarray shadow', () => {
	const identity = generateX25519KeyPair()
	const chain = {
		leaf: { details: shadowSubarray(new Uint8Array([1, 2, 3])), signature: new Uint8Array(64) },
		intermediate: { details: new Uint8Array([4, 5]), signature: new Uint8Array(64) }
	}
	const responder = new NoiseResponder({ identity, prologue: STREAM_HEADER, certChain: chain })
	assert.ok(responder)
})

test('HB-1004 add. 187: pairing ref comparison survives a subarray shadow', () => {
	const ref = shadowSubarray(new Uint8Array([10, 20, 30]))
	assert.equal(pairingRefsEqual(ref, new Uint8Array([10, 20, 30])), true)
	assert.equal(pairingRefsEqual(ref, new Uint8Array([10, 20, 31])), false)
})

test('HB-1004 add. 187: payload key copy survives a subarray shadow; a Proxy view refuses structured', () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const signedPreKey = generateX25519KeyPair()
	const registration = { signedPreKey: { keyId: 7, publicKey: signedPreKey.publicKey, signature: new Uint8Array(64) } }
	// Registration mode exercises requireKeyBytes on the
	// identity key (eIdent).
	const creds = {
		identityKey: { publicKey: shadowSubarray(new Uint8Array(identity.publicKey)), privateKey: identity.privateKey },
		noiseKey: { publicKey: noise.publicKey, privateKey: noise.privateKey },
		registrationId: 4242
	}
	const payload = composeClientPayload(creds, {}, registration)
	assert.ok(payload.devicePairingData)
	// HB-1035 addendum 20: eIdent rides 33-byte 0x05-prefixed; the
	// key bytes after the prefix are the shadow-surviving copy.
	assert.equal(payload.devicePairingData.eIdent[0], 0x05)
	assert.deepEqual([...payload.devicePairingData.eIdent.subarray(1)], [...identity.publicKey])
	const proxyCreds = {
		...creds,
		identityKey: { publicKey: new Proxy(new Uint8Array(32), {}), privateKey: identity.privateKey }
	}
	assert.throws(() => composeClientPayload(proxyCreds, {}, registration), (err) => isStructured(err) && err.code === 'session/bad-credentials')
})

test('HB-1004 add. 187: version resolver option getters refuse structured', () => {
	const throwing = {}
	Object.defineProperty(throwing, 'storage', {
		get() {
			throw new Error('boom-storage')
		}
	})
	assert.throws(() => createConnectVersionResolver(throwing), (err) => isStructured(err) && err.code === 'session/bad-version-options')
	const throwingFetch = {}
	Object.defineProperty(throwingFetch, 'fetchLatest', {
		get() {
			throw new Error('boom-fetch')
		}
	})
	assert.throws(() => createConnectVersionResolver(throwingFetch), (err) => isStructured(err) && err.code === 'session/bad-version-options')
})

test('HB-1004 add. 187: iq node reads survive throwing getters', () => {
	const badAttrs = { tag: 'iq', content: [] }
	Object.defineProperty(badAttrs, 'attrs', {
		get() {
			throw new Error('boom-attrs')
		}
	})
	assert.equal(stanzaErrorOf(badAttrs), undefined)
	const badTag = { attrs: { type: 'result' }, content: [] }
	Object.defineProperty(badTag, 'tag', {
		get() {
			throw new Error('boom-tag')
		}
	})
	assert.throws(() => requireIqResult(badTag, 'probe'), (err) => isStructured(err) && err.code === 'iq/invalid-response')
})

test('HB-1004 add. 187: PresenceService emits through the construction-time bus snapshot', async () => {
	const emitted = []
	const bus = {
		emit(event, payload) {
			emitted.push({ event, payload })
		}
	}
	const sent = []
	const port = {
		onNode: () => () => {},
		sendNode: (node) => { sent.push(node) }, // fix2030: void ack; push() number is a refused primitive ack
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
	}
	const service = new PresenceService(port, bus)
	Object.defineProperty(bus, 'emit', {
		get() {
			throw new Error('boom-emit')
		}
	})
	await service.sendPresenceUpdate('available')
	assert.equal(sent.length, 1)
	assert.equal(emitted.length, 1)
	assert.equal(emitted[0].payload.id, '628111@s.whatsapp.net')
})

test('HB-1004 add. 187: finishPairing spread of hostile rawCreds refuses structured', async () => {
	const rig = await startFakeServer({
		script: (node) => (node.tag === 'iq' && node.attrs?.id ? { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] } : undefined)
	})
	const client = createClient({ url: rig.url, certRootPublicKey: rig.rootPublicKey, certRootSerial: 0, fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false } })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		const hostile = {}
		Object.defineProperty(hostile, 'identityKey', {
			enumerable: true,
			get() {
				throw new Error('boom-creds')
			}
		})
		await assert.rejects(
			() => client.completePairing(hostile),
			(err) => isStructured(err) && err.code === 'session/bad-credentials'
		)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
