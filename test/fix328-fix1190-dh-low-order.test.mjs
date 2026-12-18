// fix328-fix1190-dh-low-order.test.mjs — batch 3.0.28 G1
// item 24 (HB-974 addendum 73): the handshake DH accepted
// the twist points u=5/325/394 with a non-zero shared
// secret — Node's all-zero rejection does not cover them,
// so a peer naming one of these points as its ephemeral
// key got a completed handshake over a publicly known
// curve point. x25519SharedSecret must refuse the
// canonical blacklist (including its non-canonical
// spellings) before any DH runs.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair, x25519SharedSecret } from '../dist/esm/kernel/session/crypto.js'

const uBytes = (u) => {
	const bytes = Buffer.alloc(32)
	bytes[0] = u & 0xff
	bytes[1] = (u >> 8) & 0xff
	return bytes
}

// u + p spelling (p = 2^255 - 19): little-endian p is
// 0xed, 0xff.., 0x7f; adding u (< 19 here for u=5) carries
// into byte 0 only.
const uPlusP = (u) => {
	const bytes = Buffer.alloc(32, 0xff)
	bytes[0] = 0xed + u
	bytes[31] = 0x7f
	return bytes
}

const verdict = (fn) => {
	try {
		const secret = fn()
		return secret.every((b) => b === 0) ? 'ALL-ZERO' : 'ACCEPTED'
	} catch (err) {
		return err && typeof err === 'object' && 'code' in err ? String(err.code) : `RAW:${String(err)}`
	}
}

test('fix1190: DH refuses the twist points u=5/325/394', () => {
	const own = generateX25519KeyPair()
	for (const u of [5, 325, 394]) {
		assert.equal(verdict(() => x25519SharedSecret(own, uBytes(u))), 'session/dh-failed', `u=${u}`)
	}
})

test('fix1190: DH refuses non-canonical spellings of the blacklisted points', () => {
	const own = generateX25519KeyPair()
	assert.equal(verdict(() => x25519SharedSecret(own, uPlusP(5))), 'session/dh-failed', 'u=5+p')
	const bit255 = uBytes(394)
	bit255[31] |= 0x80
	assert.equal(verdict(() => x25519SharedSecret(own, bit255)), 'session/dh-failed', 'u=394 with bit 255 set')
})

test('fix1190: controls — genuine peer keys still agree, true small-order still refused', () => {
	const own = generateX25519KeyPair()
	const peer = generateX25519KeyPair()
	assert.equal(verdict(() => x25519SharedSecret(own, peer.publicKey)), 'ACCEPTED')
	assert.equal(verdict(() => x25519SharedSecret(own, Buffer.alloc(32))), 'session/dh-failed')
})
