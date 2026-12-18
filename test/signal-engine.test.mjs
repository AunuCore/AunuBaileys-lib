// Engine-backed SignalProvider tests: fully offline, two provider
// instances (A and B) with separate stores, plus negative paths and
// pluggable-store proofs.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	EngineSignalProvider,
	InMemorySignalStore,
	parsePeerId
} from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

const A_ID = '628111'
const B_ID = '628222'
const C_ID = '628333'
const GROUP = '120363001@g.us'

const isSignalError = (err) => err.name === 'SignalError' && typeof err.code === 'string' && err.code.startsWith('signal/')

/** Builds a peer bundle for `provider` exactly as a remote peer would publish it. */
const bundleFor = async (provider, preKeyStart = 1) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: {
			keyId: signed.keyId,
			publicKey: signed.keyPair.publicKey,
			signature: signed.signature
		},
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

/** A and B with established 1:1 sessions in both directions. */
const pairedPeers = async () => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 100))
	return { a, b }
}

test('identity and registration id are stable per provider and distinct across providers', async () => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	const first = await a.identityKeyPair()
	const second = await a.identityKeyPair()
	assert.deepEqual(second.publicKey, first.publicKey)
	assert.deepEqual(second.privateKey, first.privateKey)
	assert.equal(first.publicKey.byteLength, 33)
	assert.equal(first.privateKey.byteLength, 32)
	const regA = await a.registrationId()
	assert.equal(await a.registrationId(), regA)
	assert.ok(Number.isInteger(regA) && regA >= 0 && regA <= 0x3fff)
	const other = await b.identityKeyPair()
	assert.notDeepEqual(other.publicKey, first.publicKey)
})

test('pre-keys: sequential ids from startId; signed pre-key carries a 64-byte signature', async () => {
	const provider = new EngineSignalProvider()
	const records = await provider.generatePreKeys(10, 5)
	assert.equal(records.length, 5)
	assert.deepEqual(
		records.map((r) => r.keyId),
		[10, 11, 12, 13, 14]
	)
	for (const record of records) {
		assert.equal(record.keyPair.publicKey.byteLength, 33)
		assert.equal(record.keyPair.privateKey.byteLength, 32)
	}
	const signed = await provider.generateSignedPreKey(7)
	assert.equal(signed.keyId, 7)
	assert.equal(signed.signature.byteLength, 64)
	assert.ok(signed.signature.some((byte) => byte !== 0))
	await assert.rejects(() => provider.generatePreKeys(-1, 1), isSignalError)
	await assert.rejects(() => provider.generatePreKeys(1, 0), isSignalError)
	await assert.rejects(() => provider.generatePreKeys(1.5, 1), isSignalError)
})

test('peerId format: name with optional device suffix, strictly validated', () => {
	assert.deepEqual(parsePeerId('628123'), { name: '628123', deviceId: 0, address: '628123.0' })
	assert.deepEqual(parsePeerId('628123.2'), { name: '628123', deviceId: 2, address: '628123.2' })
	for (const bad of ['', '628 123', '628123.', '628123.256', '628123.1.2', '.2', 'a b', 42, null]) {
		assert.throws(() => parsePeerId(bad), isSignalError)
	}
})

test('1:1 round trip both directions; first message is pkmsg, follow-up is msg', async () => {
	const { a, b } = await pairedPeers()
	const first = await a.encryptForPeer(B_ID, enc.encode('halo B, pertama'))
	assert.equal(first.kind, 'pkmsg')
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, first.kind, first.body)), 'halo B, pertama')

	const reply = await b.encryptForPeer(A_ID, enc.encode('halo A, balasan'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, reply.kind, reply.body)), 'halo A, balasan')

	const second = await a.encryptForPeer(B_ID, enc.encode('halo B, kedua'))
	assert.equal(second.kind, 'msg')
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, second.kind, second.body)), 'halo B, kedua')
})

test('1:1 round trip also works when the peer is addressed with a device suffix', async () => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	await a.processPeerBundle(`${B_ID}.2`, await bundleFor(b))
	const message = await a.encryptForPeer(`${B_ID}.2`, enc.encode('ke perangkat 2'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, message.kind, message.body)), 'ke perangkat 2')
})

test('negative: corrupt body, session-less third party, malformed bundle, bad peerId, skmsg on 1:1 path', async () => {
	const { a, b } = await pairedPeers()
	const message = await a.encryptForPeer(B_ID, enc.encode('rahasia'))

	const corrupt = new Uint8Array(message.body)
	corrupt[10] = (corrupt[10] ?? 0) ^ 0xff
	await assert.rejects(() => b.decryptFromPeer(A_ID, message.kind, corrupt), isSignalError)
	// HB-609 addendum 14: a msg body whose version byte is
	// incompatible (0x09: current 0, minimum 9) is refused by the
	// pre-decrypt mirror as 'signal/invalid-ciphertext', symmetric
	// with the pkmsg branch — it no longer lands as the escalation
	// strike 'signal/decrypt-failed'.
	await assert.rejects(
		() => b.decryptFromPeer(A_ID, 'msg', new Uint8Array(24).fill(9)),
		(err) => isSignalError(err) && err.code === 'signal/invalid-ciphertext'
	)

	const stranger = new EngineSignalProvider()
	await stranger.generateSignedPreKey(1)
	await assert.rejects(() => stranger.decryptFromPeer(A_ID, message.kind, message.body), isSignalError)

	const goodBundle = await bundleFor(b, 500)
	const missingSigned = { ...goodBundle }
	delete missingSigned.signedPreKey
	await assert.rejects(
		() => a.processPeerBundle(C_ID, missingSigned),
		(err) => isSignalError(err) && err.code === 'signal/invalid-bundle'
	)
	await assert.rejects(
		() => a.processPeerBundle(C_ID, { ...goodBundle, registrationId: 99999 }),
		(err) => isSignalError(err) && err.code === 'signal/invalid-bundle'
	)
	await assert.rejects(
		() => a.processPeerBundle(C_ID, { ...goodBundle, identityKey: new Uint8Array(32) }),
		(err) => isSignalError(err) && err.code === 'signal/invalid-bundle'
	)

	await assert.rejects(() => a.encryptForPeer('bukan alamat!', enc.encode('x')), (err) => isSignalError(err) && err.code === 'signal/invalid-peer-id')
	await assert.rejects(
		() => b.decryptFromPeer(A_ID, 'skmsg', message.body),
		(err) => isSignalError(err) && err.code === 'signal/unsupported-kind'
	)
})

test('group: distribution then encrypted round trip in both directions', async () => {
	const { a, b } = await pairedPeers()
	const distA = await a.createGroupSession(GROUP)
	assert.ok(distA.distributionMessage.byteLength > 0)
	await b.processGroupDistribution(GROUP, A_ID, distA.distributionMessage)

	const g1 = await a.encryptForGroup(GROUP, enc.encode('halo grup dari A'))
	assert.equal(dec.decode(await b.decryptFromGroup(GROUP, A_ID, g1)), 'halo grup dari A')
	const g2 = await a.encryptForGroup(GROUP, enc.encode('pesan grup kedua dari A'))
	assert.equal(dec.decode(await b.decryptFromGroup(GROUP, A_ID, g2)), 'pesan grup kedua dari A')

	const distB = await b.createGroupSession(GROUP)
	await a.processGroupDistribution(GROUP, B_ID, distB.distributionMessage)
	const g3 = await b.encryptForGroup(GROUP, enc.encode('halo grup dari B'))
	assert.equal(dec.decode(await a.decryptFromGroup(GROUP, B_ID, g3)), 'halo grup dari B')
})

test('group distribution: same key id with a different signing key is rejected; stale iterations are rejected; rotation is accepted (HB-517)', async () => {
	const { a, b } = await pairedPeers()
	const distA = await a.createGroupSession(GROUP)
	await b.processGroupDistribution(GROUP, A_ID, distA.distributionMessage)
	// Re-delivery of the identical distribution is accepted.
	await b.processGroupDistribution(GROUP, A_ID, distA.distributionMessage)

	// Advance B's chain past iteration 0 by decrypting one message.
	const g1 = await a.encryptForGroup(GROUP, enc.encode('satu'))
	assert.equal(dec.decode(await b.decryptFromGroup(GROUP, A_ID, g1)), 'satu')

	const parsed = JSON.parse(dec.decode(distA.distributionMessage))
	const encodeDistribution = (obj) => enc.encode(JSON.stringify(obj))
	// Same key id and signer, but iteration 0 after B already consumed
	// it: a rollback.
	const stale = { ...parsed, iteration: 0 }
	await assert.rejects(
		() => b.processGroupDistribution(GROUP, A_ID, encodeDistribution(stale)),
		(err) => isSignalError(err) && err.code === 'signal/distribution-stale'
	)
	// Same key id, forged signing key (B's own identity key, a valid
	// 33-byte prefixed public key that is not A's signing key) AND a
	// chain key that cannot step onto the stored chain: the forgery
	// verdict stands.
	const forgedInconsistent = {
		...parsed,
		signingPublicKey: Buffer.from((await b.identityKeyPair()).publicKey).toString('base64'),
		chainKey: Buffer.from(new Uint8Array(32).fill(0x5a)).toString('base64')
	}
	await assert.rejects(
		() => b.processGroupDistribution(GROUP, A_ID, encodeDistribution(forgedInconsistent)),
		(err) => isSignalError(err) && err.code === 'signal/distribution-mismatch'
	)
	// HB-609 add. 117 (3.0.28): the same signing-key divergence with
	// the genuine chain key is chain-consistent — the stored signing
	// key is judged the diverged field and heals from the
	// re-distribution, keeping the stored chain position (the
	// genuine traffic below still decrypts after rotation).
	const forgedConsistent = {
		...parsed,
		signingPublicKey: Buffer.from((await b.identityKeyPair()).publicKey).toString('base64')
	}
	await b.processGroupDistribution(GROUP, A_ID, encodeDistribution(forgedConsistent))
	// A rotation — a fresh provider with a fresh key id — is accepted,
	// and messages under the new chain decrypt.
	const a2 = new EngineSignalProvider()
	const distA2 = await a2.createGroupSession(GROUP)
	assert.notEqual(JSON.parse(dec.decode(distA2.distributionMessage)).keyId, parsed.keyId)
	await b.processGroupDistribution(GROUP, A_ID, distA2.distributionMessage)
	const g2 = await a2.encryptForGroup(GROUP, enc.encode('sesudah rotasi'))
	assert.equal(dec.decode(await b.decryptFromGroup(GROUP, A_ID, g2)), 'sesudah rotasi')
})

test('group negatives: decrypt before distribution, encrypt before create, garbage distribution', async () => {
	const { a, b } = await pairedPeers()
	const distA = await a.createGroupSession(GROUP)
	const g1 = await a.encryptForGroup(GROUP, enc.encode('untuk grup'))

	await assert.rejects(
		() => b.decryptFromGroup(GROUP, A_ID, g1),
		(err) => isSignalError(err) && err.code === 'signal/no-sender-key'
	)
	await assert.rejects(
		() => b.encryptForGroup('120363002@g.us', enc.encode('x')),
		(err) => isSignalError(err) && err.code === 'signal/no-sender-key'
	)
	await assert.rejects(
		() => b.processGroupDistribution(GROUP, A_ID, enc.encode('{"v":9}')),
		(err) => isSignalError(err) && err.code === 'signal/invalid-distribution'
	)
	await assert.rejects(() => b.processGroupDistribution(GROUP, A_ID, new Uint8Array(0)), isSignalError)
	void distA
})

test('pluggable store: a custom store really receives session saves', async () => {
	class CountingStore extends InMemorySignalStore {
		constructor() {
			super()
			this.sessionSaves = 0
			this.senderKeySaves = 0
		}
		async saveSession(address, serialized) {
			this.sessionSaves += 1
			return super.saveSession(address, serialized)
		}
		async saveSenderKeyState(stateKey, state) {
			this.senderKeySaves += 1
			return super.saveSenderKeyState(stateKey, state)
		}
	}
	const storeA = new CountingStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider()
	await a.processPeerBundle(B_ID, await bundleFor(b))
	const message = await a.encryptForPeer(B_ID, enc.encode('lewat store kustom'))
	assert.ok(storeA.sessionSaves > 0, `expected session saves through the custom store, got ${storeA.sessionSaves}`)
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, message.kind, message.body)), 'lewat store kustom')
	await a.createGroupSession(GROUP)
	assert.ok(storeA.senderKeySaves > 0)
})

test('shared store: a second provider over the same store continues the conversation', async () => {
	const shared = new InMemorySignalStore()
	const a1 = new EngineSignalProvider(shared)
	const b = new EngineSignalProvider()
	await a1.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a1, 100))
	const first = await a1.encryptForPeer(B_ID, enc.encode('dari A pertama'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, first.kind, first.body)), 'dari A pertama')

	// New provider instance, same store: identity and session carry over.
	const a2 = new EngineSignalProvider(shared)
	assert.deepEqual((await a2.identityKeyPair()).publicKey, (await a1.identityKeyPair()).publicKey)
	const reply = await b.encryptForPeer(A_ID, enc.encode('balasan untuk A'))
	assert.equal(dec.decode(await a2.decryptFromPeer(B_ID, reply.kind, reply.body)), 'balasan untuk A')
	const followUp = await a2.encryptForPeer(B_ID, enc.encode('lanjutan dari A kedua'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, followUp.kind, followUp.body)), 'lanjutan dari A kedua')
})
