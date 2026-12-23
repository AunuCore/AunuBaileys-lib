// fix1782 (HB-975 addendum 94): TransportCipher accepted
// sendKey byte-equal to recvKey — both directions then share one
// GCM keystream at counter 0, leaking plaintext XOR and the auth
// key. The constructor refuses equal direction keys.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TransportCipher } from '../dist/esm/kernel/session/noise.js'

test('fix1782: equal send/recv keys refuse structured, distinct keys round-trip', () => {
	const key = Buffer.alloc(32, 0x11)
	assert.throws(
		() => new TransportCipher(key, Buffer.from(key)),
		(err) => err && typeof err.code === 'string' && err.code.startsWith('session/'),
		'equal direction keys are refused with a structured error'
	)
	const sendKey = Buffer.alloc(32, 0x22)
	const recvKey = Buffer.alloc(32, 0x33)
	const a = new TransportCipher(sendKey, recvKey)
	const b = new TransportCipher(recvKey, sendKey)
	const frame = a.encrypt(Buffer.from('hello', 'utf8'))
	assert.equal(b.decrypt(frame).toString('utf8'), 'hello')
})
