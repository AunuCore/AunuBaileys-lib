// fix328-fix1212-twist-blacklist.test.mjs — batch 3.0.28 G1
// item 46 (HB-974 addendum 74): the store boundary's
// low-order predicate probed only for an all-zero DH
// result, so the twist points u=5/325/394 — whose DH
// output is non-zero but which no genuine key pair can
// own — were accepted as public keys. The predicate now
// carries the canonical blacklist {5, 325, 394} under
// field normalisation (bit 255 masked, u >= p reduced).

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { isLowOrderCurvePoint } from '../dist/esm/signal/signal-store.js'

const uBytes = (u) => {
	const bytes = Buffer.alloc(32)
	bytes[0] = u & 0xff
	bytes[1] = (u >> 8) & 0xff
	return bytes
}

const uPlusP = (u) => {
	const bytes = Buffer.alloc(32, 0xff)
	bytes[0] = 0xed + u
	bytes[31] = 0x7f
	return bytes
}

test('fix1212: isLowOrderCurvePoint refuses u=5/325/394', () => {
	for (const u of [5, 325, 394]) {
		assert.equal(isLowOrderCurvePoint(uBytes(u)), true, `u=${u}`)
	}
})

test('fix1212: non-canonical spellings of the blacklisted points are refused too', () => {
	assert.equal(isLowOrderCurvePoint(uPlusP(5)), true, 'u=5+p')
	const bit255 = uBytes(325)
	bit255[31] |= 0x80
	assert.equal(isLowOrderCurvePoint(bit255), true, 'u=325 with bit 255 set')
})

test('fix1212: controls — genuine public keys pass, true small-order still refused', () => {
	const healthy = generateX25519KeyPair()
	assert.equal(isLowOrderCurvePoint(healthy.publicKey), false)
	assert.equal(isLowOrderCurvePoint(Buffer.alloc(32)), true)
	assert.equal(isLowOrderCurvePoint(uBytes(1)), true)
})
