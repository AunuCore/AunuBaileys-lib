// fix2321 (HB-1004 addendum 400): lawful Noise handshake
// flight bytes (clientHello/serverHello/clientFinish)
// carrying definitive failure fields were accepted and the
// full handshake ran over them. They now refuse
// session/bad-protobuf at each accept boundary, like
// non-bytes flight material. Fully offline against a local
// responder rig with a self-issued certificate chain.

import assert from 'node:assert/strict'
import test from 'node:test'

import { composeClientPayload } from '../dist/esm/client/payload.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	NoiseInitiator,
	NoiseResponder,
	STREAM_HEADER,
	encodeCertificateDetails,
	generateX25519KeyPair,
	xeddsaSign
} from '../dist/esm/kernel/session/index.js'

const isBadProtobuf = (err) => err instanceof KernelError && err.code === 'session/bad-protobuf'
const withFields = (bytes, fields) => Object.assign(Buffer.from(bytes), fields)
const FAR_FUTURE = 4_102_444_800

const makeRig = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({ serial: 1, notAfter: FAR_FUTURE, key: intermediatePair.publicKey, issuerSerial: 0 })
	const leafDetails = encodeCertificateDetails({ serial: 2, notAfter: FAR_FUTURE, key: serverIdentity.publicKey })
	const certChain = {
		leaf: { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) },
		intermediate: { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	}
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const initiator = new NoiseInitiator({
		identity,
		prologue: Uint8Array.from(STREAM_HEADER),
		clientPayload: composeClientPayload({ identityKey: identity, noiseKey: noise, registrationId: 4242, me: { id: '628111@s.whatsapp.net' } }, {}),
		certRootPublicKey: rootPair.publicKey,
		certRootSerial: 0
	})
	const responder = new NoiseResponder({ identity: serverIdentity, prologue: STREAM_HEADER, certChain })
	return { initiator, responder }
}

test('fix2321 control: lawful flights complete the handshake', () => {
	const { initiator, responder } = makeRig()
	const clientHello = initiator.clientHello()
	assert.equal(clientHello.length, 36)
	const serverHello = responder.acceptClientHello(clientHello)
	const clientFinish = initiator.acceptServerHello(serverHello)
	const { clientIdentity, clientPayload } = responder.acceptClientFinish(clientFinish)
	assert.equal(clientIdentity.length, 32)
	assert.ok(clientPayload.length > 0)
	// Legacy no-data fields stay lawful in the session domain.
	const legacy = makeRig()
	const legacyHello = withFields(legacy.initiator.clientHello(), { error: 0, errors: [] })
	assert.ok(legacy.responder.acceptClientHello(legacyHello).length > 0)
})

test('fix2321: clientHello bytes with error refuse at the responder', () => {
	const { initiator, responder } = makeRig()
	assert.throws(() => responder.acceptClientHello(withFields(initiator.clientHello(), { error: 'refused' })), isBadProtobuf)
})

test('fix2321: serverHello bytes with errors refuse at the initiator', () => {
	const { initiator, responder } = makeRig()
	const serverHello = responder.acceptClientHello(initiator.clientHello())
	assert.throws(() => initiator.acceptServerHello(withFields(serverHello, { errors: ['refused'] })), isBadProtobuf)
})

test('fix2321: clientFinish bytes with acknowledged-false refuse at the responder', () => {
	const { initiator, responder } = makeRig()
	const serverHello = responder.acceptClientHello(initiator.clientHello())
	const clientFinish = initiator.acceptServerHello(serverHello)
	assert.throws(() => responder.acceptClientFinish(withFields(clientFinish, { acknowledged: false })), isBadProtobuf)
})

test('fix2321 contrast: non-bytes flight material refuses the same way', () => {
	const { responder } = makeRig()
	assert.throws(() => responder.acceptClientHello('refused'), isBadProtobuf)
})
