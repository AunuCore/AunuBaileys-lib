// fix325-coord15-signal-mirror.test.mjs — batch
// 3.0.25 COORD15 items 407 (HB-609 add. 102) and 408
// (HB-974 add. 57). Trials fail without the fixes;
// controls pin the genuine flows. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { engine } from '../dist/esm/signal/engine-api.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
const B_ID = '628222.0'
const GROUP = '120363001@g.us'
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

const attempt = async (fn) => {
	try {
		return { ok: true, value: await fn() }
	} catch (err) {
		return { ok: false, code: err instanceof SignalError ? err.code : `raw:${err && err.name}` }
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

// The same value in an overlong (padded) varint encoding
// of exactly `totalBytes` bytes.
const encodeVarintPadded = (value, totalBytes) => {
	const out = []
	let rest = BigInt(value)
	for (let i = 0; i < totalBytes - 1; i++) {
		out.push(Number(rest & 0x7fn) | 0x80)
		rest >>= 7n
	}

	out.push(Number(rest & 0x7fn))
	return out
}

const encodeField = (field, { tagBytes, valueBytes } = {}) => {
	const tagValue = BigInt(field.field) * 8n + BigInt(field.wire)
	const tag = tagBytes === undefined ? encodeVarint(tagValue) : encodeVarintPadded(tagValue, tagBytes)
	if (field.wire === 0) {
		return [...tag, ...(valueBytes === undefined ? encodeVarint(field.varint) : encodeVarintPadded(field.varint, valueBytes))]
	}

	return [...tag, ...encodeVarint(BigInt(field.bytes.length)), ...field.bytes]
}

const rebuild = (versionByte, fields, pads = {}) =>
	Uint8Array.from([versionByte, ...fields.flatMap((field) => encodeField(field, pads[field.field] ?? {}))])

const firstContact = async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const bStore = new InMemorySignalStore()
	const b = new EngineSignalProvider(bStore)
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const first = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(first.kind, 'pkmsg')
	return { a, b, bStore, first }
}

const established = async () => {
	const { a, b, bStore, first } = await firstContact()
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, first.kind, first.body)), 'first')
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, reply.kind, reply.body)), 'reply')
	return { a, b, bStore }
}

// ---- item 407: the engine's 5-byte varint domain -----------------------------------

test('item 407: a field-6 tag re-encoded in 6 bytes is invalid-ciphertext, never a strike', async () => {
	const { b, first } = await firstContact()
	const fields = readFields(first.body.subarray(1))
	const body = rebuild(first.body[0], fields, { 6: { tagBytes: 6 } })
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', body)), 'signal/invalid-ciphertext')
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', first.body)), 'first', 'the genuine envelope still decrypts')
})

test('item 407: a field-6 value re-encoded in 6 bytes is invalid-ciphertext', async () => {
	const { b, first } = await firstContact()
	const fields = readFields(first.body.subarray(1))
	const body = rebuild(first.body[0], fields, { 6: { valueBytes: 6 } })
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', body)), 'signal/invalid-ciphertext')
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', first.body)), 'first')
})

test('item 407: an inner counter re-encoded in 6 bytes is invalid-ciphertext', async () => {
	const { b, first } = await firstContact()
	const fields = readFields(first.body.subarray(1))
	const messageField = fields.find((field) => field.field === 4)
	const inner = messageField.bytes
	const innerFields = readFields(inner.subarray(1, inner.length - 8))
	const innerMac = inner.subarray(inner.length - 8)
	const paddedInner = Uint8Array.from([...rebuild(inner[0], innerFields, { 2: { valueBytes: 6 } }), ...innerMac])
	const body = rebuild(
		first.body[0],
		fields.map((field) => (field.field === 4 ? { ...field, bytes: paddedInner } : field))
	)
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', body)), 'signal/invalid-ciphertext')
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', first.body)), 'first')
})

test('item 407: a ratchet counter re-encoded in 6 bytes is invalid-ciphertext', async () => {
	const { a, b } = await established()
	const second = await a.encryptForPeer(B_PEER, enc.encode('second'))
	assert.equal(second.kind, 'msg')
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', second.body)), 'second')
	const third = await a.encryptForPeer(B_PEER, enc.encode('third'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', third.body)), 'third')
	// Counter 1 is consumed on a known chain: a plain
	// redelivery is a replay. The same counter in a
	// 6-byte encoding leaves the engine's varint
	// domain, so the mirror refuses it as content —
	// the encoding, not the consumption, decides.
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', third.body)),
		'signal/replayed-message',
		'control: the plain redelivery is a replay'
	)
	const span = third.body.subarray(1, third.body.length - 8)
	const mac = third.body.subarray(third.body.length - 8)
	const fields = readFields(span)
	const body = Uint8Array.from([...rebuild(third.body[0], fields, { 2: { valueBytes: 6 } }), ...mac])
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', body)), 'signal/invalid-ciphertext')
})

test('item 407: a complete field-0 tail is skipped like the engine skips it', async () => {
	const { b, first } = await firstContact()
	const body = Uint8Array.from([...first.body, 0x00, 0x2a])
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', body)), 'first')
})

test('item 407: a giant-tag tail cannot override the envelope one-time pre-key id', async () => {
	const { b, bStore, first } = await firstContact()
	const tail = [...encodeVarint(0x100000008n), ...encodeVarint(9999n)]
	const body = Uint8Array.from([...first.body, ...tail])
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'pkmsg', body)), 'signal/invalid-ciphertext')
	assert.equal(await bStore.loadSession(`${A_PEER}.1`), undefined, 'no session was built from the giant-tag tail')
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'pkmsg', first.body)), 'first', 'the one-time pre-key was not consumed')
})

// ---- item 408: zero chain/root key material -------------------------------------------

const groupRig = async () => {
	const aliceStore = new InMemorySignalStore()
	const alice = new EngineSignalProvider(aliceStore)
	const bobStore = new InMemorySignalStore()
	const bob = new EngineSignalProvider(bobStore)
	const signing = engine.curve.generateKeyPair()
	const keyId = 424242
	const chainKey0 = new Uint8Array(32).fill(9)
	const distOf = (chainKey) =>
		enc.encode(
			JSON.stringify({
				v: 1,
				keyId,
				iteration: 0,
				chainKey: Buffer.from(chainKey).toString('base64'),
				signingPublicKey: Buffer.from(signing.pubKey).toString('base64')
			})
		)
	const dist0 = distOf(chainKey0)
	await aliceStore.saveSenderKeyState(`own:${GROUP}`, {
		keyId,
		iteration: 0,
		chainKey: chainKey0,
		signingPublicKey: new Uint8Array(signing.pubKey),
		signingPrivateKey: new Uint8Array(signing.privKey),
		skippedMessageKeys: [],
		distributionMessage: dist0
	})
	await bob.processGroupDistribution(GROUP, B_ID, dist0)
	const bobStateKey = async () => {
		for (const address of ['628222.1', '628222.0', '628222']) {
			const state = await bobStore.loadSenderKeyState(`peer:${GROUP}:${address}`)
			if (state !== undefined) return `peer:${GROUP}:${address}`
		}

		return undefined
	}
	return { alice, aliceStore, bob, bobStore, bobStateKey, distOf }
}

const includesText = (bytes, text) => {
	const needle = enc.encode(text)
	for (let i = 0; i + needle.length <= bytes.length; i++) {
		if (needle.every((v, j) => bytes[i + j] === v)) return true
	}

	return false
}

test('item 408: a distribution with an all-zero chain key is refused', async () => {
	const { bob, distOf } = await groupRig()
	const zeroDist = distOf(new Uint8Array(32))
	assert.equal(
		await codeOf(() => bob.processGroupDistribution(GROUP, B_ID, zeroDist)),
		'signal/invalid-distribution'
	)
})

test('item 408: a stored sender-key state zeroed in the store is corrupt at decrypt', async () => {
	const { alice, bob, bobStore, bobStateKey } = await groupRig()
	const msgs = []
	for (let i = 0; i < 2; i++) {
		msgs.push(await alice.encryptForGroup(GROUP, buildOutgoing({ text: `c15 z${i}` }).protoBytes))
	}

	const first = await attempt(() => bob.decryptFromGroup(GROUP, B_ID, msgs[0]))
	assert.ok(first.ok && includesText(first.value, 'c15 z0'), 'control: the genuine chain decrypts')
	const key = await bobStateKey()
	// Batch 3.0.26 item 22 (HB-974 addendum 59): the save
	// mirror now refuses the zeroed state this test used to
	// plant through saveSenderKeyState, so the corruption is
	// planted at the load boundary instead — a foreign
	// writer's zeroed record, which is the threat model.
	const zeroedStore = wrapStore(bobStore, {
		loadSenderKeyState: async (stateKey) => {
			const loaded = await bobStore.loadSenderKeyState(stateKey)
			if (loaded === undefined || stateKey !== key) return loaded
			const { distributionMessage, ...rest } = loaded
			return { ...rest, chainKey: new Uint8Array(32) }
		}
	})
	const bobZeroed = new EngineSignalProvider(zeroedStore)
	const zeroed = await attempt(() => bobZeroed.decryptFromGroup(GROUP, B_ID, msgs[1]))
	assert.equal(zeroed.code, 'signal/corrupt-sender-key-state')
})

const wrapStore = (inner, overrides = {}) => ({
	loadIdentity: () => inner.loadIdentity(),
	saveIdentity: (v) => inner.saveIdentity(v),
	loadRegistrationId: () => inner.loadRegistrationId(),
	saveRegistrationId: (v) => inner.saveRegistrationId(v),
	loadPreKey: (id) => inner.loadPreKey(id),
	savePreKey: (r) => inner.savePreKey(r),
	removePreKey: (id) => inner.removePreKey(id),
	preKeyIds: () => inner.preKeyIds(),
	loadSignedPreKey: (id) => inner.loadSignedPreKey(id),
	saveSignedPreKey: (r) => inner.saveSignedPreKey(r),
	signedPreKeyIds: () => inner.signedPreKeyIds(),
	loadSession: (a) => inner.loadSession(a),
	saveSession: (a, s) => inner.saveSession(a, s),
	sessionAddresses: () => inner.sessionAddresses(),
	peerIdentityIds: () => inner.peerIdentityIds(),
	loadPeerIdentity: (id) => inner.loadPeerIdentity(id),
	savePeerIdentity: (id, k) => inner.savePeerIdentity(id, k),
	removeSession: (a) => inner.removeSession(a),
	removePeerIdentity: (id) => inner.removePeerIdentity(id),
	loadPreKeyHighWater: () => inner.loadPreKeyHighWater(),
	savePreKeyHighWater: (m) => inner.savePreKeyHighWater(m),
	loadSenderKeyState: (k) => inner.loadSenderKeyState(k),
	saveSenderKeyState: (k, s) => inner.saveSenderKeyState(k, s),
	senderKeyStateKeys: () => inner.senderKeyStateKeys(),
	loadRetiredSenderKeyIds: (k) => inner.loadRetiredSenderKeyIds(k),
	saveRetiredSenderKeyIds: (k, ids) => inner.saveRetiredSenderKeyIds(k, ids),
	loadGroupSenderKeyHolders: (g) => inner.loadGroupSenderKeyHolders(g),
	saveGroupSenderKeyHolders: (g, h) => inner.saveGroupSenderKeyHolders(g, h),
	loadSessionPruneTombstones: (a) => inner.loadSessionPruneTombstones(a),
	saveSessionPruneTombstones: (a, t) => inner.saveSessionPruneTombstones(a, t),
	...overrides
})

const livePair = async () => {
	const inner = new InMemorySignalStore()
	const tamper = { apply: undefined }
	const a = new EngineSignalProvider(
		wrapStore(inner, {
			loadSession: async (address) => {
				const raw = await inner.loadSession(address)
				if (raw === undefined || tamper.apply === undefined) return raw
				return tamper.apply(raw)
			}
		})
	)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const first = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, first.kind, first.body)), 'first')
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, reply.kind, reply.body)), 'reply')
	return { inner, tamper, a, b }
}

const ZERO_B64 = Buffer.alloc(32).toString('base64')

const tamperRecord = (raw, mutate) => {
	const record = JSON.parse(raw)
	const entry = Object.values(record._sessions).find((candidate) => candidate.indexInfo.closed === -1)
	mutate(entry, record)
	return JSON.stringify(record)
}

const zeroRootKey = (entry) => {
	entry.currentRatchet.rootKey = ZERO_B64
}

const zeroReceivingChainKey = (entry) => {
	const lastRemote = entry.currentRatchet.lastRemoteEphemeralKey
	const chain = entry._chains[lastRemote]
	assert.ok(chain !== undefined && chain.chainType === 2, 'the current receiving chain is present')
	chain.chainKey.key = ZERO_B64
}

test('item 408: a zeroed root key is corrupt-session at load and refused at save', async () => {
	const { inner, tamper, a, b } = await livePair()
	const genuine = await inner.loadSession(`${B_PEER}.1`)
	const next = await b.encryptForPeer(A_PEER, enc.encode('next'))
	tamper.apply = (raw) => tamperRecord(raw, zeroRootKey)
	assert.equal(await codeOf(() => a.decryptFromPeer(B_PEER, next.kind, next.body)), 'signal/corrupt-session')
	tamper.apply = undefined
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, next.kind, next.body)), 'next', 'control: the genuine record decrypts')
	const store = new InMemorySignalStore()
	assert.equal(
		await codeOf(() => store.saveSession(`${B_PEER}.1`, tamperRecord(genuine, zeroRootKey))),
		'signal/invalid-record'
	)
})

test('item 408: a zeroed receiving chain key is corrupt-session at load and refused at save', async () => {
	const { inner, tamper, a, b } = await livePair()
	const genuine = await inner.loadSession(`${B_PEER}.1`)
	const next = await b.encryptForPeer(A_PEER, enc.encode('next'))
	tamper.apply = (raw) => tamperRecord(raw, zeroReceivingChainKey)
	assert.equal(await codeOf(() => a.decryptFromPeer(B_PEER, next.kind, next.body)), 'signal/corrupt-session')
	tamper.apply = undefined
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, next.kind, next.body)), 'next')
	const store = new InMemorySignalStore()
	assert.equal(
		await codeOf(() => store.saveSession(`${B_PEER}.1`, tamperRecord(genuine, zeroReceivingChainKey))),
		'signal/invalid-record'
	)
	assert.equal(await codeOf(() => store.saveSession(`${B_PEER}.1`, genuine)), 'NO-THROW', 'control: the genuine record saves')
})
