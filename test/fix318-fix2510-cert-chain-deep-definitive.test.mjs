// fix2510 (HB-513 addendum 8): a lawful cert chain
// carrying a definitive errors field on the intermediate
// record, either signature, or the intermediate details
// still encoded byte-identical to the control (fix2376
// judged acknowledged/error only). The definitive
// judgement now covers errors at every layer of
// encodeCertificate, refusing session/bad-protobuf-value
// like the error-only chain. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decodeCertChain, encodeCertChain } from '../dist/esm/kernel/session/proto.js'

const cert = (seed) => ({ details: Buffer.alloc(36, seed), signature: Buffer.alloc(64, seed + 1) })
const chain = () => ({ leaf: cert(1), intermediate: cert(3) })
const badValue = (err) => err.code === 'session/bad-protobuf-value'
const withErrors = (value) => Object.assign(value, { errors: [{ message: 'read failed' }] })

test('fix2510 control: a plain chain encodes and decodes', () => {
	const encoded = encodeCertChain(chain())
	assert.equal(encoded.length, 212)
	assert.equal(decodeCertChain(encoded).intermediate.signature.length, 64)
	// Legacy no-data fields stay lawful in this domain.
	assert.equal(encodeCertChain({ ...chain(), errors: [] }).length, 212)
	assert.equal(encodeCertChain({ ...chain(), intermediate: { ...cert(3), errors: 0 } }).length, 212)
})

const layers = [
	['chain record', () => withErrors(chain())],
	['leaf record', () => ({ ...chain(), leaf: withErrors(cert(1)) })],
	['intermediate record', () => ({ ...chain(), intermediate: withErrors(cert(3)) })],
	['leaf details', () => ({ ...chain(), leaf: { details: withErrors(Buffer.alloc(36, 1)), signature: Buffer.alloc(64, 2) } })],
	['leaf signature', () => ({ ...chain(), leaf: { details: Buffer.alloc(36, 1), signature: withErrors(Buffer.alloc(64, 2)) } })],
	[
		'intermediate details',
		() => ({ ...chain(), intermediate: { details: withErrors(Buffer.alloc(36, 3)), signature: Buffer.alloc(64, 4) } })
	],
	[
		'intermediate signature',
		() => ({ ...chain(), intermediate: { details: Buffer.alloc(36, 3), signature: withErrors(Buffer.alloc(64, 4)) } })
	]
]

for (const [layer, build] of layers) {
	test(`fix2510: definitive errors on the ${layer} refuses bad-protobuf-value`, () => {
		assert.throws(() => encodeCertChain(build()), badValue)
	})
}

test('fix2510 contrast: error-only chain keeps bad-protobuf-value', () => {
	assert.throws(() => encodeCertChain({ error: 'read failed' }), badValue)
	assert.throws(() => encodeCertChain({ errors: [{ message: 'read failed' }] }), badValue)
})
