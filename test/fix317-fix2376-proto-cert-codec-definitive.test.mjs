// fix2376 (HB-513 addendum 6): lawful certificate material
// carrying a definitive field still encoded, and definitive
// bytes still decoded into certificate material. Encoders
// refuse bad-protobuf-value, decoders bad-certificate.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	decodeCertChain,
	decodeCertificateDetails,
	encodeCertChain,
	encodeCertificateDetails
} from '../dist/esm/kernel/session/proto.js'

const refusedBytes = (value, field = 'error', fieldValue = 'read failed') => {
	const answer = Buffer.from(value)
	answer[field] = fieldValue
	return answer
}
const cert = (seed) => ({ details: Buffer.alloc(10, seed), signature: Buffer.alloc(64, seed + 1) })
const chain = () => ({ leaf: cert(1), intermediate: cert(3) })
const details = () => ({ serial: 7, issuerSerial: 3, key: Buffer.alloc(32, 9), notBefore: 100, notAfter: 200 })
const badValue = (err) => err.code === 'session/bad-protobuf-value'
const badCert = (err) => err.code === 'session/bad-certificate'

test('fix2376: encodeCertChain with definitive chain, leaf or bytes refuses', () => {
	assert.ok(encodeCertChain(chain()).length > 0)
	assert.throws(() => encodeCertChain({ ...chain(), error: 'read failed' }), badValue)
	assert.throws(() => encodeCertChain({ ...chain(), leaf: { ...cert(1), acknowledged: false } }), badValue)
	assert.throws(() => encodeCertChain({ ...chain(), intermediate: { ...cert(3), error: 'read failed' } }), badValue)
	assert.throws(
		() => encodeCertChain({ ...chain(), leaf: { details: refusedBytes(Buffer.alloc(10, 1)), signature: Buffer.alloc(64, 2) } }),
		badValue
	)
	assert.throws(
		() => encodeCertChain({ ...chain(), leaf: { details: Buffer.alloc(10, 1), signature: refusedBytes(Buffer.alloc(64, 2), 'acknowledged', false) } }),
		badValue
	)
})

test('fix2376: decodeCertChain with definitive bytes refuses bad-certificate', () => {
	const encoded = encodeCertChain(chain())
	assert.equal(decodeCertChain(encoded).leaf.details.length, 10)
	assert.throws(() => decodeCertChain(refusedBytes(encoded)), badCert)
	assert.throws(() => decodeCertChain(refusedBytes(encoded, 'acknowledged', false)), badCert)
})

test('fix2376: certificate details codec with definitive record, key or bytes refuses', () => {
	const encoded = encodeCertificateDetails(details())
	assert.equal(decodeCertificateDetails(encoded).serial, 7)
	assert.throws(() => encodeCertificateDetails({ ...details(), error: 'read failed' }), badValue)
	assert.throws(() => encodeCertificateDetails({ ...details(), key: refusedBytes(Buffer.alloc(32, 9)) }), badValue)
	assert.throws(() => decodeCertificateDetails(refusedBytes(encoded)), badCert)
	assert.throws(() => decodeCertificateDetails(refusedBytes(encoded, 'acknowledged', false)), badCert)
})

test('fix2376 control: legacy no-data fields stay lawful in this domain', () => {
	assert.ok(encodeCertChain({ ...chain(), error: 0 }).length > 0)
	const encoded = encodeCertificateDetails(details())
	const empty = Buffer.from(encoded)
	empty.error = []
	assert.equal(decodeCertificateDetails(empty).serial, 7)
})

test('fix2376 contrast: error-only chain keeps bad-protobuf-value', () => {
	assert.throws(() => encodeCertChain({ error: 'read failed' }), badValue)
})
