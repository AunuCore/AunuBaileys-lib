// fix330-fix1412 — HB-1090 addendum 1: the fix1345 negative
// cache only memoised when an archived session had been spent.
// (a) The common open-only record: a forged msg at counter
// 1999 filled ~2000 message keys, the MAC failed, no memo was
// written — every identical repeat re-paid the fill. (b) A
// forged pkmsg inner counter 1999 rebuilt the incoming
// session (4x DH) plus the fill on every repeat; the cache
// key was never even computed for pkmsg. Both arms now
// memoise the exhaustive refusal (MACs counted through the
// engine's calculateMAC surface).
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const require = createRequire(new URL('../dist/esm/', import.meta.url))
const libsignal = require('libsignal')

let macs = 0
const originalMac = libsignal.crypto.calculateMAC
libsignal.crypto.calculateMAC = (...args) => {
	macs += 1
	return originalMac(...args)
}

const enc = new TextEncoder()
const dec = new TextDecoder()
const R_ID = '6284001'
const S_ID = '6284002'
const codeOf = (err) => (err && typeof err === 'object' && 'code' in err ? String(err.code) : String(err))

function readVarint(buf, off) {
	let value = 0n
	let shift = 0n
	let i = off
	for (;;) {
		const byte = buf[i]
		i += 1
		value |= BigInt(byte & 0x7f) << shift
		if ((byte & 0x80) === 0) break
		shift += 7n
	}
	return { value, next: i }
}
function writeVarint(value) {
	const bytes = []
	let v = BigInt(value)
	do {
		let byte = Number(v & 0x7fn)
		v >>= 7n
		if (v > 0n) byte |= 0x80
		bytes.push(byte)
	} while (v > 0n)
	return Buffer.from(bytes)
}
function parseFields(span) {
	const fields = []
	let off = 0
	while (off < span.length) {
		const tag = readVarint(span, off)
		off = tag.next
		const field = Number(tag.value >> 3n)
		const wire = Number(tag.value & 7n)
		if (wire === 2) {
			const len = readVarint(span, off)
			off = len.next
			fields.push({ field, wire, data: span.subarray(off, off + Number(len.value)) })
			off += Number(len.value)
		} else {
			const v = readVarint(span, off)
			off = v.next
			fields.push({ field, wire, varint: v.value })
		}
	}
	return fields
}
function forgeRatchet(body, newEphemeral, counter, prevCounter) {
	const buf = Buffer.from(body)
	const fields = parseFields(buf.subarray(1, buf.length - 8))
	const ciphertext = fields.find((f) => f.field === 4).data
	const ephemeral = newEphemeral ?? fields.find((f) => f.field === 1).data
	const parts = [
		Buffer.from([0x0a, 33]), Buffer.from(ephemeral),
		Buffer.from([0x10]), writeVarint(counter),
		Buffer.from([0x18]), writeVarint(prevCounter),
		Buffer.from([0x22]), writeVarint(ciphertext.length), Buffer.from(ciphertext)
	]
	return new Uint8Array(Buffer.concat([Buffer.from([buf[0]]), ...parts, buf.subarray(buf.length - 8)]))
}
function forgePkmsgInner(body, counter) {
	const buf = Buffer.from(body)
	const fields = parseFields(buf.subarray(1))
	const inner = fields.find((f) => f.field === 4).data
	const forgedInner = forgeRatchet(inner, undefined, counter, 0)
	const parts = []
	for (const f of fields) {
		if (f.wire === 2) {
			const data = f.field === 4 ? forgedInner : f.data
			parts.push(Buffer.from([(f.field << 3) | 2]), writeVarint(data.length), Buffer.from(data))
		} else {
			parts.push(Buffer.from([f.field << 3]), writeVarint(f.varint))
		}
	}
	return new Uint8Array(Buffer.concat([Buffer.from([buf[0]]), ...parts]))
}

async function buildPair() {
	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const bundleR = await receiver.ownPreKeyBundle({ oneTimeCount: 1 })
	const identityR = await receiver.identityKeyPair()
	const registrationR = await receiver.registrationId()
	const oneTime = bundleR.preKeys[0]
	await sender.processPeerBundle(R_ID, {
		registrationId: registrationR,
		identityKey: identityR.publicKey,
		signedPreKey: { keyId: bundleR.signedPreKey.keyId, publicKey: bundleR.signedPreKey.keyPair.publicKey, signature: bundleR.signedPreKey.signature },
		oneTimePreKey: { keyId: oneTime.keyId, publicKey: oneTime.keyPair.publicKey }
	})
	const pk = await sender.encryptForPeer(R_ID, enc.encode('first'))
	await receiver.decryptFromPeer(S_ID, pk.kind, pk.body)
	const reply = await receiver.encryptForPeer(S_ID, enc.encode('reply'))
	await sender.decryptFromPeer(R_ID, reply.kind, reply.body)
	const genuine = await sender.encryptForPeer(R_ID, enc.encode('genuine'))
	return { receiver, sender, pk, genuine }
}

const attempt = async (provider, kind, body) => {
	macs = 0
	let code = 'ok'
	try {
		await provider.decryptFromPeer(S_ID, kind, body)
	} catch (err) {
		code = codeOf(err)
	}
	return { code, macs }
}

test('HB-1090 add. 1: open-only forged msg refill is memoised', async () => {
	const { receiver, genuine } = await buildPair()
	const forgedEph = libsignal.curve.generateKeyPair().pubKey
	const forged = forgeRatchet(genuine.body, forgedEph, 1999, 0)

	const first = await attempt(receiver, 'msg', forged)
	assert.equal(first.code, 'signal/invalid-ciphertext')
	assert.ok(first.macs > 1000, `the first forged trial pays the fill (macs=${first.macs})`)

	const second = await attempt(receiver, 'msg', forged)
	assert.equal(second.code, 'signal/invalid-ciphertext', 'the verdict is unchanged')
	assert.ok(second.macs < first.macs / 10, `the identical repeat answers from the memo (macs=${second.macs})`)

	const plain = await receiver.decryptFromPeer(S_ID, genuine.kind, genuine.body)
	assert.equal(dec.decode(plain), 'genuine', 'genuine traffic still decrypts')
})

test('HB-1090 add. 1: forged pkmsg refill is memoised', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	const bundleR = await receiver.ownPreKeyBundle({ oneTimeCount: 1 })
	const identityR = await receiver.identityKeyPair()
	const registrationR = await receiver.registrationId()
	const oneTime = bundleR.preKeys[0]
	await sender.processPeerBundle(R_ID, {
		registrationId: registrationR,
		identityKey: identityR.publicKey,
		signedPreKey: { keyId: bundleR.signedPreKey.keyId, publicKey: bundleR.signedPreKey.keyPair.publicKey, signature: bundleR.signedPreKey.signature },
		oneTimePreKey: { keyId: oneTime.keyId, publicKey: oneTime.keyPair.publicKey }
	})
	const pk = await sender.encryptForPeer(R_ID, enc.encode('first'))
	assert.equal(pk.kind, 'pkmsg')
	const forged = forgePkmsgInner(pk.body, 1999)

	const first = await attempt(receiver, 'pkmsg', forged)
	assert.equal(first.code, 'signal/invalid-ciphertext')
	assert.ok(first.macs > 1000, `the first forged pkmsg pays session build + fill (macs=${first.macs})`)

	const second = await attempt(receiver, 'pkmsg', forged)
	assert.equal(second.code, 'signal/invalid-ciphertext', 'the verdict is unchanged')
	assert.ok(second.macs < first.macs / 10, `the identical pkmsg repeat answers from the memo (macs=${second.macs})`)

	const plain = await receiver.decryptFromPeer(S_ID, pk.kind, pk.body)
	assert.equal(dec.decode(plain), 'first', 'the genuine pkmsg still decrypts')
})
