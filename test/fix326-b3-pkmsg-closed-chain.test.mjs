// fix326-b3-pkmsg-closed-chain.test.mjs — batch 3.0.26 B3
// item 152 (HB-609 addendum 109): a pkmsg whose inner
// counter runs past a closed receiving chain reached the
// engine and landed as a decrypt-failed strike — three
// fabricated envelopes reset a healthy session. The pkmsg
// arm now mirrors the ratchet arm's pre-engine veto.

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

const readVarint = (buf, offset) => {
	let value = 0n
	let shift = 0n
	let at = offset
	while (true) {
		const byte = buf[at]
		at += 1
		value |= BigInt(byte & 0x7f) << shift
		if ((byte & 0x80) === 0) break
		shift += 7n
	}
	return { value, next: at }
}

const writeVarint = (value) => {
	const bytes = []
	let remaining = BigInt(value)
	while (true) {
		const byte = Number(remaining & 0x7fn)
		remaining >>= 7n
		if (remaining === 0n) {
			bytes.push(byte)
			break
		}
		bytes.push(byte | 0x80)
	}
	return bytes
}

const readFields = (bytes) => {
	const fields = []
	let at = 0
	while (at < bytes.length) {
		const tag = readVarint(bytes, at)
		const field = Number(tag.value >> 3n)
		const wire = Number(tag.value & 7n)
		at = tag.next
		if (wire === 0) {
			const value = readVarint(bytes, at)
			fields.push({ field, wire, varint: value.value })
			at = value.next
		} else if (wire === 2) {
			const length = readVarint(bytes, at)
			const size = Number(length.value)
			fields.push({ field, wire, bytes: bytes.subarray(length.next, length.next + size) })
			at = length.next + size
		} else {
			throw new Error(`unexpected wire type ${wire}`)
		}
	}
	return fields
}

const writeField = (out, field) => {
	if (field.wire === 0) {
		out.push(...writeVarint(BigInt(field.field) << 3n), ...writeVarint(field.varint))
	} else {
		out.push(...writeVarint((BigInt(field.field) << 3n) | 2n), ...writeVarint(field.bytes.length), ...field.bytes)
	}
}

// Rebuild a pkmsg with a crafted inner counter: the inner
// message keeps its ephemeral key and ciphertext, field 2
// carries the crafted counter.
const craftPkmsgInnerCounter = (body, counter) => {
	const envelope = readFields(body.subarray(1))
	const message = envelope.find((field) => field.field === 4)
	assert.ok(message?.bytes)
	const innerBytes = message.bytes
	const inner = readFields(innerBytes.subarray(1, innerBytes.length - 8))
	const rebuiltInner = [innerBytes[0]]
	for (const field of inner) {
		if (field.field === 2) continue
		writeField(rebuiltInner, field)
		if (field.field === 1) {
			rebuiltInner.push(0x10, ...writeVarint(counter))
		}
	}
	rebuiltInner.push(...innerBytes.subarray(innerBytes.length - 8))
	const out = [body[0]]
	for (const field of envelope) {
		if (field.field === 4) {
			writeField(out, { field: 4, wire: 2, bytes: new Uint8Array(rebuiltInner) })
		} else {
			writeField(out, field)
		}
	}
	return new Uint8Array(out)
}

// A→B session where A's first chain (E1) is closed at
// counter 2 by a ratchet step to E2.
const rig = async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleFor(b))
	await b.processPeerBundle(A_PEER, await bundleFor(a, 600))
	const m0 = await a.encryptForPeer(B_PEER, enc.encode('m0'))
	assert.equal(m0.kind, 'pkmsg')
	await b.decryptFromPeer(A_PEER, m0.kind, m0.body)
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	await a.decryptFromPeer(B_PEER, reply.kind, reply.body)
	await a.encryptForPeer(B_PEER, enc.encode('m1'))
	await a.encryptForPeer(B_PEER, enc.encode('m2'))
	const m3 = await a.encryptForPeer(B_PEER, enc.encode('m3'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m3.body)), 'm3')
	const reply2 = await b.encryptForPeer(A_PEER, enc.encode('reply2'))
	await a.decryptFromPeer(B_PEER, reply2.kind, reply2.body)
	const m4 = await a.encryptForPeer(B_PEER, enc.encode('m4'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m4.body)), 'm4')
	return { a, b, m0 }
}

test('item 152: a pkmsg inner counter past the closed chain is invalid-ciphertext, not a strike', async () => {
	const { b, m0 } = await rig()
	const crafted = craftPkmsgInnerCounter(m0.body, 6)
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', crafted)), 'signal/invalid-ciphertext')
	// Three in a row still never escalate: each takes the
	// same validation verdict.
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', crafted)), 'signal/invalid-ciphertext')
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', crafted)), 'signal/invalid-ciphertext')
})

test('item 152 control: a genuine pkmsg redelivery keeps its replay verdict', async () => {
	const { b, m0 } = await rig()
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', m0.body)), 'signal/replayed-message')
})

test('item 152 control: the session stays healthy after the vetoed envelopes', async () => {
	const { a, b, m0 } = await rig()
	const crafted = craftPkmsgInnerCounter(m0.body, 6)
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', crafted)), 'signal/invalid-ciphertext')
	const m5 = await a.encryptForPeer(B_PEER, enc.encode('m5'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m5.body)), 'm5')
})
