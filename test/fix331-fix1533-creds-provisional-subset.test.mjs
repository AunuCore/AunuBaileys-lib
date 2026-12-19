// fix1533 — HB-795 addendum 112: the creds boundary
// accepted partial provisional pairing subsets (ref
// only, generatedAt only, code only). Each read as
// provisional forever — the placeholder me never counts
// as registered, yet no pending state exists to expire
// or complete it. The markers now cohere at both the
// normalize and snapshot boundaries.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair, normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/index.js'

const pair = () => {
	const kp = generateX25519KeyPair()
	return { public: kp.publicKey.toString('base64'), private: kp.privateKey.toString('base64') }
}
const base = () => ({ identityKey: pair(), noiseKey: pair(), registrationId: 42 })
const REF = Buffer.from('ref-test-01', 'utf8')

test('partial provisional subsets refuse at normalize', () => {
	for (const extra of [
		{ pairingCodeRef: REF },
		{ pairingCodeGeneratedAt: 1000000 },
		{ pairingCode: 'ABCD1234' },
		{ pairingEphemeralKeyPair: pair() },
		{ pairingCode: 'ABCD1234', pairingEphemeralKeyPair: pair(), pairingCodeRef: REF },
		{ pairingCode: 'ABCD1234', pairingEphemeralKeyPair: pair(), pairingCodeGeneratedAt: 1000000 }
	]) {
		assert.throws(
			() => normalizeCredentials({ ...base(), ...extra }),
			(err) => err?.code === 'session/bad-credentials',
			`subset ${Object.keys(extra).join('+')} must refuse`
		)
	}
})

test('staged and answered provisional sets still normalize', () => {
	const staged = normalizeCredentials({ ...base(), pairingCode: 'ABCD1234', pairingEphemeralKeyPair: pair() })
	assert.equal(staged.pairingCode, 'ABCD1234')
	const answered = normalizeCredentials({
		...base(),
		pairingCode: 'ABCD1234',
		pairingEphemeralKeyPair: pair(),
		pairingCodeRef: REF,
		pairingCodeGeneratedAt: Date.now()
	})
	assert.equal(answered.pairingCodeGeneratedAt !== undefined, true)
})

test('a me beside an incomplete marker set refuses; plain and complete sets pass (HB-974 add.85)', () => {
	// Batch 3.0.32 integration (HB-974 addendum 85): this
	// test previously pinned the HB-1018-era reading that a
	// registered `me` carrying a pairingCode alone is
	// residue and stays accepted. Addendum 85 supersedes
	// that reading: staging writes `me` + code + ephemeral
	// as one provisional set (HB-611), and pair-success
	// replaces the whole creds object, so a `me` beside a
	// code with no ephemeral is a provisional set that can
	// never finish — it refuses like every other partial
	// subset. What stays accepted is a plain registered
	// `me` (no markers) and a complete coherent set.
	assert.throws(
		() => normalizeCredentials({ ...base(), me: { id: '628123@s.whatsapp.net' }, pairingCode: 'ABCD1234' }),
		(err) => err?.code === 'session/bad-credentials',
		'me + code without its ephemeral must refuse'
	)
	const plain = normalizeCredentials({ ...base(), me: { id: '628123@s.whatsapp.net' } })
	assert.equal(plain.me.id, '628123@s.whatsapp.net')
	const complete = normalizeCredentials({
		...base(),
		me: { id: '628123@s.whatsapp.net' },
		pairingCode: 'ABCD1234',
		pairingEphemeralKeyPair: pair()
	})
	assert.equal(complete.pairingCode, 'ABCD1234')
})

test('partial subsets refuse at the snapshot boundary too', () => {
	const creds = normalizeCredentials({ ...base(), pairingCode: 'ABCD1234', pairingEphemeralKeyPair: pair() })
	const broken = { ...creds, pairingCodeRef: REF }
	assert.throws(() => snapshotCredentials(broken), (err) => err?.code === 'session/bad-credentials')
	assert.equal(snapshotCredentials(creds).pairingCode, 'ABCD1234')
})
