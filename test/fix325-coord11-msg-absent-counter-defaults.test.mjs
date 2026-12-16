// fix325-coord11-msg-absent-counter-defaults.test.mjs —
// batch 3.0.25 COORD11 item 364 (HB-609 addendum 99): the
// engine reads an absent ratchet counter field as 0 and an
// absent previousCounter field as 0 (the protobuf
// defaults), but the msg mirror required field 2 and left
// an absent field 3 undefined. Facet A: a genuine
// counter-0 fresh-chain message with field 2 absent and a
// valid MAC was refused 'field 2 is missing'. Facet B: a
// fresh-chain message with field 3 absent and a damaged
// MAC skipped the fresh-chain pre-check and landed as a
// decrypt-failed strike, where the field-3-present control
// takes the addendum 40 invalid-ciphertext verdict. The
// pre-key inner arm already mirrored both defaults
// (HB-627 addendum 16).
// Fully offline.

import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { engine } from '../dist/esm/signal/engine-api.js'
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

// Minimal protobuf field walker/encoder (the
// fix325-e-mirror pattern).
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

// A fresh-chain msg (counter 0) from A, plus A's sending
// chain key captured BEFORE the encrypt so the MAC can be
// re-derived for a re-encoded body (the run-2914 K7 craft).
const freshChainMsg = async () => {
	const storeA = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const m1 = await a.encryptForPeer(B_PEER, enc.encode('m1'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, m1.kind, m1.body)), 'm1')
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, reply.kind, reply.body)), 'reply')
	const raw = await storeA.loadSession(`${B_PEER}.1`)
	const record = JSON.parse(raw)
	const open = Object.values(record._sessions).find((session) => session.indexInfo.closed === -1)
	const sending = Object.values(open._chains).find((chain) => chain.chainType === 1)
	const msg = await a.encryptForPeer(B_PEER, enc.encode('fresh'))
	assert.equal(msg.kind, 'msg')
	const fields = readFields(msg.body.subarray(1, msg.body.length - 8))
	assert.equal(fields.find((field) => field.field === 2)?.varint, 0n, 'the fresh-chain message is counter 0')
	const messageKey = engine.crypto.calculateMAC(Buffer.from(sending.chainKey.key, 'base64'), Buffer.from([1]))
	const macKey = engine.crypto.deriveSecrets(messageKey, Buffer.alloc(32), Buffer.from('WhisperMessageKeys'))[1]
	const macFor = async (serialized) =>
		createHmac('sha256', macKey)
			.update(
				Buffer.concat([
					Buffer.from((await a.identityKeyPair()).publicKey),
					Buffer.from((await b.identityKeyPair()).publicKey),
					Buffer.from(serialized)
				])
			)
			.digest()
			.subarray(0, 8)
	// The craft's MAC formula is proven against the genuine
	// body before it is trusted for the re-encoded one.
	assert.ok(
		Buffer.from(await macFor(msg.body.subarray(0, msg.body.length - 8))).equals(
			Buffer.from(msg.body.subarray(msg.body.length - 8))
		),
		'the MAC formula reproduces the genuine trailing MAC'
	)
	return { a, b, msg, fields, macFor }
}

test('HB-609 add. 99 facet A: a counter-0 msg with field 2 absent and a valid MAC decrypts', async () => {
	const { b, msg, fields, macFor } = await freshChainMsg()
	const withoutCounter = fields.filter((field) => field.field !== 2)
	const serialized = rebuild(msg.body[0], withoutCounter)
	const crafted = Uint8Array.from([...serialized, ...(await macFor(serialized))])
	// Pre-fix: signal/invalid-ciphertext ('field 2 is
	// missing') despite the valid MAC.
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', crafted)), 'fresh')
})

test('HB-609 add. 99 facet B: a fresh-chain msg with field 3 absent and a damaged MAC is invalid-ciphertext, not a strike', async () => {
	{
		// Control: field 3 present, MAC damaged.
		const { b, msg } = await freshChainMsg()
		const corrupted = new Uint8Array(msg.body)
		corrupted[corrupted.length - 1] ^= 0xff
		assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', corrupted)), 'signal/invalid-ciphertext')
		assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', msg.body)), 'fresh')
	}
	{
		const { b, msg, fields } = await freshChainMsg()
		const previous = fields.find((field) => field.field === 3)
		assert.ok(previous !== undefined, 'the fresh-chain message carries previousCounter')
		const withoutPrevious = fields.filter((field) => field.field !== 3)
		const crafted = Uint8Array.from([
			...rebuild(msg.body[0], withoutPrevious),
			...msg.body.subarray(msg.body.length - 8)
		])
		crafted[crafted.length - 1] ^= 0xff
		// Pre-fix: signal/decrypt-failed (the fresh-chain
		// pre-check required a readable previousCounter).
		assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', crafted)), 'signal/invalid-ciphertext')
		// The session was never touched.
		assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', msg.body)), 'fresh')
	}
})
