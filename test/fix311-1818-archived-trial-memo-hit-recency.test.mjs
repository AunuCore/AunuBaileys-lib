// fix311-1818 — HB-1090 addendum 6: archivedTrialRefusals
// hits did not refresh recency, so filler stanzas evicted a
// hot memo entry and the repeat paid the trial fill again.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const require = createRequire(new URL('../dist/esm/', import.meta.url))
const libsignal = require('libsignal')

const enc = new TextEncoder()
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
function forgeMsg(body, newEphemeral, counter, prevCounter) {
	const buf = Buffer.from(body)
	const version = buf[0]
	const mac = buf.subarray(buf.length - 8)
	const span = buf.subarray(1, buf.length - 8)
	let ciphertext
	let off = 0
	while (off < span.length) {
		const tag = readVarint(span, off)
		off = tag.next
		const field = Number(tag.value >> 3n)
		const wire = Number(tag.value & 7n)
		if (wire === 2) {
			const len = readVarint(span, off)
			off = len.next
			const data = span.subarray(off, off + Number(len.value))
			if (field === 4) ciphertext = data
			off += Number(len.value)
		} else {
			off = readVarint(span, off).next
		}
	}
	const parts = [
		Buffer.from([0x0a, 33]),
		Buffer.from(newEphemeral),
		Buffer.from([0x10]),
		writeVarint(counter),
		Buffer.from([0x18]),
		writeVarint(prevCounter),
		Buffer.from([0x22]),
		writeVarint(ciphertext.length),
		Buffer.from(ciphertext)
	]
	return new Uint8Array(Buffer.concat([Buffer.from([version]), ...parts, Buffer.from(mac)]))
}

test('hot archived-trial memo survives filler eviction', async () => {
	const R_ID = '6284001'
	const S_ID = '6284002'
	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const bundleR = await receiver.ownPreKeyBundle({ oneTimeCount: 1 })
	const identityR = await receiver.identityKeyPair()
	const registrationR = await receiver.registrationId()
	const oneTime = bundleR.preKeys[0]
	await sender.processPeerBundle(R_ID, {
		registrationId: registrationR,
		identityKey: identityR.publicKey,
		signedPreKey: {
			keyId: bundleR.signedPreKey.keyId,
			publicKey: bundleR.signedPreKey.keyPair.publicKey,
			signature: bundleR.signedPreKey.signature
		},
		oneTimePreKey: { keyId: oneTime.keyId, publicKey: oneTime.keyPair.publicKey }
	})
	const pk = await sender.encryptForPeer(R_ID, enc.encode('rekey'))
	await receiver.decryptFromPeer(S_ID, pk.kind, pk.body)
	const reply = await receiver.encryptForPeer(S_ID, enc.encode('reply'))
	await sender.decryptFromPeer(R_ID, reply.kind, reply.body)
	const lastMsg = await sender.encryptForPeer(R_ID, enc.encode('genuine-msg'))
	await receiver.decryptFromPeer(S_ID, lastMsg.kind, lastMsg.body)

	let macs = 0
	const originalMac = libsignal.crypto.calculateMAC
	libsignal.crypto.calculateMAC = (...args) => {
		macs += 1
		return originalMac(...args)
	}
	try {
		const attempt = async (body) => {
			macs = 0
			let code = 'ok'
			try {
				await receiver.decryptFromPeer(S_ID, 'msg', body)
			} catch (err) {
				code = codeOf(err)
			}
			return { code, macs }
		}
		const hot = forgeMsg(lastMsg.body, libsignal.curve.generateKeyPair().pubKey, 1999, 0)
		const firstTry = await attempt(hot)
		assert.equal(firstTry.code, 'signal/invalid-ciphertext')
		assert.ok(firstTry.macs > 0, `first forged msg pays the trial (macs=${firstTry.macs})`)

		for (let i = 0; i < 511; i += 1) receiver.archivedTrialRefusals.set(`filler-${i}`, 'invalid-ciphertext')
		const hit = await attempt(hot)
		assert.equal(hit.macs, 0, 'hot repeat answers from the memo')

		// One more distinct forged msg inserts past the 512
		// cap and evicts the oldest entry.
		await attempt(forgeMsg(lastMsg.body, libsignal.curve.generateKeyPair().pubKey, 1998, 0))

		const after = await attempt(hot)
		assert.equal(after.code, 'signal/invalid-ciphertext')
		assert.equal(after.macs, 0, 'hot memo entry survived filler eviction')
	} finally {
		libsignal.crypto.calculateMAC = originalMac
	}
})
