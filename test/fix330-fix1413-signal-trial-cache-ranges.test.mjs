// fix330-fix1413 — HB-1090 addendum 2: the negative-cache
// fingerprint named a tombstone by chainId:evictedThrough:
// wholeChain but omitted evictedRanges, although the fresh
// classification reads range membership. Two tombstone states
// differing only in ranges shared a cache key, so after a
// ranges-only widening the memo answered the stale
// invalid-ciphertext where a fresh trial answers
// corrupt-skipped-key. The fingerprint now carries the
// normalised ranges.
//
// Rig: an archived-era chain E (counter 6) beside a
// whole-chain tombstone {evictedThrough 2000, ranges [5,10]}.
// A forged counter-50 msg on E takes the archived-known
// invalid-ciphertext verdict and memoises. A genuine
// counter-260 message then prunes E's skipped slots, widening
// the tombstone ranges to [5,59] through the provider's own
// merge; the stored record is restored byte-identical so the
// ranges are the ONLY verdict input that changed. The repeat
// must re-trial and answer corrupt-skipped-key.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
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
function forgeCounter(body, counter) {
	const buf = Buffer.from(body)
	const span = buf.subarray(1, buf.length - 8)
	let ciphertext
	let ephemeral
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
			if (field === 1) ephemeral = data
			if (field === 4) ciphertext = data
			off += Number(len.value)
		} else {
			off = readVarint(span, off).next
		}
	}
	const parts = [
		Buffer.from([0x0a, 33]), Buffer.from(ephemeral),
		Buffer.from([0x10]), writeVarint(counter),
		Buffer.from([0x18]), writeVarint(0),
		Buffer.from([0x22]), writeVarint(ciphertext.length), Buffer.from(ciphertext)
	]
	return new Uint8Array(Buffer.concat([Buffer.from([buf[0]]), ...parts, buf.subarray(buf.length - 8)]))
}

async function establish(sender, receiver) {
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
}

test('HB-1090 add. 2: a ranges-only widening re-trials instead of answering the stale memo', async () => {
	const storeR = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(storeR)
	const sender = new EngineSignalProvider(new InMemorySignalStore())

	// Era 1: after the receiver's reply the sender ratchets
	// to chain E and carries counters 0..5 on it (no further
	// receiver reply, so E keeps its material).
	await establish(sender, receiver)
	const pk = await sender.encryptForPeer(R_ID, enc.encode('era1-pk'))
	await receiver.decryptFromPeer(S_ID, pk.kind, pk.body)
	const reply = await receiver.encryptForPeer(S_ID, enc.encode('reply'))
	await sender.decryptFromPeer(R_ID, reply.kind, reply.body)
	let era1Msg
	for (let i = 0; i <= 5; i += 1) {
		era1Msg = await sender.encryptForPeer(R_ID, enc.encode(`era1-${i}`))
		assert.equal(era1Msg.kind, 'msg')
		await receiver.decryptFromPeer(S_ID, era1Msg.kind, era1Msg.body)
	}
	// Held genuine era-1 messages at counters 50 and 260.
	let held50
	let held260
	for (let i = 6; i <= 260; i += 1) {
		const msg = await sender.encryptForPeer(R_ID, enc.encode(`era1-${i}`))
		if (i === 50) held50 = msg
		if (i === 260) held260 = msg
	}

	// Era 2 archives the era-1 entry.
	await sender.resetPeer(R_ID).catch(() => undefined)
	await establish(sender, receiver)
	const pk2 = await sender.encryptForPeer(R_ID, enc.encode('era2-0'))
	await receiver.decryptFromPeer(S_ID, pk2.kind, pk2.body)

	const addresses = await storeR.sessionAddresses()
	const address = addresses[0]
	const recordR1 = await storeR.loadSession(address)
	const record = JSON.parse(recordR1)
	let chainE
	for (const entry of Object.values(record._sessions)) {
		if (entry.indexInfo.closed !== -1) {
			chainE = Object.keys(entry._chains).find(
				(id) => entry._chains[id].chainType === 2 && entry._chains[id].chainKey?.counter === 5 && entry._chains[id].chainKey?.key !== undefined
			)
		}
	}
	assert.ok(chainE !== undefined, 'the archived entry holds chain E at counter 5 with material')

	// Seed the whole-chain tombstone for E: watermark 2000,
	// ranges [5,10] — counter 50 is outside them. A fresh
	// provider hydrates the seeded slot on first use (the
	// builder provider already hydrated the empty slot).
	await storeR.saveSessionPruneTombstones(address, [
		{ chainId: chainE, evictedThrough: 2000, wholeChain: true, evictedRanges: [{ from: 5, through: 10 }] }
	])
	const phase = new EngineSignalProvider(storeR)

	const forged50 = forgeCounter(era1Msg.body, 50)
	let code = 'ok'
	try {
		await phase.decryptFromPeer(S_ID, 'msg', forged50)
	} catch (err) {
		code = codeOf(err)
	}
	assert.equal(code, 'signal/invalid-ciphertext', 'phase 1: archived-known MAC refusal (memo written)')

	// Widen the ranges through the provider's own prune merge:
	// the genuine counter-260 message fills E's slots 6..259,
	// the save prunes them to the 200 budget and the eviction
	// merges ranges [6,59] into the tombstone.
	const plain260 = await phase.decryptFromPeer(S_ID, held260.kind, held260.body)
	assert.equal(new TextDecoder().decode(plain260), 'era1-260')
	const widened = await storeR.loadSessionPruneTombstones(address)
	const tombstoneE = widened.find((t) => t.chainId === chainE)
	assert.ok(
		tombstoneE.evictedRanges.some((r) => r.from <= 50 && 50 <= r.through),
		`ranges widened over counter 50 (got ${JSON.stringify(tombstoneE.evictedRanges)})`
	)
	assert.equal(tombstoneE.evictedThrough, 2000, 'watermark unchanged — ranges are the only delta')

	// Restore the stored record byte-identical to phase 1 so
	// the ranges are the only verdict input that changed.
	await storeR.saveSession(address, recordR1)

	code = 'ok'
	try {
		await phase.decryptFromPeer(S_ID, 'msg', forged50)
	} catch (err) {
		code = codeOf(err)
	}
	assert.equal(code, 'signal/corrupt-skipped-key', 'phase 2: the widened ranges re-trial to the fresh verdict, not the stale memo')

	// Control: under the restored record the genuine
	// counter-50 message still decrypts — the phase-2
	// verdict above is the forged body's classification,
	// not a broken session.
	const plain50 = await phase.decryptFromPeer(S_ID, held50.kind, held50.body)
	assert.equal(new TextDecoder().decode(plain50), 'era1-50')
})
