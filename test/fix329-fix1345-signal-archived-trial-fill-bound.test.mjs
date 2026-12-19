// fix329-fix1345 — HB-1050 addendum 19: a forged
// msg naming a fresh ephemeral with a high counter
// was trial-decrypted against every archived
// session, each trial filling skipped keys up to
// the forged counter — the trial cost grew with
// the archived-session count while the verdict
// never changed. Archived sessions are now trialled
// only when they can plausibly hold the message,
// and a refused trial is memoised per message.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const require = createRequire(new URL('../dist/esm/', import.meta.url))
const libsignal = require('libsignal')

const enc = new TextEncoder()
const dec = new TextDecoder()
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
		Buffer.from([0x0a, 33]), Buffer.from(newEphemeral),
		Buffer.from([0x10]), writeVarint(counter),
		Buffer.from([0x18]), writeVarint(prevCounter),
		Buffer.from([0x22]), writeVarint(ciphertext.length), Buffer.from(ciphertext)
	]
	return new Uint8Array(Buffer.concat([Buffer.from([version]), ...parts, Buffer.from(mac)]))
}

async function buildReceiver(sessionCount) {
	const R_ID = '6284001'
	const S_ID = '6284002'
	const storeR = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(storeR)
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	let lastMsg
	let heldMsg
	for (let i = 0; i < sessionCount; i += 1) {
		await sender.resetPeer(R_ID).catch(() => undefined)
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
		const pk = await sender.encryptForPeer(R_ID, enc.encode(`rekey-${i}`))
		await receiver.decryptFromPeer(S_ID, pk.kind, pk.body)
		const reply = await receiver.encryptForPeer(S_ID, enc.encode('reply'))
		await sender.decryptFromPeer(R_ID, reply.kind, reply.body)
		lastMsg = await sender.encryptForPeer(R_ID, enc.encode('genuine-msg'))
		await receiver.decryptFromPeer(S_ID, lastMsg.kind, lastMsg.body)
		if (i === 0) heldMsg = await sender.encryptForPeer(R_ID, enc.encode('held-from-first-era'))
	}
	const addresses = await storeR.sessionAddresses()
	const recordRaw = addresses.length > 0 ? await storeR.loadSession(addresses[0]).catch(() => undefined) : undefined
	const record = recordRaw ? JSON.parse(recordRaw) : undefined
	const sessions = record ? Object.keys(record._sessions).length : -1
	let prevCounter = 0
	if (record) {
		for (const entry of Object.values(record._sessions)) {
			if (entry.indexInfo?.closed === -1) {
				const lastRemote = entry.currentRatchet?.lastRemoteEphemeralKey
				const chain = lastRemote ? entry._chains?.[lastRemote] : undefined
				if (chain?.chainKey?.counter !== undefined) prevCounter = chain.chainKey.counter
			}
		}
	}
	return { receiver, S_ID, lastMsg, heldMsg, sessions, prevCounter }
}

test('HB-1050 add. 19: a forged high-counter msg does not amplify across archived sessions', async () => {
	// fix1412 (HB-1090 addendum 1) memoises the open-only
	// trial too, so a wall-clock ratio against a
	// single-session control no longer measures archived
	// amplification — the control answers repeats from the
	// memo while a budget-skipped treatment cannot
	// memoise. The invariant this test guards is the
	// trial cost itself, so it is measured in MACs on
	// first attempts (where no memo can answer) and the
	// repeat attempts must stay within the same bound.
	const forgedEph = libsignal.curve.generateKeyPair().pubKey
	let macs = 0
	const originalMac = libsignal.crypto.calculateMAC
	libsignal.crypto.calculateMAC = (...args) => { macs += 1; return originalMac(...args) }
	try {
		const firstAttemptMacs = {}
		for (const [label, count] of [['CONTROL', 1], ['TREATMENT', 41]]) {
			const { receiver, S_ID, lastMsg, prevCounter } = await buildReceiver(count)
			const forged = forgeMsg(lastMsg.body, forgedEph, 1999, prevCounter)
			const codes = []
			const attemptMacs = []
			for (let i = 0; i < 3; i += 1) {
				macs = 0
				let code = 'ok'
				try { await receiver.decryptFromPeer(S_ID, 'msg', forged) } catch (err) { code = codeOf(err) }
				attemptMacs.push(macs)
				codes.push(code)
			}
			firstAttemptMacs[label] = attemptMacs[0]
			assert.deepEqual(codes, ['signal/invalid-ciphertext', 'signal/invalid-ciphertext', 'signal/invalid-ciphertext'], `${label} keeps the same verdict`)
			assert.ok(attemptMacs[1] <= attemptMacs[0] && attemptMacs[2] <= attemptMacs[0], `${label} repeats stay within the first-attempt bound (${attemptMacs.join('/')})`)
		}
		const ratio = firstAttemptMacs.TREATMENT / firstAttemptMacs.CONTROL
		assert.ok(ratio < 3, `the archived-session count no longer multiplies the trial cost (MAC ratio ${ratio.toFixed(2)}, ${firstAttemptMacs.CONTROL} -> ${firstAttemptMacs.TREATMENT})`)
	} finally {
		libsignal.crypto.calculateMAC = originalMac
	}
})

test('HB-1050 add. 19: a genuine message from an archived era still decrypts', async () => {
	const { receiver, S_ID, heldMsg } = await buildReceiver(2)
	const plain = await receiver.decryptFromPeer(S_ID, heldMsg.kind, heldMsg.body)
	assert.equal(dec.decode(plain), 'held-from-first-era', 'the archived session that can hold the message is still trialled')
})
