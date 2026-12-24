// fix2069 (HB-945 addendum 4): the companion-hello builder
// judged only the ephemeral's shape, so all-zero, low-order
// and non-canonical points composed into a stanza the server
// cannot use. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { buildPairingCompanionHelloNode } from '../dist/esm/kernel/session/pairing-code.js'

const build = (ephemeralPublicKey) =>
	buildPairingCompanionHelloNode({ phone: '628123456789', code: 'ABCD1234', ephemeralPublicKey })

for (const [name, bytes] of [
	['all-zero', new Uint8Array(32)],
	['u=1', Uint8Array.from([1, ...new Array(31).fill(0)])],
	['twist u=5', Uint8Array.from([5, ...new Array(31).fill(0)])],
	['non-canonical 0xff', new Uint8Array(32).fill(0xff)]
]) {
	test(`fix2069: ${name} ephemeral refuses session/bad-pairing-ephemeral`, () => {
		assert.throws(() => build(bytes), (err) => err.code === 'session/bad-pairing-ephemeral')
	})
}

test('fix2069 control: a genuine ephemeral builds the hello node; 31 bytes keep the shape verdict', () => {
	const node = build(generateX25519KeyPair().publicKey)
	assert.equal(node.tag, 'iq')
	assert.throws(() => build(new Uint8Array(31)), (err) => err.code === 'session/bad-pairing-ephemeral')
})
