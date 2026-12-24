// fix2209 (HB-1004 addendum 394): initiator material
// carrying a definitive refusal field — identity/ephemeral
// key pair, client payload record, prologue bytes — was
// accepted at construction and the handshake ran over
// material declared failed. It now refuses with
// bad-noise-options, like the error-only identity already
// did. The responder shares the key-pair snapshot.

import assert from 'node:assert/strict'
import test from 'node:test'

import { composeClientPayload } from '../dist/esm/client/payload.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { NoiseInitiator, STREAM_HEADER, generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'

const isCode = (code) => (err) => err instanceof KernelError && err.code === code

const baseOptions = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identity,
		prologue: Uint8Array.from(STREAM_HEADER),
		clientPayload: composeClientPayload(
			{ identityKey: identity, noiseKey: noise, registrationId: 4242, me: { id: '628111@s.whatsapp.net' } },
			{}
		)
	}
}

const bytesWith = (bytes, fields) => Object.assign(Buffer.from(bytes), fields)

for (const [label, mutate] of [
	['identity error', (o) => { o.identity = { ...o.identity, error: 'refused' } }],
	['identity public bytes error', (o) => { o.identity = { ...o.identity, publicKey: bytesWith(o.identity.publicKey, { error: 'refused' }) } }],
	['ephemeral acknowledged-false', (o) => { o.ephemeral = { ...generateX25519KeyPair(), acknowledged: false } }],
	['clientPayload error', (o) => { o.clientPayload = { ...o.clientPayload, error: 'refused' } }],
	['prologue bytes error', (o) => { o.prologue = bytesWith(o.prologue, { error: 'refused' }) }],
	['certRoot bytes acknowledged-false', (o) => { o.certRootPublicKey = bytesWith(generateX25519KeyPair().publicKey, { acknowledged: false }) }],
	['error-only identity contrast', (o) => { o.identity = { error: 'refused' } }]
]) {
	test(`fix2209: ${label} refuses construction`, () => {
		const options = baseOptions()
		mutate(options)
		assert.throws(() => new NoiseInitiator(options), isCode('session/bad-noise-options'))
	})
}

test('fix2209 control: lawful material constructs and hellos', () => {
	for (const mutate of [
		() => {},
		(o) => { o.identity = { ...o.identity, acknowledged: true, error: null } },
		(o) => { o.clientPayload = { ...o.clientPayload, error: '' }; o.prologue = bytesWith(o.prologue, { error: '' }) }
	]) {
		const options = baseOptions()
		mutate(options)
		const initiator = new NoiseInitiator(options)
		assert.equal(initiator.clientHello().length, 36)
	}
})
