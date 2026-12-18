// fix325-e2-precheck-slot-domain.test.mjs — batch 3.0.25
// group E2 regression (item 261):
// - HB-636 addendum 45: the decrypt pre-check's
//   chainDomainValid covered the chain counter and material
//   (addendum 42) but not the skipped-key slot domain the
//   load guard refuses as corrupt-session — a slot value
//   that is not canonical base64 of 32 bytes, a slot key
//   that is not a canonical decimal strictly behind the
//   chain counter (addenda 20/30), or more than 2,000 slots.
//   A record with one damaged slot still fed the pre-check's
//   throwing verdicts, answering signal/invalid-ciphertext
//   (a permanent ack-drop) for a record the load guard
//   names signal/corrupt-session. Any slot violation now
//   silences the whole pre-check, like addenda 32/42.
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

// Rebuild a ratchet body with a far-future counter: field 1
// (ephemeral key) and field 4 (ciphertext) ride over from
// the genuine body, field 2 carries the crafted counter.
// The trailing MAC bytes are kept verbatim — the verdicts
// under test all land before any MAC check.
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

const receivingChainOf = (record) => {
	const open = Object.values(record._sessions).find((entry) => entry.indexInfo.closed === -1)
	assert.ok(open, 'the genuine record holds an open entry')
	// The entry also retains the spent receiving chain of
	// the first exchange; the live one is the chain holding
	// the buffered skipped slots.
	const chain = Object.values(open._chains).find(
		(candidate) => candidate.chainType === 2 && Object.keys(candidate.messageKeys).length > 0
	)
	assert.ok(chain, 'the open entry holds a receiving chain with buffered slots')
	return chain
}

// Establish a session whose receiving chain buffers skipped
// slots 0 and 1 at counter 2, then plant a mutated copy of
// the stored record for the decrypt under test.
const slotRig = async (mutate) => {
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
	// Decrypting m3 first buffers slots 0 and 1 at counter 2.
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m3.body)), 'm3')
	const genuine = await bBase.loadSession(`${A_PEER}.0`)
	assert.ok(genuine)
	const record = JSON.parse(genuine)
	const chain = receivingChainOf(record)
	assert.equal(chain.chainKey.counter, 2, 'the receiving chain sits at counter 2')
	assert.deepEqual(Object.keys(chain.messageKeys).sort(), ['0', '1'], 'slots 0 and 1 are buffered')
	if (mutate !== undefined) {
		mutate(record, chain)
		planted = JSON.stringify(record)
	}
	return { a, b, m1, m2, m3 }
}

test('HB-636 addendum 45 (fix325-e2-precheck-slot-domain) (control): a healthy record still answers invalid-ciphertext for a far-future counter', async () => {
	const { b, m3 } = await slotRig()
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', craftFarBody(m3.body, 3002))),
		'signal/invalid-ciphertext',
		'the far-future verdict stands on a record the load guard accepts'
	)
})

test('HB-636 addendum 45 (fix325-e2-precheck-slot-domain): a damaged slot value silences the pre-check and the load guard answers corrupt-session', async () => {
	const { b, m3 } = await slotRig((record, chain) => {
		chain.messageKeys['0'] = 'AA=='
	})
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', craftFarBody(m3.body, 3002))),
		'signal/corrupt-session',
		'pre-fix the pre-check answered invalid-ciphertext from a record the load guard refuses'
	)
})

test('HB-636 addendum 45 (fix325-e2-precheck-slot-domain) (control): the same damaged slot answers corrupt-session for an in-window message', async () => {
	const { b, m1 } = await slotRig((record, chain) => {
		chain.messageKeys['0'] = 'AA=='
	})
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', m1.body)),
		'signal/corrupt-session',
		'the load guard verdict the far-future case must match'
	)
})

test('HB-636 addendum 45 (fix325-e2-precheck-slot-domain): a slot at the chain counter silences the pre-check', async () => {
	const { b, m3 } = await slotRig((record, chain) => {
		chain.messageKeys['2'] = chain.messageKeys['0']
		delete chain.messageKeys['0']
	})
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', craftFarBody(m3.body, 3002))),
		'signal/corrupt-session',
		'a slot == counter is the addendum 30 replay hole the load guard refuses'
	)
})

test('HB-636 addendum 45 (fix325-e2-precheck-slot-domain): a non-canonical slot key silences the pre-check', async () => {
	const { b, m3 } = await slotRig((record, chain) => {
		chain.messageKeys['01'] = chain.messageKeys['1']
		delete chain.messageKeys['1']
	})
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', craftFarBody(m3.body, 3002))),
		'signal/corrupt-session',
		'a leading-zero slot key names a slot no lookup can reach'
	)
})

test('HB-636 addendum 45 (fix325-e2-precheck-slot-domain): a non-numeric slot key silences the pre-check', async () => {
	const { b, m3 } = await slotRig((record, chain) => {
		chain.messageKeys['bogus'] = chain.messageKeys['1']
		delete chain.messageKeys['1']
	})
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', craftFarBody(m3.body, 3002))),
		'signal/corrupt-session',
		'a slot key outside the decimal domain is load-guard corruption'
	)
})

test('HB-636 addendum 45 (fix325-e2-precheck-slot-domain): a slot count past the load budget silences the pre-check', async () => {
	const { b, m3 } = await slotRig((record, chain) => {
		const value = chain.messageKeys['0']
		chain.chainKey.counter = 5000
		chain.messageKeys = {}
		for (let i = 0; i <= 2000; i++) chain.messageKeys[String(i)] = value
	})
	assert.equal(
		await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', craftFarBody(m3.body, 8000))),
		'signal/corrupt-session',
		'2,001 slots pass the load budget of 2,000 the pre-check must mirror'
	)
})

test('HB-636 addendum 45 (fix325-e2-precheck-slot-domain) (control): a healthy record still decrypts its buffered slots', async () => {
	const { b, m1, m2 } = await slotRig()
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m1.body)), 'm1')
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, 'msg', m2.body)), 'm2')
})
