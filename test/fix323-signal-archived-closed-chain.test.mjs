// fix323-signal-archived-closed-chain.test.mjs — Batch
// 3.0.23 regression tests (group E, signal):
// - HB-609 add. 80: after a re-key archived the old session,
//   a msg naming the archived entry's closed receiving chain
//   lost its non-strike classification — the pre-check
//   skipped archived entries entirely and the engine's
//   'Chain closed' / 'Key used already' refusals were buried
//   in its aggregate no-match, surfacing as the strike-class
//   signal/decrypt-failed. The pre-check now keeps archived
//   bookkeeping that speaks only when no open entry matches:
//   past-the-closed-counter is invalid-ciphertext and a
//   consumed-counter redelivery is replayed-message, while
//   the add. 39/52 no-veto rule for open-session traffic is
//   untouched.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { readProtoFields } from '../dist/esm/kernel/session/proto.js'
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

const signedIdByProvider = new WeakMap()
const bundleFor = async (provider, preKeyStart = 500) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signedId = (signedIdByProvider.get(provider) ?? 0) + 1
	signedIdByProvider.set(provider, signedId)
	const signed = await provider.generateSignedPreKey(signedId)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

// Proto-field surgery on a msg body (the fix310-a1 pattern):
// field 2 is the counter; the last 8 bytes are the MAC.
const varintBytes = (value) => {
	const out = []
	let rest = BigInt(value)
	do {
		let byte = Number(rest & 0x7fn)
		rest >>= 7n
		if (rest > 0n) byte |= 0x80
		out.push(byte)
	} while (rest > 0n)
	return out
}
const fieldVarint = (field, value) => [...varintBytes(field * 8), ...varintBytes(value)]
const fieldBytes = (field, bytes) => [...varintBytes(field * 8 + 2), ...varintBytes(bytes.length), ...bytes]
const encodeField = (f) => {
	if (f.wire === 0) return fieldVarint(f.field, f.varint)
	if (f.wire === 2) return fieldBytes(f.field, f.bytes)
	throw new Error(`unsupported wire ${f.wire}`)
}
const rebuild = (versionByte, fields, mac) =>
	Uint8Array.from([versionByte, ...fields.flatMap(encodeField), ...(mac ?? [])])
const msgFields = (body) => readProtoFields(body.subarray(1, body.length - 8))
const msgMac = (body) => body.subarray(body.length - 8)
const replaced = (fields, n, encoded) => {
	const out = []
	for (const f of fields) {
		if (f.field === n) out.push(...encoded)
		else out.push(f)
	}
	return out
}

test('HB-609 add. 80: archived closed-chain verdicts survive the re-key that archives the session', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const bStore = new InMemorySignalStore()
	const b = new EngineSignalProvider(bStore)
	await a.processPeerBundle(B_PEER, await bundleFor(b))
	await b.processPeerBundle(A_PEER, await bundleFor(a, 600))

	const pk = await a.encryptForPeer(B_PEER, enc.encode('first'))
	await b.decryptFromPeer(A_PEER, pk.kind, pk.body)
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	await a.decryptFromPeer(B_PEER, reply.kind, reply.body)
	const m2 = await a.encryptForPeer(B_PEER, enc.encode('second'))
	assert.equal(m2.kind, 'msg')
	await b.decryptFromPeer(A_PEER, 'msg', m2.body)
	// One more ratchet turn closes the chain m2 arrived on
	// (its key material is deleted, counter frozen).
	const reply2 = await b.encryptForPeer(A_PEER, enc.encode('reply2'))
	await a.decryptFromPeer(B_PEER, reply2.kind, reply2.body)
	const m3 = await a.encryptForPeer(B_PEER, enc.encode('third'))
	await b.decryptFromPeer(A_PEER, m3.kind, m3.body)

	// T1 control (HB-609 add. 30): the same craft against the
	// still-open session is invalid-ciphertext.
	const oldFields = msgFields(m2.body)
	const oldCounter = oldFields.find((f) => f.field === 2)
	assert.ok(oldCounter?.varint !== undefined)
	const crafted = rebuild(
		m2.body[0],
		replaced(oldFields, 2, [{ field: 2, wire: 0, varint: oldCounter.varint + 1n }]),
		msgMac(m2.body)
	)
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', crafted)), 'signal/invalid-ciphertext')

	// The peer reinstalls: a new identity under the same id
	// re-keys the session and archives the old entry.
	const aNew = new EngineSignalProvider(new InMemorySignalStore())
	const newIdentity = await aNew.identityKeyPair()
	await bStore.savePeerIdentity(`${A_PEER}.1`, newIdentity.publicKey)
	await aNew.processPeerBundle(B_PEER, await bundleFor(b))
	const pkNew = await aNew.encryptForPeer(B_PEER, enc.encode('fresh start'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', pkNew.body)), 'fresh start')

	// T2: the craft now names only the archived entry's
	// closed chain — still invalid-ciphertext, never the
	// strike-class decrypt-failed the aggregate produced.
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', crafted)),
		'signal/invalid-ciphertext',
		'a counter past the archived closed chain keeps its validation verdict'
	)
	// T2b: a redelivery of the pre-rekey message itself is a
	// replay, not a strike against the healthy new session.
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', m2.body)),
		'signal/replayed-message',
		'a consumed archived-chain redelivery is a replay outcome'
	)
	// C1: the new session decrypts genuine traffic.
	const mNew = await aNew.encryptForPeer(B_PEER, enc.encode('new chain'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, mNew.kind, mNew.body)), 'new chain')
})
