// fix2266 (HB-1004 addendum 397): lawful sendKey/recvKey/
// plaintext bytes beside a definitive refusal field still
// encrypted. They now take the same session/bad-counter /
// bad-frame verdicts as the error-only shapes; ciphertext
// takes the same judgement on the decrypt leg.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { TransportCipher } from '../dist/esm/kernel/session/noise.js'

const isCode = (code) => (err) => err instanceof KernelError && err.code === code
const withFields = (bytes, fields) => Object.assign(Buffer.from(bytes), fields)
const sendKey = () => Buffer.alloc(32, 1)
const recvKey = () => Buffer.alloc(32, 2)

test('fix2266 control: lawful keys and plaintext encrypt', () => {
	const cipher = new TransportCipher(sendKey(), recvKey())
	assert.equal(cipher.encrypt(Buffer.from('hello')).length, 21)
	// Legacy no-data fields stay lawful in this domain.
	const legacy = new TransportCipher(withFields(sendKey(), { error: 0 }), withFields(recvKey(), { error: [] }))
	assert.equal(legacy.encrypt(withFields(Buffer.from('hello'), { error: '' })).length, 21)
})

for (const [label, build] of [
	['sendKey error', () => new TransportCipher(withFields(sendKey(), { error: 'refused' }), recvKey())],
	['recvKey acknowledged-false', () => new TransportCipher(sendKey(), withFields(recvKey(), { acknowledged: false }))],
	['error-only sendKey contrast', () => new TransportCipher({ error: 'refused' }, recvKey())]
]) {
	test(`fix2266: ${label} refuses construction`, () => {
		assert.throws(build, isCode('session/bad-counter'))
	})
}

test('fix2266: definitive plaintext refuses encryption without consuming the counter', () => {
	const cipher = new TransportCipher(sendKey(), recvKey())
	assert.throws(() => cipher.encrypt(withFields(Buffer.from('hello'), { error: 'refused' })), isCode('session/bad-frame'))
	assert.equal(cipher.encrypt(Buffer.from('hello')).length, 21)
})

test('fix2266: definitive ciphertext refuses decryption and the ahead probe', () => {
	const sender = new TransportCipher(sendKey(), recvKey())
	const receiver = new TransportCipher(recvKey(), sendKey())
	const ciphertext = sender.encrypt(Buffer.from('hello'))
	assert.throws(() => receiver.decrypt(withFields(ciphertext, { acknowledged: false })), isCode('session/bad-frame'))
	assert.equal(receiver.decryptAhead(withFields(ciphertext, { error: 'refused' }), 4), undefined)
	assert.equal(receiver.decrypt(ciphertext).toString(), 'hello')
})
