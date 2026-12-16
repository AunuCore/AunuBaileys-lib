// HB-660 addendum 3 regressions (fix batch 3.0.3, item 31).
//
// A session-record write that fails INSIDE the engine's atomic pkmsg
// decrypt must not be misreported as signal/decrypt-failed: the
// session is never stored and the one-time pre-key is intact, so a
// byte-identical redelivery rebuilds the session from the pre-key and
// recovers — the only harm is the report, which counts a store flake
// as a decrypt failure and can escalate (and reset) a healthy
// session. The write is retried once and a still-failing one surfaces
// separately as signal/store-failed; the plaintext is returned
// either way and nothing counts as a decrypt failure.
//
// The capture has one coupling the fix must respect: swallowing the
// store failure lets the engine proceed to removePreKey, which would
// delete the only way back while the session is still unstored —
// turning a recoverable misreport into the permanent loss of
// addendum 2. So while the store is failing the removal is DEFERRED
// by the view, and only retried once the session is durably stored;
// if the store never recovers the key stays, and the redelivery
// rebuilds from it (test 2).

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const enc = new TextEncoder()
const dec = new TextDecoder()

const A_ID = '628111'
const B_ID = '628222'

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

class FlakySessionStore extends InMemorySignalStore {
	constructor() {
		super()
		this.failSaveSessionOnce = false
		this.failSaveSessionAlways = false
		this.saveSessionCalls = 0
	}

	async saveSession(address, serialized) {
		this.saveSessionCalls++
		if (this.failSaveSessionAlways) {
			throw new Error('host store saveSession failed (scripted, always)')
		}
		if (this.failSaveSessionOnce) {
			this.failSaveSessionOnce = false
			throw new Error('host store saveSession failed (scripted, once)')
		}
		return super.saveSession(address, serialized)
	}
}

const codeOf = (err) => (err && err.code ? String(err.code) : `RAW:${err?.message ?? err}`)

test('HB-660 add.3: a session store that fails once inside a pkmsg decrypt still returns the plaintext and heals on retry', async () => {
	const storeB = new FlakySessionStore()
	const storeFailures = []
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider(storeB, { onStoreFailure: (err) => storeFailures.push(err) })
	const bundleB = await bundleFor(b)
	await pairFromBundle(a, b, bundleB)

	const ct = await a.encryptForPeer(B_ID, enc.encode('plaintext that must survive the store'))
	assert.equal(ct.kind, 'pkmsg')
	storeB.failSaveSessionOnce = true
	const callsBefore = storeB.saveSessionCalls
	const plaintext = await b.decryptFromPeer(A_ID, ct.kind, ct.body)
	assert.equal(dec.decode(plaintext), 'plaintext that must survive the store', 'the won plaintext is returned, not discarded')
	assert.equal(storeFailures.length, 0, 'the retry healed the store, so nothing is surfaced')
	assert.equal(storeB.saveSessionCalls - callsBefore, 2, 'one failed write inside the engine plus one provider retry')
	assert.equal(await storeB.loadPreKey(bundleB.oneTimePreKey.keyId), undefined, 'the deferred removal ran once the session was stored')

	// The session is undamaged: traffic keeps flowing in both directions.
	const reply = await b.encryptForPeer(A_ID, enc.encode('reply'))
	assert.equal(reply.kind, 'msg')
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, reply.kind, reply.body)), 'reply')
	const next = await a.encryptForPeer(B_ID, enc.encode('still alive'))
	assert.equal(next.kind, 'msg')
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, next.kind, next.body)), 'still alive')
})

test('HB-660 add.3: a permanently failing session store still returns the plaintext, surfaces signal/store-failed once, and the redelivery recovers', async () => {
	const storeB = new FlakySessionStore()
	const storeFailures = []
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider(storeB, { onStoreFailure: (err) => storeFailures.push(err) })
	const bundleB = await bundleFor(b)
	await pairFromBundle(a, b, bundleB)

	const ct = await a.encryptForPeer(B_ID, enc.encode('plaintext that must survive a dead store'))
	assert.equal(ct.kind, 'pkmsg')
	// Arm only now: pairing itself stores a session (initOutgoing),
	// so failing the store earlier would break the setup, not the
	// decrypt under test.
	storeB.failSaveSessionAlways = true
	const callsBefore = storeB.saveSessionCalls
	const plaintext = await b.decryptFromPeer(A_ID, ct.kind, ct.body)
	assert.equal(dec.decode(plaintext), 'plaintext that must survive a dead store', 'the won plaintext is returned, not discarded')
	assert.equal(storeFailures.length, 1, 'the still-failing store was surfaced exactly once (after one retry)')
	assert.equal(storeFailures[0].code, 'signal/store-failed')
	assert.equal(storeFailures[0].name, 'SignalError')
	assert.equal(storeB.saveSessionCalls - callsBefore, 2, 'one failed write inside the engine plus one failed provider retry')

	// The pre-key is intact — the removal was deferred, not run — so
	// the session was never stored and a byte-identical redelivery
	// rebuilds it from the pre-key and recovers.
	assert.notEqual(await storeB.loadPreKey(bundleB.oneTimePreKey.keyId), undefined, 'the deferred pre-key lingers: the only way back is kept')
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, ct.kind, ct.body)), 'plaintext that must survive a dead store', 'the redelivery recovers from the intact pre-key')
	assert.equal(storeFailures.length, 2, 'the redelivery surfaced its own store failure once more')
	assert.notEqual(await storeB.loadPreKey(bundleB.oneTimePreKey.keyId), undefined, 'the pre-key still lingers after the second failed store')
})

test('HB-660 add.3 control: a genuine pkmsg decrypt failure still reports a content failure and never store-failed', async () => {
	const storeB = new FlakySessionStore()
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
	const callsBefore = storeB.saveSessionCalls
	// Batch 3.0.25 amendment (HB-609 add. 84, item 31; the
	// HB-609 add. 41 Bad-MAC arm): an inner-MAC failure is a
	// content failure (signal/invalid-ciphertext), never a
	// strike and never a fabricated store failure.
	await assert.rejects(
		() => b.decryptFromPeer(A_ID, ct.kind, corrupted),
		(err) => err.name === 'SignalError' && err.code === 'signal/invalid-ciphertext'
	)
	assert.equal(storeFailures.length, 0, 'no store failure was fabricated for a cryptographic failure')
	assert.equal(storeB.saveSessionCalls - callsBefore, 0, 'the decrypt failed before the store step, so no write was attempted')
	assert.notEqual(await storeB.loadPreKey(bundleB.oneTimePreKey.keyId), undefined, 'the pre-key survives a failed decrypt')
	// And the genuine message still decrypts afterwards.
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, ct.kind, ct.body)), 'genuine')
})

test('HB-660 add.3: a replayed pkmsg fails identically whether or not the first decrypt hit a transient store failure', async () => {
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

	// Flaky pair: the first decrypt hits a store failure that heals on retry.
	const flakyStore = new FlakySessionStore()
	const a2 = new EngineSignalProvider()
	const b2 = new EngineSignalProvider(flakyStore)
	const bundle2 = await bundleFor(b2, 700)
	await pairFromBundle(a2, b2, bundle2)
	const ct2 = await a2.encryptForPeer(B_ID, enc.encode('flaky replay'))
	flakyStore.failSaveSessionOnce = true
	assert.equal(dec.decode(await b2.decryptFromPeer(A_ID, ct2.kind, ct2.body)), 'flaky replay')
	let flakyErr
	try {
		await b2.decryptFromPeer(A_ID, ct2.kind, ct2.body)
	} catch (err) {
		flakyErr = err
	}

	// Both replays are the same protocol-normal duplicate rejection:
	// the healed store left the session stored, so the post-fix state
	// is indistinguishable from the healthy path.
	assert.ok(healthyErr, 'the healthy replay fails')
	assert.ok(flakyErr, 'the flaky replay fails')
	assert.equal(codeOf(flakyErr), codeOf(healthyErr), 'same error code')
	assert.equal(flakyErr.message, healthyErr.message, 'same error message')
})
