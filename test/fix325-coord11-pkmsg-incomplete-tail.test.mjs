// fix325-coord11-pkmsg-incomplete-tail.test.mjs — batch
// 3.0.25 COORD11 item 362 (HB-609 addendum 97): the addendum
// 84 trim fallback accepted a pkmsg tail that was merely a
// syntactically valid PREFIX of a field sequence — a bare
// field-6 tag with no value byte (0x30), or a
// length-delimited field whose declared length overruns the
// body (0x3a 0x05 0x01). The engine cannot decode an
// incomplete field at all, so the trim forwarded the body
// and the engine's decode failure landed as a
// decrypt-failed strike against a healthy session. The trim
// now accepts only complete tail fields, plus the retained
// HB-660 shape (a scalar value varint dangling on its
// continuation bit with at least one value byte).
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
const enc = new TextEncoder()
const dec = new TextDecoder()

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

const bundleOf = async (provider) => {
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		registrationId: await provider.registrationId(),
		identityKey: (await provider.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	}
}

const firstContact = async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const first = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(first.kind, 'pkmsg')
	return { a, b, first }
}

test('HB-609 add. 97: incomplete pkmsg tails are invalid-ciphertext, never a strike', async () => {
	const variants = [
		['bare field-6 tag, no value byte', [0x30]],
		['length-delimited field overrunning the body', [0x3a, 0x05, 0x01]],
		['length-delimited field with no payload bytes', [0x3a, 0x02]],
		['unterminated tag varint', [0x80]],
		['complete field then a bare tag', [0x38, 0x01, 0x30]]
	]
	for (const [name, tail] of variants) {
		const { b, first } = await firstContact()
		const body = Uint8Array.from([...first.body, ...tail])
		// Pre-fix: signal/decrypt-failed (the trim accepted
		// the prefix and the engine failed to decode it).
		assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', body)), 'signal/invalid-ciphertext', name)
		// The session was never touched: the genuine envelope
		// still decrypts.
		assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', first.body)), 'first', name)
	}
})

test('HB-609 add. 97 controls: complete tails and the HB-660 dangling-value shape keep their verdicts', async () => {
	{
		// A complete unknown field is tolerated by the
		// engine and decrypts (strict walk, addendum 84
		// control).
		const { b, first } = await firstContact()
		const body = Uint8Array.from([...first.body, 0x38, 0x01])
		assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', body)), 'first')
	}
	{
		// An invalid wire type stays the mirror's refusal.
		const { b, first } = await firstContact()
		const body = Uint8Array.from([...first.body, 0xff])
		assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', body)), 'signal/invalid-ciphertext')
		assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', first.body)), 'first')
	}
	{
		// The HB-660 corrupt trailing id byte shape: a
		// scalar value varint carrying a byte and dangling
		// on its continuation bit. Batch 3.0.27 (HB-609
		// add.112) supersedes the addendum 84 control: a
		// dangling wire-0 varint at the tail refuses the
		// trim, because the trim requires fields 5+6
		// complete, so this shape is never a genuine
		// HB-660 byte-id tail.
		const { b, first } = await firstContact()
		const body = Uint8Array.from([...first.body, 0x30, 0x80])
		assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', body)), 'signal/invalid-ciphertext')
	}
})
