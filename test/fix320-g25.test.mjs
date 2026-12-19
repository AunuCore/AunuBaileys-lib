// fix320-g25.test.mjs — batch 3.0.20 group G25 (run-2730, focus
// socket/pairing): pair-device selection ref parity (HB-609
// addendum 57), thenable getter/single-read residue (HB-676
// addendum 81), WebSocket header value latin1 (HB-982 addendum
// 78), pairing-code ASCII-only fold (HB-906 addendum 1), me.id
// numeric domain (HB-974 addendum 24), creds save array-pair
// laundering (HB-975 addendum 52), and subarray-shadow residue
// in noise/crypto (HB-1004 addendum 156). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { createClient } from '../dist/esm/client/client.js'
import { composeClientPayload } from '../dist/esm/client/payload.js'
import { adoptThenable, settleThenable } from '../dist/esm/kernel/thenable.js'
import { MemoryCredsStore, normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'
import { aesGcmDecrypt, aesGcmEncrypt, generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { frameMessage, TransportCipher } from '../dist/esm/kernel/session/noise.js'
import { validatePairingCustomCode } from '../dist/esm/kernel/session/pairing-code.js'
import { snapshotWsHeaders } from '../dist/esm/kernel/transport/ws-transport.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/auth-state.js'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const codeOf = (error) => (error && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'NONE')
const hasCode = (code) => (error) => codeOf(error) === code
const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms))

// HB-795 add. 43 (3.0.22): one generated pair per role — two
// generateX25519KeyPair() calls per pair would mix halves from
// different pairs and fail pair consistency.
const mkCreds = (meId) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 1234,
		me: { id: meId }
	})
}

// ---- HB-609 addendum 57: pair-device selection ref parity ----------------

test('HB-609 addendum 57 (fix320-pair-device-selection-ref-parity): selection rejects refs handling rejects', async () => {
	const client = createClient({ credsStore: new MemoryCredsStore(), url: 'ws://127.0.0.1:9/' })
	try {
		const usable = (content) =>
			client.pairDeviceHasUsableRef({ tag: 'pair-device', attrs: {}, content: [{ tag: 'ref', attrs: {}, content }] })
		// The two probe shapes: invalid UTF-8 (lossy decode used
		// to mangle it into a usable-looking string) and a '#'
		// byte outside the token charset.
		assert.equal(usable(new Uint8Array([0x61, 0xff, 0x62])), false)
		assert.equal(usable('abc#def'), false)
		assert.equal(usable('abc?def'), false)
		assert.equal(usable('�abc'), false)
		assert.equal(usable('abcDEF123'), true)
		assert.equal(usable(''), false)
		assert.equal(usable(new TextEncoder().encode('goodRef123')), true)
	} finally {
		await client.end()
	}
})

test('HB-609 addendum 57 (fix320-pair-device-selection-ref-parity): a valid second pair-device is reached past an invalid first', async () => {
	const client = createClient({ credsStore: new MemoryCredsStore(), url: 'ws://127.0.0.1:9/' })
	try {
		const pd = (content) => ({ tag: 'pair-device', attrs: {}, content: [{ tag: 'ref', attrs: {}, content }] })
		const stanza = (children) => ({ tag: 'iq', attrs: { type: 'set', xmlns: 'md' }, content: children })

		client.handleServerIq(stanza([pd(new Uint8Array([0x61, 0xff, 0x62])), pd('goodRef123')]))
		assert.deepEqual(client.qrRefs, ['goodRef123'], 'the invalid-UTF8 first pair-device must not shadow the valid second')

		client.handleServerIq(stanza([pd('abc#def'), pd('secondRef456')]))
		assert.deepEqual(client.qrRefs, ['goodRef123', 'secondRef456'], 'the non-token first pair-device must not shadow the valid second')
	} finally {
		await client.end()
	}
})

test('HB-609 addendum 57 (fix320-pair-device-selection-ref-parity): add.48 empty-first and HB-795 add.28 emitted dedupe still hold', async () => {
	const client = createClient({ credsStore: new MemoryCredsStore(), url: 'ws://127.0.0.1:9/' })
	try {
		const pd = (content) => ({ tag: 'pair-device', attrs: {}, content: [{ tag: 'ref', attrs: {}, content }] })
		const stanza = (children) => ({ tag: 'iq', attrs: { type: 'set', xmlns: 'md' }, content: children })

		// HB-609 addendum 48 guard: an empty leading pair-device
		// still yields to a ref-bearing one behind it.
		client.handleServerIq(stanza([pd(''), pd('freshRef789')]))
		assert.deepEqual(client.qrRefs, ['freshRef789'])

		// HB-795 addendum 28 guard: an already-emitted ref is
		// not usable, so selection skips to the fresh ref and
		// handling does not re-queue the stale one.
		client.qrEmittedRefs.add('staleRef000')
		assert.equal(client.pairDeviceHasUsableRef(pd('staleRef000')), false)
		client.handleServerIq(stanza([pd('staleRef000'), pd('newerRef111')]))
		assert.deepEqual(client.qrRefs, ['freshRef789', 'newerRef111'])
	} finally {
		await client.end()
	}
})

// ---- HB-676 addendum 81: thenable getter / single read -------------------

test('HB-676 addendum 81 (fix320-thenable-settle-getter-throw): settleThenable swallows a throwing then getter', async () => {
	const throwingGetter = {}
	Object.defineProperty(throwingGetter, 'then', {
		get() {
			throw new Error('getter boom')
		}
	})
	assert.doesNotThrow(() => settleThenable(throwingGetter))

	// A then() whose return value carries the throwing getter
	// is settled the same way, not leaked.
	assert.doesNotThrow(() =>
		settleThenable({
			then() {
				return throwingGetter
			}
		})
	)

	assert.doesNotThrow(() => settleThenable({ then(res) { res(1) } }))
	assert.doesNotThrow(() => settleThenable(42))
	await settle()
	assert.equal(unhandled, 0)
})

test('HB-676 addendum 81 (fix320-thenable-adopt-single-read): adoptThenable reads then once', async () => {
	let reads = 0
	const flipper = {}
	Object.defineProperty(flipper, 'then', {
		get() {
			reads += 1
			return reads === 1 ? (res) => res(7) : 42
		}
	})
	assert.equal(await adoptThenable(flipper), 7)
	assert.equal(reads, 1, 'the thenability verdict and the call must share one read')

	assert.equal(await adoptThenable({ then(res) { res(7) } }), 7)
	assert.equal(await adoptThenable(9), 9)

	// A throwing getter still rejects adoption, matching
	// native assimilation.
	const throwingGetter = {}
	Object.defineProperty(throwingGetter, 'then', {
		get() {
			throw new Error('getter boom')
		}
	})
	await assert.rejects(() => adoptThenable(throwingGetter), /getter boom/)
})

// ---- HB-982 addendum 78: WS header value latin1 --------------------------

test('HB-982 addendum 78 (fix320-ws-header-value-latin1): non-latin1 header values are bad-options at snapshot', () => {
	assert.throws(() => snapshotWsHeaders({ 'x-test': 'ok✓' }), hasCode('transport/bad-options'))
	assert.throws(() => snapshotWsHeaders({ 'x-test': 'Ā' }), hasCode('transport/bad-options'))
	assert.throws(() => snapshotWsHeaders({ 'x-test': '\uD800' }), hasCode('transport/bad-options'))

	// Latin1 values (the HTTP field-value charset) still pass,
	// and the addendum-71 name-token verdict is unchanged.
	assert.deepEqual(snapshotWsHeaders({ 'x-test': 'ok' }), { 'x-test': 'ok' })
	assert.deepEqual(snapshotWsHeaders({ 'x-test': 'café' }), { 'x-test': 'café' })
	assert.throws(() => snapshotWsHeaders({ 'x test': 'ok' }), hasCode('transport/bad-options'))
})

// ---- HB-906 addendum 1: pairing-code ASCII fold --------------------------

test('HB-906 addendum 1 (fix320-pairing-code-ascii-fold-only): Unicode folds onto the alphabet are refused', () => {
	assert.throws(() => validatePairingCustomCode('ſ'.repeat(8)), hasCode('session/bad-pairing-code'))
	assert.throws(() => validatePairingCustomCode('abcd234ſ'), hasCode('session/bad-pairing-code'))
	assert.throws(() => validatePairingCustomCode('K'.repeat(8)), hasCode('session/bad-pairing-code'))

	// The deliberate ASCII case fold is unchanged: lowercase
	// spellings pass verbatim, excluded symbols still refuse.
	assert.equal(validatePairingCustomCode('abcd2345'), 'abcd2345')
	assert.equal(validatePairingCustomCode('ABCD2345'), 'ABCD2345')
	assert.throws(() => validatePairingCustomCode('abcd2305'), hasCode('session/bad-pairing-code'))
	assert.throws(() => validatePairingCustomCode('abcd234i'), hasCode('session/bad-pairing-code'))
})

// ---- HB-974 addendum 24: me.id numeric domain ----------------------------

test('HB-974 addendum 24 (fix320-meid-device-uint16): device above 65535 is refused at every me.id boundary', () => {
	// Batch 3.0.26 amendment (item 61, HB-974 add. 60): the
	// device part is the plain uint16 companion index —
	// the fixtures name it directly instead of the old
	// '628'-prefixed device text, which the boundary now
	// reads as a device past the wire range. The uint16
	// refusal substance is unchanged.
	assert.throws(() => mkCreds('628123456789:70000@s.whatsapp.net'), hasCode('session/bad-credentials'))
	assert.throws(() => mkCreds('628123456789:65536@s.whatsapp.net'), hasCode('session/bad-credentials'))

	const atCap = mkCreds('628123456789:65535@s.whatsapp.net')
	assert.equal(composeClientPayload(atCap).device, 65535)
	assert.equal(composeClientPayload(atCap).username, 628123456789)

	// A hand-assembled credentials object bypassing
	// normalization is refused at compose, not composed.
	const handAssembled = { ...atCap, me: { id: '628123456789:70000@s.whatsapp.net' } }
	assert.throws(() => composeClientPayload(handAssembled), hasCode('session/bad-credentials'))
	assert.throws(() => snapshotCredentials(handAssembled), hasCode('session/bad-credentials'))

	const normal = composeClientPayload(mkCreds('628123456789:3@s.whatsapp.net'))
	assert.equal(normal.username, 628123456789)
	assert.equal(normal.device, 3)
})

test('HB-974 addendum 24 (fix320-meid-user-safe-integer): a user past the safe-integer range is refused, never omitted', () => {
	assert.throws(() => mkCreds('99999999999999999999@s.whatsapp.net'), hasCode('session/bad-credentials'))
	assert.throws(() => mkCreds('9007199254740992@s.whatsapp.net'), hasCode('session/bad-credentials'))

	// Batch 3.0.26 amendment (item 61, HB-974 add. 60): a
	// phone-domain user is 6–15 digits, so the largest
	// composable username is the 15-digit cap — every
	// 16-digit user (the old safe-integer boundary
	// included) is refused bad-credentials at the same
	// boundary, never composed with the username omitted.
	const atCap = mkCreds('999999999999999@s.whatsapp.net')
	assert.equal(composeClientPayload(atCap).username, 999999999999999)

	const handAssembled = { ...atCap, me: { id: '99999999999999999999@s.whatsapp.net' } }
	assert.throws(() => composeClientPayload(handAssembled), hasCode('session/bad-credentials'))
	assert.throws(() => snapshotCredentials(handAssembled), hasCode('session/bad-credentials'))
})

// ---- HB-975 addendum 52: creds save array-pair laundering ----------------

test('HB-975 addendum 52 (fix320-creds-save-array-pair-rejected): save refuses the array pair snapshot refuses', async () => {
	const baseCreds = mkCreds('628123456789@s.whatsapp.net')
	const eph = generateX25519KeyPair()
	const arrayPair = []
	arrayPair.publicKey = eph.publicKey
	arrayPair.privateKey = eph.privateKey
	// Batch 3.0.32 integration (HB-974 addendum 85): an
	// ephemeral beside the registered `me` is a provisional
	// marker, so both shapes below carry their pairingCode
	// — the array pair must refuse for its array shape
	// (HB-975 addendum 52), not for an incomplete set.
	const laundered = { ...baseCreds, pairingCode: 'ABCD1234', pairingEphemeralKeyPair: arrayPair }

	// Parity control: the snapshot boundary refuses this shape.
	assert.throws(() => snapshotCredentials(laundered), hasCode('session/bad-credentials'))

	const store = new MemoryCredsStore()
	await assert.rejects(() => store.save(laundered), hasCode('session/bad-credentials'))
	assert.equal(await store.load(), undefined, 'a refused save must persist nothing')

	// The adapter store gives the same verdict instead of
	// laundering through its raw view.
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await assert.rejects(() => auth.credsStore.save(laundered), hasCode('auth-state/invalid-credentials'))

	// A plain pair still saves and loads as a plain pair.
	await store.save({ ...baseCreds, pairingCode: 'ABCD1234', pairingEphemeralKeyPair: eph })
	const loaded = await store.load()
	assert.equal(Array.isArray(loaded.pairingEphemeralKeyPair), false)
	assert.deepEqual(loaded.pairingEphemeralKeyPair.publicKey, eph.publicKey)
})

// ---- HB-1004 addendum 156: subarray shadow -------------------------------

const shadowSubarray = (bytes) => {
	const view = new Uint8Array(bytes)
	Object.defineProperty(view, 'subarray', {
		value: () => {
			throw new TypeError('shadow subarray')
		}
	})
	return view
}

test('HB-1004 addendum 156 (fix320-noise-subarray-shadow): TransportCipher and frameMessage ignore a subarray shadow', () => {
	const keyA = new Uint8Array(32).fill(7)
	const keyB = new Uint8Array(32).fill(11)
	const cipherA = new TransportCipher(shadowSubarray(keyA), shadowSubarray(keyB))
	const cipherB = new TransportCipher(keyB, keyA)
	const plaintext = new Uint8Array([9, 8, 7, 6])
	assert.deepEqual(cipherB.decrypt(cipherA.encrypt(plaintext)), Buffer.from(plaintext))

	assert.deepEqual(frameMessage(shadowSubarray(new Uint8Array([1, 2, 3]))), new Uint8Array([0, 0, 3, 1, 2, 3]))
	assert.deepEqual(frameMessage(new Uint8Array([1, 2, 3])), new Uint8Array([0, 0, 3, 1, 2, 3]))

	// A throwing subarray getter is bypassed the same way.
	const getterShadow = new Uint8Array([4, 5])
	Object.defineProperty(getterShadow, 'subarray', {
		get() {
			throw new TypeError('shadow subarray getter')
		}
	})
	assert.deepEqual(frameMessage(getterShadow), new Uint8Array([0, 0, 2, 4, 5]))
})

test('HB-1004 addendum 156 (fix320-gcm-subarray-shadow): aesGcmDecrypt ignores a subarray shadow and keeps its structured verdicts', () => {
	const key = new Uint8Array(32).fill(7)
	const iv = new Uint8Array(12).fill(3)
	const ciphertext = aesGcmEncrypt(key, iv, new Uint8Array([9, 9, 9]))

	assert.deepEqual(aesGcmDecrypt(key, iv, shadowSubarray(new Uint8Array(ciphertext))), Buffer.from([9, 9, 9]))
	assert.deepEqual(aesGcmDecrypt(key, iv, new Uint8Array(ciphertext)), Buffer.from([9, 9, 9]))

	const tampered = new Uint8Array(ciphertext)
	tampered[0] ^= 0xff
	assert.throws(() => aesGcmDecrypt(key, iv, shadowSubarray(tampered)), hasCode('session/gcm-auth-failed'))
	assert.throws(() => aesGcmDecrypt(key, iv, shadowSubarray(new Uint8Array([1, 2]))), hasCode('session/gcm-too-short'))
})

test('HB-1004 addendum 156: no unhandled rejections leaked from the G25 boundaries', async () => {
	await settle()
	assert.equal(unhandled, 0)
})
