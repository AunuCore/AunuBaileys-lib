// fix324-client-noise.test.mjs — batch 3.0.24 item 51
// (HB-975 addendum 68).
//
// TransportCipher.decrypt post-incremented the receive counter,
// so a failed decrypt burned a counter value: one garbage frame
// desynchronized the session past recovery and repeated
// failures walked the counter unbounded. The counter now
// advances only after a successful decrypt, mirroring the
// encrypt leg; a fresh cipher per session resets both counters.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TransportCipher } from '../dist/esm/kernel/session/index.js'

test('HB-975 add. 68: a failed decrypt does not burn the receive counter', () => {
	const sendKey = Buffer.alloc(32, 1)
	const recvKey = Buffer.alloc(32, 2)
	const sender = new TransportCipher(sendKey, recvKey)
	const receiver = new TransportCipher(recvKey, sendKey)
	const frame = sender.encrypt(Buffer.from('hello session'))
	// Garbage first: authentication fails.
	assert.throws(() => receiver.decrypt(Buffer.alloc(40, 9)))
	assert.throws(() => receiver.decrypt(Buffer.alloc(40, 9)))
	// The genuine frame still decrypts at counter 0.
	assert.equal(receiver.decrypt(frame).toString('utf8'), 'hello session')
	// And the stream continues in order afterwards.
	const next = sender.encrypt(Buffer.from('second frame'))
	assert.equal(receiver.decrypt(next).toString('utf8'), 'second frame')
})
