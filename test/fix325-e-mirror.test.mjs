// fix325-e-mirror.test.mjs — Batch 3.0.25 regression tests
// (group E, signal):
// - HB-609 add. 84 (item 31): a pkmsg with an undecodable
//   tail rode the trim fallback into the engine and landed
//   as a decrypt-failed strike against a healthy session.
// - HB-609 add. 90 (item 197): counter/previousCounter
//   mirror fields had no uint32 domain, so a re-encoded
//   varint diverged from the engine's truncated reading.
// - HB-627 add. 16 (item 160): a pkmsg inner counter field
//   absent (the protobuf default 0) skipped the slot arm.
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

// Minimal protobuf field walker/encoder for envelope surgery.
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

// A first-contact pkmsg from A, with B fresh to receive it.
const firstContact = async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const first = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(first.kind, 'pkmsg')
	return { a, b, first }
}

test('HB-609 add. 84: undecodable pkmsg tails are invalid-ciphertext, never a strike', async () => {
	const variants = [
		['unterminated field-6 varint', (body) => Uint8Array.from([...body.subarray(0, body.length - 1), 0xfe])],
		['body truncated by one byte', (body) => body.subarray(0, body.length - 1)],
		['stray 0xff tail byte', (body) => Uint8Array.from([...body, 0xff])]
	]
	for (const [name, mutate] of variants) {
		const { b, first } = await firstContact()
		// Pre-fix: signal/decrypt-failed for all three.
		assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', mutate(first.body))), 'signal/invalid-ciphertext', name)
		// The session was never touched: the genuine envelope
		// still decrypts.
		assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', first.body)), 'first', name)
	}
})

test('HB-609 add. 84 controls: a decodable unknown signed pre-key and a corrupt duplicate tail keep engine classification', async () => {
	{
		const { b, first } = await firstContact()
		const fields = readFields(first.body.subarray(1))
		const renamed = fields.map((field) => (field.field === 6 ? { ...field, varint: 999n } : field))
		assert.equal(
			await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', rebuild(first.body[0], renamed))),
			'signal/missing-signed-pre-key'
		)
	}
	{
		// The HB-660 addenda 2/3 shape: a genuine envelope
		// with a corrupt duplicate trailing field. Batch
		// 3.0.27 (HB-609 add.112): a dangling wire-0 varint
		// at the tail refuses the trim (fields 5+6 must be
		// complete), so the mirror verdict stands.
		const { b, first } = await firstContact()
		const body = Uint8Array.from([...first.body, 0x30, 0x80])
		assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', body)), 'signal/invalid-ciphertext')
	}
})

// A receiver counting its session-store reads: a mirror
// rejection happens before any snapshot or engine load.
const countingReceiver = () => {
	const inner = new InMemorySignalStore()
	const counter = { loads: 0 }
	const store = new Proxy(inner, {
		get: (target, key) => {
			const value = target[key]
			if (typeof value === 'function') {
				return (...args) => {
					if (key === 'loadSession') counter.loads += 1
					return value.apply(target, args)
				}
			}
			return value
		}
	})
	return { counter, provider: new EngineSignalProvider(store) }
}

test('HB-609 add. 90: a previousCounter re-encoded past the uint32 domain is refused by the mirror before any store read', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const { counter, provider: b } = countingReceiver()
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const first = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, first.kind, first.body)), 'first')
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, reply.kind, reply.body)), 'reply')
	// A's next message opens a fresh receiving chain at B:
	// counter 0, previousCounter naming B's stored chain.
	const fresh = await a.encryptForPeer(B_PEER, enc.encode('fresh'))
	assert.equal(fresh.kind, 'msg')
	const span = fresh.body.subarray(1, fresh.body.length - 8)
	const mac = fresh.body.subarray(fresh.body.length - 8)
	const fields = readFields(span)
	const previous = fields.find((field) => field.field === 3)
	assert.ok(previous !== undefined, 'the fresh-chain message carries previousCounter')

	const reencoded = fields.map((field) =>
		field.field === 3 ? { ...field, varint: field.varint + 4294967296n } : field
	)
	const body = Uint8Array.from([...rebuild(fresh.body[0], reencoded), ...mac])
	counter.loads = 0
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', body)), 'signal/invalid-ciphertext')
	// The mirror's uint32 domain refuses the field before
	// the snapshot, the pre-check, or the engine read the
	// session store — the mirror and the engine can no
	// longer read different counters from the same bytes.
	// Pre-fix: the unbounded bigint reached the pre-check
	// (session-store reads happened) and diverged from the
	// engine's truncated reading.
	assert.equal(counter.loads, 0)
	// Control: the genuine message still decrypts.
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', fresh.body)), 'fresh')
})

test('HB-609 add. 90: a counter re-encoded at 2^32 is refused by the mirror and the session survives', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const { counter, provider: b } = countingReceiver()
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const first = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, first.kind, first.body)), 'first')
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, reply.kind, reply.body)), 'reply')
	const second = await a.encryptForPeer(B_PEER, enc.encode('second'))
	assert.equal(second.kind, 'msg')
	const span = second.body.subarray(1, second.body.length - 8)
	const mac = second.body.subarray(second.body.length - 8)
	const fields = readFields(span)
	const reencoded = fields.map((field) =>
		field.field === 2 ? { ...field, varint: field.varint + 4294967296n } : field
	)
	const body = Uint8Array.from([...rebuild(second.body[0], reencoded), ...mac])
	counter.loads = 0
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', body)), 'signal/invalid-ciphertext')
	assert.equal(counter.loads, 0)
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', second.body)), 'second')
})

// Both sides initiate; A decrypts B's m2 first, buffering
// skipped slots 0 and 1 for B's pkmsg chain.
const bufferedSlots = async () => {
	const storeA = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	await b.processPeerBundle(A_PEER, await bundleOf(a))
	const m0 = await b.encryptForPeer(A_PEER, enc.encode('m0'))
	const m1 = await b.encryptForPeer(A_PEER, enc.encode('m1'))
	const m2 = await b.encryptForPeer(A_PEER, enc.encode('m2'))
	assert.equal(m0.kind, 'pkmsg')
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, m2.kind, m2.body)), 'm2')
	return { a, storeA, m0, m1 }
}

test('HB-627 add. 16: a pkmsg whose inner counter field is absent still takes the slot arm', async () => {
	const { a, m0 } = await bufferedSlots()
	// Rebuild m0's inner ratchet message without field 2 (the
	// protobuf default 0) and damage its MAC: slot 0 is
	// present, so the MAC failure is the receipt-drawing
	// corrupt-slot class — but only if the arm runs.
	const envelopeFields = readFields(m0.body.subarray(1))
	const inner = envelopeFields.find((field) => field.field === 4).bytes
	const innerFields = readFields(inner.subarray(1, inner.length - 8))
	assert.equal(innerFields.find((field) => field.field === 2)?.varint, 0n)
	const rebuiltInner = rebuild(
		inner[0],
		innerFields.filter((field) => field.field !== 2)
	)
	const damagedInner = Uint8Array.from([...rebuiltInner, ...inner.subarray(inner.length - 8)])
	damagedInner[damagedInner.length - 1] ^= 0xff
	const body = rebuild(
		m0.body[0],
		envelopeFields.map((field) => (field.field === 4 ? { ...field, bytes: damagedInner } : field))
	)
	// Pre-fix: signal/invalid-ciphertext (the pre-key Bad MAC
	// arm) — pkInnerCounter stayed undefined and the slot
	// arm never ran.
	assert.equal(await codeOf(() => a.decryptFromPeer(B_PEER, 'pkmsg', body)), 'signal/corrupt-skipped-key')
	// Control: the genuine m0 still decrypts through its slot.
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, 'pkmsg', m0.body)), 'm0')
})
