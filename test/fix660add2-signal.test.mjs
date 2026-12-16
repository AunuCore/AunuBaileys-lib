// HB-660 addendum 2 regressions (fix batch 3.0.3, item 30).
//
// A one-time pre-key removal that fails AFTER a successful pkmsg
// decrypt must not discard the plaintext as signal/decrypt-failed:
// the session is already stored and the message key already consumed,
// so reporting the decrypt as failed loses the message permanently —
// a byte-identical redelivery can never decrypt again (the redelivery
// meets a stored session whose counter-0 key is spent). The removal
// is retried once and a still-failing removal surfaces separately as
// signal/store-failed; the plaintext is returned either way.
//
// Why the fix does NOT make the redelivery itself succeed: the
// session MUST stay stored for the peer's next (ratchet) message to
// decrypt — rolling the record back would wedge the session until a
// fresh pkmsg the peer has no reason to send. The redelivery failure
// disappears as a LOSS because the first delivery now succeeds and
// is committed upstream, so the sender never redelivers; a replay
// after the fix fails exactly like a replay after a healthy pkmsg
// decrypt (protocol-normal duplicate rejection), which the parity
// test below pins.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

const A_ID = '628111'
const B_ID = '628222'
const C_ID = '628333'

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

/**
 * Corrupt the inner message's MAC (last byte of envelope
 * field 4) in place: the envelope and the inner fields stay
 * decodable, so the failure reaches the cryptographic check.
 * Batch 3.0.25 amendment (HB-609 add. 84, item 31): flipping
 * the body's last byte now lands on the field-6 varint and
 * answers signal/invalid-ciphertext at the mirror instead.
 */
const corruptInnerMac = (body) => {
	const corrupted = new Uint8Array(body)
	let index = 1
	const readVarint = () => {
		let value = 0
		let shift = 0
		for (;;) {
			const byte = corrupted[index]
			index += 1
			value += (byte & 0x7f) * 2 ** shift
			if ((byte & 0x80) === 0) {
				return value
			}

			shift += 7
		}
	}
	while (index < corrupted.length) {
		const tag = readVarint()
		const field = Math.floor(tag / 8)
		const wire = tag % 8
		if (wire === 2) {
			const length = readVarint()
			if (field === 4) {
				corrupted[index + length - 1] ^= 0xff
				return corrupted
			}

			index += length
		} else if (wire === 0) {
			readVarint()
		} else {
			throw new Error(`unexpected wire type ${wire}`)
		}
	}

	throw new Error('envelope field 4 not found')
}

/** Pair a -> b from b's bundle; returns the bundle so its pre-key id is known. */
const pairFromBundle = async (a, b, bundle) => {
	await a.processPeerBundle(B_ID, bundle)
	await b.processPeerBundle(A_ID, await bundleFor(a, 600))
}

class FlakyPreKeyStore extends InMemorySignalStore {
	constructor() {
		super()
		this.failRemovePreKeyOnce = false
		this.failRemovePreKeyAlways = false
		this.removePreKeyCalls = 0
	}

	async removePreKey(keyId) {
		this.removePreKeyCalls++
		if (this.failRemovePreKeyAlways) {
			throw new Error('host store removePreKey failed (scripted, always)')
		}
		if (this.failRemovePreKeyOnce) {
			this.failRemovePreKeyOnce = false
			throw new Error('host store removePreKey failed (scripted, once)')
		}
		return super.removePreKey(keyId)
	}
}

const codeOf = (err) => (err && err.code ? String(err.code) : `RAW:${err?.message ?? err}`)

test('HB-660 add.2: a failing one-time pre-key removal after a successful pkmsg decrypt returns the plaintext', async () => {
	const storeB = new FlakyPreKeyStore()
	const storeFailures = []
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider(storeB, { onStoreFailure: (err) => storeFailures.push(err) })
	const bundleB = await bundleFor(b)
	await pairFromBundle(a, b, bundleB)

	const ct = await a.encryptForPeer(B_ID, enc.encode('plaintext that must survive the removal'))
	assert.equal(ct.kind, 'pkmsg')
	storeB.failRemovePreKeyOnce = true
	const plaintext = await b.decryptFromPeer(A_ID, ct.kind, ct.body)
	assert.equal(dec.decode(plaintext), 'plaintext that must survive the removal', 'the won plaintext is returned, not discarded')
	assert.equal(storeFailures.length, 0, 'the retry healed the removal, so nothing is surfaced')
	assert.equal(storeB.removePreKeyCalls, 2, 'the removal was retried once inside the decrypt')
	assert.equal(await storeB.loadPreKey(bundleB.oneTimePreKey.keyId), undefined, 'the pre-key is gone after the successful retry')

	// The session is undamaged: traffic keeps flowing in both directions.
	// (b replies first: a's session keeps its pending pre-key until it
	// receives a message, so an a-side encrypt before the reply is
	// still a pkmsg — the engine's normal handshake, not damage.)
	const reply = await b.encryptForPeer(A_ID, enc.encode('reply'))
	assert.equal(reply.kind, 'msg')
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, reply.kind, reply.body)), 'reply')
	const next = await a.encryptForPeer(B_ID, enc.encode('still alive'))
	assert.equal(next.kind, 'msg')
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, next.kind, next.body)), 'still alive')
	const back = await b.encryptForPeer(A_ID, enc.encode('back at you'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, back.kind, back.body)), 'back at you')

	// A replay of the delivered pkmsg is a duplicate, not a loss: it
	// fails exactly as a replay after a healthy pkmsg decrypt does
	// (counter-0 key spent) — the message itself was already delivered.
	// HB-627 addendum 3 (3.0.10) reclassifies that consumed-key
	// failure as 'signal/replayed-message': it is a replay outcome,
	// not a session failure, so the code (and message) changed here
	// while the rejection itself stands exactly as before.
	await assert.rejects(
		() => b.decryptFromPeer(A_ID, ct.kind, ct.body),
		(err) => err.name === 'SignalError' && err.code === 'signal/replayed-message' && err.message.includes('already consumed')
	)
})

test('HB-660 add.2: a permanently failing pre-key removal still returns the plaintext and surfaces signal/store-failed once', async () => {
	const storeB = new FlakyPreKeyStore()
	storeB.failRemovePreKeyAlways = true
	const storeFailures = []
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider(storeB, { onStoreFailure: (err) => storeFailures.push(err) })
	const bundleB = await bundleFor(b)
	await pairFromBundle(a, b, bundleB)

	const ct = await a.encryptForPeer(B_ID, enc.encode('plaintext that must survive a dead store'))
	assert.equal(ct.kind, 'pkmsg')
	const plaintext = await b.decryptFromPeer(A_ID, ct.kind, ct.body)
	assert.equal(dec.decode(plaintext), 'plaintext that must survive a dead store', 'the won plaintext is returned, not discarded')
	assert.equal(storeFailures.length, 1, 'the still-failing removal was surfaced exactly once (after one retry)')
	assert.equal(storeFailures[0].code, 'signal/store-failed')
	assert.equal(storeFailures[0].name, 'SignalError')

	// The lingering pre-key is harmless, not corrupting: it is still
	// present, and the session underneath it works for later traffic.
	assert.notEqual(await storeB.loadPreKey(bundleB.oneTimePreKey.keyId), undefined, 'the unremoved pre-key lingers, it is not half-deleted')
	const next = await a.encryptForPeer(B_ID, enc.encode('still alive on a dead store'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, next.kind, next.body)), 'still alive on a dead store')

	// A peer holding the stale bundle can still build a session from
	// the lingering pre-key: its pkmsg decrypts (with a second
	// store-failed surfacing), so the key heals on the next re-key.
	const c = new EngineSignalProvider()
	await c.processPeerBundle(B_ID, bundleB)
	const ct2 = await c.encryptForPeer(B_ID, enc.encode('via the lingering pre-key'))
	assert.equal(ct2.kind, 'pkmsg')
	assert.equal(dec.decode(await b.decryptFromPeer(C_ID, ct2.kind, ct2.body)), 'via the lingering pre-key')
	assert.equal(storeFailures.length, 2, 'the second failed removal surfaced once more')
})

test('HB-660 add.2 control: a genuine pkmsg decrypt failure still reports a content failure and never store-failed', async () => {
	const storeB = new FlakyPreKeyStore()
	const storeFailures = []
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider(storeB, { onStoreFailure: (err) => storeFailures.push(err) })
	const bundleB = await bundleFor(b)
	await pairFromBundle(a, b, bundleB)

	const ct = await a.encryptForPeer(B_ID, enc.encode('genuine'))
	assert.equal(ct.kind, 'pkmsg')
	// Corrupt the inner MAC: the envelope still parses, so the
	// failure must reach the cryptographic check, not a guard.
	const corrupted = corruptInnerMac(ct.body)
	// Batch 3.0.25 amendment (HB-609 add. 84, item 31; the
	// HB-609 add. 41 Bad-MAC arm): an inner-MAC failure is a
	// content failure (signal/invalid-ciphertext), never a
	// strike and never a fabricated store failure.
	await assert.rejects(
		() => b.decryptFromPeer(A_ID, ct.kind, corrupted),
		(err) => err.name === 'SignalError' && err.code === 'signal/invalid-ciphertext'
	)
	assert.equal(storeFailures.length, 0, 'no store failure was fabricated for a cryptographic failure')
	assert.equal(storeB.removePreKeyCalls, 0, 'the pre-key was never removed: the decrypt failed before the removal step')
	assert.notEqual(await storeB.loadPreKey(bundleB.oneTimePreKey.keyId), undefined, 'the pre-key survives a failed decrypt')
	// And the genuine message still decrypts afterwards.
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, ct.kind, ct.body)), 'genuine')
})

test('HB-660 add.2: a replayed pkmsg fails identically whether or not the first decrypt hit a removePreKey failure', async () => {
	// Healthy pair.
	const healthyStore = new InMemorySignalStore()
	const a1 = new EngineSignalProvider()
	const b1 = new EngineSignalProvider(healthyStore)
	const bundle1 = await bundleFor(b1)
	await pairFromBundle(a1, b1, bundle1)
	const ct1 = await a1.encryptForPeer(B_ID, enc.encode('healthy replay'))
	assert.equal(dec.decode(await b1.decryptFromPeer(A_ID, ct1.kind, ct1.body)), 'healthy replay')
	let healthyErr
	try {
		await b1.decryptFromPeer(A_ID, ct1.kind, ct1.body)
	} catch (err) {
		healthyErr = err
	}

	// Flaky pair: the first decrypt hits a failing removal.
	const flakyStore = new FlakyPreKeyStore()
	const a2 = new EngineSignalProvider()
	const b2 = new EngineSignalProvider(flakyStore)
	const bundle2 = await bundleFor(b2, 700)
	await pairFromBundle(a2, b2, bundle2)
	const ct2 = await a2.encryptForPeer(B_ID, enc.encode('flaky replay'))
	flakyStore.failRemovePreKeyOnce = true
	assert.equal(dec.decode(await b2.decryptFromPeer(A_ID, ct2.kind, ct2.body)), 'flaky replay')
	let flakyErr
	try {
		await b2.decryptFromPeer(A_ID, ct2.kind, ct2.body)
	} catch (err) {
		flakyErr = err
	}

	// Both replays are the same protocol-normal duplicate rejection:
	// the post-fix state is indistinguishable from the healthy path.
	assert.ok(healthyErr, 'the healthy replay fails')
	assert.ok(flakyErr, 'the flaky replay fails')
	assert.equal(codeOf(flakyErr), codeOf(healthyErr), 'same error code')
	assert.equal(flakyErr.message, healthyErr.message, 'same error message')
})
