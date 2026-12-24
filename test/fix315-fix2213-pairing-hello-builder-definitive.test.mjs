// fix2213 (HB-945 addendum 5): a lawful companion-hello
// input, ephemeral bytes, or ref bytes carrying a
// definitive refusal record (acknowledged:false or a
// non-empty error) still built the stanza and validated
// as a ref. They now refuse with the builder/ref verdicts
// of their shapeless counterparts. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import {
	buildPairingCompanionHelloNode,
	isValidPairingRef,
	pairingRefsEqual
} from '../dist/esm/kernel/session/pairing-code.js'

const ephemeral = generateX25519KeyPair().publicKey
const lawfulInput = () => ({ phone: '6281234567890', code: 'ABCD2345', ephemeralPublicKey: ephemeral })

test('fix2213 control: a lawful input builds the companion-hello stanza', () => {
	const node = buildPairingCompanionHelloNode({ ...lawfulInput(), acknowledged: true, error: '' })
	assert.equal(node.tag, 'iq')
	assert.equal(node.content[0].content.length, 4)
})

for (const [label, extra] of [
	['input+error', { error: 'input refused' }],
	['input+acknowledged-false', { acknowledged: false }]
]) {
	test(`fix2213: ${label} refuses bad-pairing-phone`, () => {
		assert.throws(
			() => buildPairingCompanionHelloNode({ ...lawfulInput(), ...extra }),
			(err) => err.code === 'session/bad-pairing-phone'
		)
	})
}

for (const [label, extra] of [
	['ephemeral+error', { error: 'ephemeral refused' }],
	['ephemeral+acknowledged-false', { acknowledged: false }]
]) {
	test(`fix2213: ${label} refuses bad-pairing-ephemeral`, () => {
		const bytes = Object.assign(Uint8Array.from(ephemeral), extra)
		assert.throws(
			() => buildPairingCompanionHelloNode({ ...lawfulInput(), ephemeralPublicKey: bytes }),
			(err) => err.code === 'session/bad-pairing-ephemeral'
		)
	})
}

test('fix2213 contrast: an error-only input refuses bad-pairing-phone', () => {
	assert.throws(
		() => buildPairingCompanionHelloNode({ error: 'input refused' }),
		(err) => err.code === 'session/bad-pairing-phone'
	)
})

const REF = Buffer.from('ref-test-01', 'utf8')
const NOW = 1_000_000

test('fix2213 control: lawful ref bytes validate and compare equal', () => {
	assert.equal(isValidPairingRef(REF, REF, NOW, NOW), true)
	assert.equal(pairingRefsEqual(REF, Buffer.from(REF)), true)
})

for (const [label, extra] of [
	['ref+error', { error: 'ref refused' }],
	['ref+acknowledged-false', { acknowledged: false }]
]) {
	test(`fix2213: ${label} bytes neither validate nor compare equal`, () => {
		const bytes = Object.assign(Uint8Array.from(REF), extra)
		assert.equal(isValidPairingRef(bytes, REF, NOW, NOW), false)
		assert.equal(isValidPairingRef(REF, bytes, NOW, NOW), false)
		assert.equal(pairingRefsEqual(bytes, REF), false)
	})
}
