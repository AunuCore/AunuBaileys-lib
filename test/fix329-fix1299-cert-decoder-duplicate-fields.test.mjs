// fix1299 (HB-609 addendum 130): the certificate
// decoders (chain, certificate, details) read known
// fields first-wins with no wire discipline — a
// duplicated key or expiry let a peer smuggle a
// second interpretation of the certificate past
// verification, chosen by field order alone. Known
// fields now assert wire type and singularity, the
// handshake envelope's discipline.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	decodeCertChain,
	decodeCertificateDetails,
	encodeCertChain,
	encodeCertificateDetails,
	generateX25519KeyPair,
	xeddsaSign
} from '../dist/esm/kernel/session/index.js'

const FAR_FUTURE = 4102444800
const EXPIRED = 1000000000
const codeOf = (e) => (e && typeof e === 'object' && typeof e.code === 'string' ? e.code : String(e))

const bytesField = (field, bytes) => {
	const out = [field * 8 + 2]
	let length = bytes.length
	do {
		let byte = length % 128
		length = Math.floor(length / 128)
		if (length > 0) byte += 128
		out.push(byte)
	} while (length > 0)
	return new Uint8Array([...out, ...bytes])
}
const varintField = (field, value) => {
	const out = [field * 8]
	let rest = value
	do {
		let byte = rest % 128
		rest = Math.floor(rest / 128)
		if (rest > 0) byte += 128
		out.push(byte)
	} while (rest > 0)
	return new Uint8Array(out)
}
const concat = (...parts) => {
	const total = parts.reduce((sum, part) => sum + part.length, 0)
	const out = new Uint8Array(total)
	let offset = 0
	for (const part of parts) {
		out.set(part, offset)
		offset += part.length
	}
	return out
}

const buildChain = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({ serial: 1, notAfter: FAR_FUTURE, key: intermediatePair.publicKey, issuerSerial: 0 })
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({ serial: 2, notAfter: FAR_FUTURE, key: serverIdentity.publicKey })
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate, serverIdentity }
}

test('fix1299: duplicate certificate-details fields are refused, not first-wins', () => {
	const keyA = generateX25519KeyPair().publicKey
	const keyB = generateX25519KeyPair().publicKey
	const details = encodeCertificateDetails({ serial: 2, notAfter: FAR_FUTURE, key: keyA })
	assert.equal(decodeCertificateDetails(details).key.length, keyA.length, 'the honest details decode (control)')

	const dupKey = concat(details, bytesField(3, keyB))
	assert.throws(() => decodeCertificateDetails(dupKey), (e) => codeOf(e) === 'session/bad-certificate')

	const dupExpiryValidFirst = concat(details, varintField(5, EXPIRED))
	assert.throws(() => decodeCertificateDetails(dupExpiryValidFirst), (e) => codeOf(e) === 'session/bad-certificate')

	const expiredDetails = encodeCertificateDetails({ serial: 2, notAfter: EXPIRED, key: keyA })
	const dupExpiryExpiredFirst = concat(expiredDetails, varintField(5, FAR_FUTURE))
	assert.throws(() => decodeCertificateDetails(dupExpiryExpiredFirst), (e) => codeOf(e) === 'session/bad-certificate')

	const dupSerial = concat(details, varintField(1, 9))
	assert.throws(() => decodeCertificateDetails(dupSerial), (e) => codeOf(e) === 'session/bad-certificate')

	const wrongWireSecond = concat(details, varintField(3, 7))
	assert.throws(() => decodeCertificateDetails(wrongWireSecond), (e) => codeOf(e) === 'session/bad-certificate')
})

test('fix1299: duplicate chain and certificate fields are refused', () => {
	const { leaf, intermediate } = buildChain()
	const chain = encodeCertChain({ leaf, intermediate })
	assert.equal(decodeCertChain(chain).leaf.signature.length, leaf.signature.length, 'the honest chain decodes (control)')

	const dupLeaf = concat(chain, bytesField(1, bytesField(1, leaf.details)))
	assert.throws(() => decodeCertChain(dupLeaf), (e) => codeOf(e) === 'session/bad-certificate')

	// a certificate whose details field arrives twice
	const certBytes = concat(bytesField(1, leaf.details), bytesField(2, leaf.signature), bytesField(1, intermediate.details))
	const intermediateBytes = concat(bytesField(1, intermediate.details), bytesField(2, intermediate.signature))
	const chainDupCertField = concat(bytesField(1, certBytes), bytesField(2, intermediateBytes))
	assert.throws(() => decodeCertChain(chainDupCertField), (e) => codeOf(e) === 'session/bad-certificate')
})
