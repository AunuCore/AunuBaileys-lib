// fix325-coord15-signal-archive.test.mjs — batch
// 3.0.25 COORD15 items 406 (HB-1025 add. 3), 409
// (HB-609 add. 103), 410 (HB-609 add. 104): messages
// addressed to archived session entries keep their
// non-strike classifications. A rekey is the peer
// reinstalling: its session record is dropped, a
// fresh bundle is processed, and the new pre-key
// message archives the old entry at the receiver.
// Trials fail without the fixes; controls pin the
// genuine archived decrypts. Fully offline.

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

const makeRig = async () => {
	const aStore = new InMemorySignalStore()
	const bStore = new InMemorySignalStore()
	let a = new EngineSignalProvider(aStore)
	const b = new EngineSignalProvider(bStore)
	const rekey = async (label) => {
		await aStore.removeSession(`${B_PEER}.0`)
		a = new EngineSignalProvider(aStore)
		await a.processPeerBundle(B_PEER, await bundleOf(b))
		const first = await a.encryptForPeer(B_PEER, enc.encode(`first-${label}`))
		assert.equal(
			dec.decode(await b.decryptFromPeer(A_PEER, first.kind, first.body)),
			`first-${label}`,
			`rekey ${label} lands`
		)
		return first
	}
	const entryCount = async () => {
		const raw = await bStore.loadSession(`${A_PEER}.0`)
		return raw === undefined ? 0 : Object.keys(JSON.parse(raw)._sessions).length
	}
	return { aStore, bStore, b, rekey, entryCount, getA: () => a }
}

const openS1 = async (rig) => {
	const a = rig.getA()
	await a.processPeerBundle(B_PEER, await bundleOf(rig.b))
	return a
}

// ---- item 409: archived fresh-chain / J2 ------------------------------------------------

test('item 409: a fresh-chain MAC failure against an archived entry is a content verdict', async () => {
	const rig = await makeRig()
	const { b } = rig
	const a = await openS1(rig)
	for (const text of ['m0', 'm1', 'm2']) {
		const m = await a.encryptForPeer(B_PEER, enc.encode(text))
		assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, m.kind, m.body)), text)
	}

	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, reply.kind, reply.body)), 'reply')
	// Counter 0 on a fresh chain; previousCounter 2
	// continues S1's receiving chain at B exactly.
	const fresh = await a.encryptForPeer(B_PEER, enc.encode('fresh1'))
	assert.equal(fresh.kind, 'msg')
	const freshFields = readFields(fresh.body.subarray(1, fresh.body.length - 8))
	assert.equal(freshFields.find((field) => field.field === 3)?.varint, 2n)

	await rig.rekey('S2')
	assert.equal(await rig.entryCount(), 2, 'S1 is archived beside the open S2')

	const corruptMac = Uint8Array.from(fresh.body)
	corruptMac[corruptMac.length - 1] ^= 0xff
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', corruptMac)),
		'signal/invalid-ciphertext',
		'the archived fresh-chain MAC failure is not a strike against S2'
	)
	const mac = fresh.body.subarray(fresh.body.length - 8)
	const prev5000 = Uint8Array.from([
		...rebuild(
			fresh.body[0],
			freshFields.map((field) => (field.field === 3 ? { ...field, varint: 5000n } : field))
		),
		...mac
	])
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', prev5000)),
		'signal/invalid-ciphertext',
		'a previousCounter 2000 past the archived previous chain is the J2 refusal'
	)
	assert.equal(
		dec.decode(await b.decryptFromPeer(A_PEER, 'msg', fresh.body)),
		'fresh1',
		'control: the genuine archived fresh-chain message decrypts'
	)
})

test('item 409 control: the same fresh-chain failures classify identically while S1 is open', async () => {
	const rig = await makeRig()
	const { b } = rig
	const a = await openS1(rig)
	for (const text of ['m0', 'm1', 'm2']) {
		const m = await a.encryptForPeer(B_PEER, enc.encode(text))
		assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, m.kind, m.body)), text)
	}

	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, reply.kind, reply.body)), 'reply')
	const fresh = await a.encryptForPeer(B_PEER, enc.encode('fresh1'))
	const corruptMac = Uint8Array.from(fresh.body)
	corruptMac[corruptMac.length - 1] ^= 0xff
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', corruptMac)), 'signal/invalid-ciphertext')
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', fresh.body)), 'fresh1')
})

// ---- item 410: pkmsg inner slot/tombstone against archived entries -----------------------

test('item 410: a corrupt pkmsg redelivery naming an archived slot draws the receipt verdict', async () => {
	const rig = await makeRig()
	const { b } = rig
	const a = await openS1(rig)
	const p0 = await a.encryptForPeer(B_PEER, enc.encode('p0'))
	const p1 = await a.encryptForPeer(B_PEER, enc.encode('p1'))
	const p2 = await a.encryptForPeer(B_PEER, enc.encode('p2'))
	assert.equal(p1.kind, 'pkmsg')
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, p0.kind, p0.body)), 'p0')
	// Slot 1 buffers on S1's chain.
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, p2.kind, p2.body)), 'p2')

	await rig.rekey('S2')
	assert.equal(await rig.entryCount(), 2)

	const fields = readFields(p1.body.subarray(1))
	const inner = fields.find((field) => field.field === 4).bytes
	const badInner = Uint8Array.from(inner)
	badInner[badInner.length - 1] ^= 0xff
	const badP1 = rebuild(
		p1.body[0],
		fields.map((field) => (field.field === 4 ? { ...field, bytes: badInner } : field))
	)
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', badP1)),
		'signal/corrupt-skipped-key',
		'the archived slot is still held, so its MAC failure heals by receipt, not ack-drop'
	)
	assert.equal(
		dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', p1.body)),
		'p1',
		'control: the genuine redelivery decrypts from the archived slot'
	)
})

test('item 410: a prune-evicted archived slot is corrupt-skipped-key, not a replay', async () => {
	const rig = await makeRig()
	const { b } = rig
	const a = await openS1(rig)
	const msgs = []
	for (let i = 0; i <= 300; i++) {
		msgs.push(await a.encryptForPeer(B_PEER, enc.encode(`c15 p${i}`)))
	}

	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, msgs[0].kind, msgs[0].body)), 'c15 p0')
	// Counter 300 lands: slots 1..299 buffer, the save
	// prune keeps the newest 200 and tombstones 1..99.
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, msgs[300].kind, msgs[300].body)), 'c15 p300')

	await rig.rekey('S2')
	assert.equal(await rig.entryCount(), 2)

	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, msgs[50].kind, msgs[50].body)),
		'signal/corrupt-skipped-key',
		'counter 50 was pruned unused from the archived chain, never consumed'
	)
	assert.equal(
		dec.decode(await b.decryptFromPeer(A_PEER, msgs[250].kind, msgs[250].body)),
		'c15 p250',
		'control: a retained archived slot still decrypts'
	)
})

// ---- item 406: engine-evicted entry tombstones --------------------------------------------

// S1 with a buffered slot on a ratchet (msg) chain:
// p0 establishes, the reply clears A's pending
// pre-key, then m3 lands first so slots 0 and 1
// buffer on the fresh sending chain.
const s1WithBufferedSlot = async (rig) => {
	const { b } = rig
	const a = await openS1(rig)
	const p0 = await a.encryptForPeer(B_PEER, enc.encode('p0'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, p0.kind, p0.body)), 'p0')
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, reply.kind, reply.body)), 'reply')
	const m1 = await a.encryptForPeer(B_PEER, enc.encode('m1'))
	const m2 = await a.encryptForPeer(B_PEER, enc.encode('m2'))
	const m3 = await a.encryptForPeer(B_PEER, enc.encode('m3'))
	assert.equal(m2.kind, 'msg')
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, m3.kind, m3.body)), 'm3')
	const m2Fields = readFields(m2.body.subarray(1, m2.body.length - 8))
	const chainId = Buffer.from(m2Fields.find((field) => field.field === 1).bytes).toString('base64')
	return { m1, m2, m3, chainId }
}

test('item 406 control: the delayed message decrypts while its entry is merely archived', async () => {
	const rig = await makeRig()
	const { m2 } = await s1WithBufferedSlot(rig)
	await rig.rekey('S2')
	assert.equal(await rig.entryCount(), 2)
	assert.equal(dec.decode(await rig.b.decryptFromPeer(A_PEER, m2.kind, m2.body)), 'm2')
})

test('item 406: an engine-evicted entry leaves whole-chain tombstones for its chains', async () => {
	const rig = await makeRig()
	const { m2, chainId } = await s1WithBufferedSlot(rig)
	// The engine caps archived entries at 40 inside its
	// own archive step: 45 rekeys push S1 out of the
	// record entirely.
	for (let i = 2; i <= 46; i++) {
		await rig.rekey(`S${i}`)
	}

	assert.equal(await rig.entryCount(), 40, 'the engine cap holds 40 entries')
	const tombstones = await rig.bStore.loadSessionPruneTombstones(`${A_PEER}.0`)
	const tombstone = (tombstones ?? []).find((entry) => entry.chainId === chainId)
	assert.ok(tombstone !== undefined, 'the evicted S1 chain left a tombstone')
	assert.equal(tombstone.wholeChain, true)
	// HB-1025 addendum 5 (fix1733): a material-holding
	// chain's derivable window runs to counter + 2000 —
	// S1's counter is 2, so the tombstone covers through
	// 2002 (slots 0/1 stored, 3..2002 derivable).
	assert.equal(tombstone.evictedThrough, 2002, 'slots 0/1 plus the derivable window through counter+2000')
	assert.deepEqual(tombstone.evictedRanges, [
		{ from: 0, through: 1 },
		{ from: 3, through: 2002 }
	])
	assert.equal(
		await codeOf(() => rig.b.decryptFromPeer(A_PEER, m2.kind, m2.body)),
		'signal/corrupt-skipped-key',
		'the delayed message was evicted unused, never a strike against the open session'
	)
})
