// fix325-coord11-pkmsg-field1-zero-sentinel.test.mjs —
// batch 3.0.25 COORD11 item 363 (HB-609 addendum 98): the
// engine reads an explicit pre-key field 1 = 0 exactly like
// an absent field (its SPK-only sentinel: preKeyId 0 is
// falsy, so the session builds without a one-time pre-key),
// but the mirror's key-id domain [1, MAX_KEY_ID] refused the
// explicit 0 as invalid-ciphertext — an ack-drop of a
// message the engine decrypts. Field 1 now takes 0 as
// absent; field 6 = 0 stays refused (no sentinel there).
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

// An SPK-only bundle: no one-time pre-key, so the sender's
// pkmsg carries no field 1.
const spkOnlyBundleOf = async (provider) => {
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		registrationId: await provider.registrationId(),
		identityKey: (await provider.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		}
	}
}

const spkOnlyContact = async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await spkOnlyBundleOf(b))
	const first = await a.encryptForPeer(B_PEER, enc.encode('spk-only'))
	assert.equal(first.kind, 'pkmsg')
	return { a, b, first }
}

// Minimal protobuf field walker/encoder for envelope surgery
// (the fix325-e-mirror pattern).
const readFields = (bytes) => {
	const fields = []
	let offset = 0
	const readVarint = () => {
		let value = 0n
		let shift = 0n
		for (;;) {
			const byte = bytes[offset]
			offset += 1
			value |= BigInt(byte & 0x7f) << shift
			shift += 7n
			if ((byte & 0x80) === 0) return value
		}
	}
	while (offset < bytes.length) {
		const tag = readVarint()
		const field = Number(tag >> 3n)
		const wire = Number(tag & 7n)
		if (wire === 0) {
			fields.push({ field, wire, varint: readVarint() })
		} else if (wire === 2) {
			const length = Number(readVarint())
			fields.push({ field, wire, bytes: bytes.subarray(offset, offset + length) })
			offset += length
		} else {
			throw new Error(`unexpected wire type ${wire}`)
		}
	}
	return fields
}

const encodeVarint = (value) => {
	const out = []
	let rest = BigInt(value)
	for (;;) {
		const byte = Number(rest & 0x7fn)
		rest >>= 7n
		if (rest === 0n) {
			out.push(byte)
			return out
		}
		out.push(byte | 0x80)
	}
}

const encodeField = (field) => {
	const tag = encodeVarint(BigInt(field.field) * 8n + BigInt(field.wire))
	if (field.wire === 0) return [...tag, ...encodeVarint(field.varint)]
	return [...tag, ...encodeVarint(BigInt(field.bytes.length)), ...field.bytes]
}

const rebuild = (versionByte, fields) => Uint8Array.from([versionByte, ...fields.flatMap(encodeField)])

test('HB-609 add. 98: an explicit field 1 = 0 decrypts as the SPK-only sentinel', async () => {
	const { b, first } = await spkOnlyContact()
	const fields = readFields(first.body.subarray(1))
	assert.equal(fields.find((field) => field.field === 1), undefined, 'the SPK-only envelope carries no field 1')
	// Append an explicit field 1 = 0 (an encoder writing the
	// optional field's default, or a relay appending it —
	// field 1 sits outside the inner MAC).
	const body = Uint8Array.from([...first.body, 0x08, 0x00])
	// Pre-fix: signal/invalid-ciphertext ('field 1 is not a
	// key id in [1, 2147483647]').
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', body)), 'spk-only')
})

test('HB-609 add. 98 controls: field 6 = 0 and field 1 past MAX_KEY_ID stay refused', async () => {
	{
		const { b, first } = await spkOnlyContact()
		const fields = readFields(first.body.subarray(1))
		const zeroed = fields.map((field) => (field.field === 6 ? { ...field, varint: 0n } : field))
		assert.equal(
			await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', rebuild(first.body[0], zeroed))),
			'signal/invalid-ciphertext'
		)
		assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', first.body)), 'spk-only')
	}
	{
		const { b, first } = await spkOnlyContact()
		const body = Uint8Array.from([...first.body, 0x08, ...encodeVarint(2147483648n)])
		assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', body)), 'signal/invalid-ciphertext')
		assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', first.body)), 'spk-only')
	}
	{
		// The absent-field-1 control itself decrypts.
		const { b, first } = await spkOnlyContact()
		assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', first.body)), 'spk-only')
	}
})
