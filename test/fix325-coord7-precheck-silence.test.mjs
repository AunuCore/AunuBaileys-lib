// fix325-coord7-precheck-silence.test.mjs — batch 3.0.25
// group COORD7 regression (item 340):
// - HB-636 addendum 46: the decrypt pre-check's silence
//   domain (addenda 32/42/45) still missed three shapes
//   the load guard refuses as corrupt-session, so the
//   verdict depended on the message shape instead of the
//   record state and the corrupt-session reset recovery
//   never fired: (W1) an entry registrationId outside
//   [1, MAX] with a far-future message, (W2) an open
//   entry whose current receiving chain holds no key
//   material with a new-chain (J2) message, (W3) a
//   baseKeyType outside {1, 2} with a far-future message.
//   Each now silences the whole pre-check, like the
//   earlier addenda, and the load guard answers.
// Fully offline.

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

// Rebuild a ratchet body with a far-future counter (the
// fix325-e2 helper): field 1 and field 4 ride over from
// the genuine body, field 2 carries the crafted counter.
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
	assert.ok(ephemeral && ciphertext, 'the genuine body carries an ephemeral key and ciphertext')
	const out = [body[0]]
	out.push(0x0a, ...writeVarint(ephemeral.length), ...ephemeral)
	out.push(0x10, ...writeVarint(counter))
	out.push(0x22, ...writeVarint(ciphertext.length), ...ciphertext)
	out.push(...body.subarray(end))
	return new Uint8Array(out)
}

const openEntryOf = (record) => {
	const open = Object.values(record._sessions).find((entry) => entry.indexInfo.closed === -1)
	assert.ok(open, 'the genuine record holds an open entry')
	return open
}

const currentChainOf = (record) => {
	const open = openEntryOf(record)
	const chain = open._chains[open.currentRatchet.lastRemoteEphemeralKey]
	assert.ok(chain, 'the open entry holds its current receiving chain')
	assert.equal(chain.chainType, 2)
	return chain
}

// Establish a session at receiving counter 2 with slots
// 0 and 1 buffered (the fix325-e2 rig), plus a J2
// message: A ratchet-steps once more after B's second
// reply, so m4 opens a chain B holds no chain for yet
// and its previousCounter names B's current chain.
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
	const reply2 = await b.encryptForPeer(A_PEER, enc.encode('reply2'))
	await a.decryptFromPeer(B_PEER, reply2.kind, reply2.body)
	const m4 = await a.encryptForPeer(B_PEER, enc.encode('m4'))
	assert.equal(m4.kind, 'msg')
	const genuine = await bBase.loadSession(`${A_PEER}.0`)
	assert.ok(genuine)
	const record = JSON.parse(genuine)
	const chain = currentChainOf(record)
	assert.equal(chain.chainKey.counter, 2, 'the current receiving chain sits at counter 2')
	if (mutate !== undefined) {
		mutate(record)
		planted = JSON.stringify(record)
	}
	return { a, b, m1, m2, m3, m4 }
}

test('HB-636 addendum 46 (fix325-coord7-precheck-silence) (control): a healthy record still decrypts the J2 message and answers invalid-ciphertext far-future', async () => {
	const { b, m3, m4 } = await rig()
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m4.body)), 'm4')
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', craftFarBody(m3.body, 3002))),
		'signal/invalid-ciphertext',
		'the far-future verdict stands on a record the load guard accepts'
	)
})

test('HB-636 addendum 46 (fix325-coord7-precheck-silence) W1: a registrationId past the domain silences the pre-check', async () => {
	const { b, m3 } = await rig((record) => {
		openEntryOf(record).registrationId = 20000
	})
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', craftFarBody(m3.body, 3002))),
		'signal/corrupt-session',
		'pre-fix the pre-check answered invalid-ciphertext from a record the load guard refuses'
	)
})

test('HB-636 addendum 46 (fix325-coord7-precheck-silence) W1 (control): the same record answers corrupt-session in-window', async () => {
	const { b, m1 } = await rig((record) => {
		openEntryOf(record).registrationId = 20000
	})
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', m1.body)),
		'signal/corrupt-session',
		'the load guard verdict the far-future case must match'
	)
})

test('HB-636 addendum 46 (fix325-coord7-precheck-silence) W3: a baseKeyType outside {1, 2} silences the pre-check', async () => {
	const { b, m3 } = await rig((record) => {
		openEntryOf(record).indexInfo.baseKeyType = 3
	})
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', craftFarBody(m3.body, 3002))),
		'signal/corrupt-session',
		'pre-fix the pre-check answered invalid-ciphertext from a record the load guard refuses'
	)
})

test('HB-636 addendum 46 (fix325-coord7-precheck-silence) W2: absent current-chain material silences the pre-check for a J2 message', async () => {
	const { b, m4 } = await rig((record) => {
		delete currentChainOf(record).chainKey.key
	})
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', m4.body)),
		'signal/corrupt-session',
		'pre-fix the J2 facet answered invalid-ciphertext from a record the load guard refuses'
	)
})

test('HB-636 addendum 46 (fix325-coord7-precheck-silence) W2 (control): the same record answers corrupt-session in-window', async () => {
	const { b, m1 } = await rig((record) => {
		delete currentChainOf(record).chainKey.key
	})
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', m1.body)),
		'signal/corrupt-session',
		'the load guard verdict the J2 case must match'
	)
})

test('HB-636 addendum 46 (fix325-coord7-precheck-silence) W2: current-chain material spelled false silences the pre-check far-future', async () => {
	const { b, m3 } = await rig((record) => {
		currentChainOf(record).chainKey.key = false
	})
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', craftFarBody(m3.body, 3002))),
		'signal/corrupt-session',
		'a key=false current chain is the addendum 39 shape the load guard refuses'
	)
})

test('HB-636 addendum 46 (fix325-coord7-precheck-silence) W2: a missing current receiving chain silences the pre-check far-future', async () => {
	const { b, m3 } = await rig((record) => {
		const open = openEntryOf(record)
		delete open._chains[open.currentRatchet.lastRemoteEphemeralKey]
	})
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', craftFarBody(m3.body, 3002))),
		'signal/corrupt-session',
		'an open entry with no chain for its last remote key is load-guard corruption'
	)
})
