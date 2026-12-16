// fix326-b3-silence-zero-material.test.mjs — batch 3.0.26
// B3 item 19 (HB-636 addendum 47): the decrypt pre-check's
// silence domain did not cover all-zero chain/root material,
// so a corrupt record answered invalid-ciphertext (permanent
// ack-drop) for a far-future message while the same record
// answered corrupt-session in-window. Zero material now
// silences the pre-check and the load guard answers.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
const enc = new TextEncoder()
const dec = new TextDecoder()
const ZERO32_B64 = Buffer.alloc(32).toString('base64')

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

const wrapStore = (base, overrides = {}) => ({
	loadIdentity: () => base.loadIdentity(),
	saveIdentity: (id) => base.saveIdentity(id),
	loadRegistrationId: () => base.loadRegistrationId(),
	saveRegistrationId: (id) => base.saveRegistrationId(id),
	loadPreKey: (id) => base.loadPreKey(id),
	savePreKey: (r) => base.savePreKey(r),
	removePreKey: (id) => base.removePreKey(id),
	preKeyIds: () => base.preKeyIds(),
	loadSignedPreKey: (id) => base.loadSignedPreKey(id),
	saveSignedPreKey: (r) => base.saveSignedPreKey(r),
	signedPreKeyIds: () => base.signedPreKeyIds(),
	loadPreKeyHighWater: () => base.loadPreKeyHighWater(),
	savePreKeyHighWater: (m) => base.savePreKeyHighWater(m),
	loadSession: (a) => base.loadSession(a),
	saveSession: (a, s) => base.saveSession(a, s),
	removeSession: (a) => base.removeSession(a),
	sessionAddresses: () => base.sessionAddresses(),
	loadPeerIdentity: (i) => base.loadPeerIdentity(i),
	savePeerIdentity: (i, k) => base.savePeerIdentity(i, k),
	removePeerIdentity: (i) => base.removePeerIdentity(i),
	peerIdentityIds: () => base.peerIdentityIds(),
	loadRetiredSenderKeyIds: (k) => base.loadRetiredSenderKeyIds(k),
	saveRetiredSenderKeyIds: (k, ids) => base.saveRetiredSenderKeyIds(k, ids),
	loadSenderKeyState: (k) => base.loadSenderKeyState(k),
	saveSenderKeyState: (k, s) => base.saveSenderKeyState(k, s),
	loadGroupSenderKeyHolders: (g) => base.loadGroupSenderKeyHolders(g),
	saveGroupSenderKeyHolders: (g, h) => base.saveGroupSenderKeyHolders(g, h),
	loadSessionPruneTombstones: (a) => base.loadSessionPruneTombstones(a),
	saveSessionPruneTombstones: (a, t) => base.saveSessionPruneTombstones(a, t),
	...overrides
})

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

const craftFarBody = (body, counter) => {
	const end = body.length - 8
	let ephemeral
	let ciphertext
	let at = 1
	while (at < end) {
		const tag = readVarint(body, at)
		const field = Number(tag.value >> 3n)
		const wire = Number(tag.value & 7n)
		at = tag.next
		if (wire === 0) {
			at = readVarint(body, at).next
		} else if (wire === 2) {
			const length = readVarint(body, at)
			const size = Number(length.value)
			const bytes = body.subarray(length.next, length.next + size)
			if (field === 1) ephemeral = bytes
			if (field === 4) ciphertext = bytes
			at = length.next + size
		} else {
			throw new Error(`unexpected wire type ${wire}`)
		}
	}
	assert.ok(ephemeral && ciphertext)
	const out = [body[0]]
	out.push(0x0a, ...writeVarint(ephemeral.length), ...ephemeral)
	out.push(0x10, ...writeVarint(counter))
	out.push(0x22, ...writeVarint(ciphertext.length), ...ciphertext)
	out.push(...body.subarray(end))
	return new Uint8Array(out)
}

const openEntryOf = (record) => {
	const open = Object.values(record._sessions).find((entry) => entry.indexInfo.closed === -1)
	assert.ok(open)
	return open
}

const currentChainOf = (record) => {
	const open = openEntryOf(record)
	const chain = open._chains[open.currentRatchet.lastRemoteEphemeralKey]
	assert.ok(chain)
	assert.equal(chain.chainType, 2)
	return chain
}

const rig = async (mutate) => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const bBase = new InMemorySignalStore()
	let planted
	const bStore = wrapStore(bBase, {
		loadSession: async (address) => (planted !== undefined ? planted : bBase.loadSession(address))
	})
	const b = new EngineSignalProvider(bStore)
	await a.processPeerBundle(B_PEER, await bundleFor(b))
	await b.processPeerBundle(A_PEER, await bundleFor(a, 600))
	const m0 = await a.encryptForPeer(B_PEER, enc.encode('m0'))
	await b.decryptFromPeer(A_PEER, m0.kind, m0.body)
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	await a.decryptFromPeer(B_PEER, reply.kind, reply.body)
	const m1 = await a.encryptForPeer(B_PEER, enc.encode('m1'))
	const m2 = await a.encryptForPeer(B_PEER, enc.encode('m2'))
	const m3 = await a.encryptForPeer(B_PEER, enc.encode('m3'))
	assert.equal(m3.kind, 'msg')
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m3.body)), 'm3')
	const genuine = await bBase.loadSession(`${A_PEER}.1`)
	assert.ok(genuine)
	const record = JSON.parse(genuine)
	assert.equal(currentChainOf(record).chainKey.counter, 2)
	if (mutate !== undefined) {
		mutate(record)
		planted = JSON.stringify(record)
	}
	return { a, b, m1, m2, m3 }
}

test('item 19 control: a healthy record still answers invalid-ciphertext far-future', async () => {
	const { b, m3 } = await rig()
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', craftFarBody(m3.body, 3002))), 'signal/invalid-ciphertext')
})

test('item 19: an all-zero chain key silences the pre-check', async () => {
	const { b, m1, m3 } = await rig((record) => {
		currentChainOf(record).chainKey.key = ZERO32_B64
	})
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', craftFarBody(m3.body, 3002))),
		'signal/corrupt-session',
		'far-future takes the load guard verdict, not the ack-drop'
	)
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', m1.body)), 'signal/corrupt-session')
})

test('item 19: an all-zero root key silences the pre-check', async () => {
	const { b, m1, m3 } = await rig((record) => {
		openEntryOf(record).currentRatchet.rootKey = ZERO32_B64
	})
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', craftFarBody(m3.body, 3002))), 'signal/corrupt-session')
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', m1.body)), 'signal/corrupt-session')
})
