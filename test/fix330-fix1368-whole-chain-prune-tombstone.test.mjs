// fix330-fix1368 — HB-627 addendum 32: after a whole-chain
// prune, a redelivered CONSUMED counter (at or below the
// chain's final counter, outside the evicted ranges) fell to
// a strike verdict (decrypt-failed / invalid-ciphertext)
// instead of replayed-message — the whole-chain tombstone's
// ranges name only the slots the chain still held, and no
// arm read the recorded final counter for the consumed
// case. The tombstone's evictedThrough now classifies
// consumed counters as replays, while held-slot counters
// keep corrupt-skipped-key and past-final counters keep the
// addendum 24 veto.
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

const hostStoreWith = (base, address, text) => {
	const wrap = (name) => (...args) => base[name](...args)
	return {
		loadIdentity: wrap('loadIdentity'),
		saveIdentity: wrap('saveIdentity'),
		loadRegistrationId: wrap('loadRegistrationId'),
		saveRegistrationId: wrap('saveRegistrationId'),
		loadPreKey: wrap('loadPreKey'),
		savePreKey: wrap('savePreKey'),
		removePreKey: wrap('removePreKey'),
		preKeyIds: wrap('preKeyIds'),
		loadSignedPreKey: wrap('loadSignedPreKey'),
		saveSignedPreKey: wrap('saveSignedPreKey'),
		signedPreKeyIds: wrap('signedPreKeyIds'),
		loadSession: async (id) => (id === address ? text : base.loadSession(id)),
		saveSession: wrap('saveSession'),
		loadPeerIdentity: wrap('loadPeerIdentity'),
		savePeerIdentity: wrap('savePeerIdentity'),
		removeSession: wrap('removeSession'),
		removePeerIdentity: wrap('removePeerIdentity'),
		loadPreKeyHighWater: wrap('loadPreKeyHighWater'),
		savePreKeyHighWater: wrap('savePreKeyHighWater'),
		loadSenderKeyState: wrap('loadSenderKeyState'),
		saveSenderKeyState: wrap('saveSenderKeyState'),
		senderKeyStateKeys: wrap('senderKeyStateKeys'),
		loadSessionPruneTombstones: wrap('loadSessionPruneTombstones'),
		saveSessionPruneTombstones: wrap('saveSessionPruneTombstones')
	}
}

test('HB-627 add. 32: consumed counters on a whole-chain-pruned chain answer replayed-message', async () => {
	const storeR = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(storeR)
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
	const pk = await sender.encryptForPeer(R_ID, enc.encode('pk'))
	await receiver.decryptFromPeer(S_ID, pk.kind, pk.body)
	const reply = await receiver.encryptForPeer(S_ID, enc.encode('reply'))
	await sender.decryptFromPeer(R_ID, reply.kind, reply.body)

	// Chain E: counters 0..4 consumed, counter 5 held as a
	// skipped slot (counter 6 decrypts first), final counter 6.
	const held = {}
	for (let i = 0; i <= 6; i += 1) {
		held[i] = await sender.encryptForPeer(R_ID, enc.encode(`m${i}`))
	}
	for (const i of [0, 1, 2, 3, 4, 6]) {
		await receiver.decryptFromPeer(S_ID, held[i].kind, held[i].body)
	}
	// Ratchet past E: the receiver replies and the sender's
	// next message opens chain E2, closing E — the shape a
	// whole-chain prune actually evicts (the live chain is
	// always kept).
	const reply2 = await receiver.encryptForPeer(S_ID, enc.encode('reply2'))
	await sender.decryptFromPeer(R_ID, reply2.kind, reply2.body)
	const nextEra = await sender.encryptForPeer(R_ID, enc.encode('next-era'))
	await receiver.decryptFromPeer(S_ID, nextEra.kind, nextEra.body)

	const addresses = await storeR.sessionAddresses()
	const address = addresses[0]
	const raw = await storeR.loadSession(address)
	const record = JSON.parse(raw)
	let chainE
	for (const entry of Object.values(record._sessions)) {
		for (const [id, chain] of Object.entries(entry._chains)) {
			if (chain.chainType === 2 && chain.chainKey?.counter === 6) chainE = id
		}
	}
	assert.ok(chainE !== undefined, 'chain E present at final counter 6')

	// Control: before the prune, redeliveries classify by the
	// live chain.
	let code = 'ok'
	try {
		await receiver.decryptFromPeer(S_ID, held[1].kind, held[1].body)
	} catch (err) {
		code = codeOf(err)
	}
	assert.equal(code, 'signal/replayed-message', 'control: consumed counter replays on the live chain')

	// Whole-chain prune: chain E leaves the record; its
	// tombstone records the final counter (6) and the one
	// slot it still held (5).
	for (const entry of Object.values(record._sessions)) {
		delete entry._chains[chainE]
	}
	const prunedText = JSON.stringify(record)
	await storeR.saveSessionPruneTombstones(address, [
		{ chainId: chainE, evictedThrough: 6, wholeChain: true, evictedRanges: [{ from: 5, through: 5 }] }
	])
	const host = new EngineSignalProvider(hostStoreWith(storeR, address, prunedText))

	const verdict = async (body) => {
		try {
			await host.decryptFromPeer(S_ID, 'msg', body)
			return 'ok'
		} catch (err) {
			return codeOf(err)
		}
	}

	assert.equal(await verdict(held[1].body), 'signal/replayed-message', 'consumed counter 1 replays after the prune, not a strike')
	assert.equal(await verdict(held[6].body), 'signal/replayed-message', 'consumed counter 6 (the final counter) replays')
	assert.equal(await verdict(held[5].body), 'signal/corrupt-skipped-key', 'the held-slot counter keeps the receipt verdict')
	assert.equal(await verdict(forgeCounter(held[6].body, 7)), 'signal/invalid-ciphertext', 'a counter past the final counter keeps the addendum 24 veto')
})
