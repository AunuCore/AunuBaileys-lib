// fix321-same-credentials-snapshot-pin.test.mjs — HB-924 add. 3.
// sameCredentialsSnapshot read a.me three times (b.me twice): a flip
// getter forged equality for credentials whose me never matched in
// one reading, skipping the HB-924 store repair.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	generateX25519KeyPair,
	normalizeCredentials,
	sameCredentialsSnapshot
} from '../dist/esm/kernel/session/index.js'

const credsWith = (meId) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return normalizeCredentials({
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: meId, name: 'Rig User' }
	})
}

test('HB-924 add. 3: a me getter flipping between reads cannot forge equality', () => {
	const a = credsWith('628111@s.whatsapp.net')
	const b = credsWith('628222@s.whatsapp.net')
	// Share every other compared field so only me decides.
	b.identityKey = a.identityKey
	b.noiseKey = a.noiseKey
	b.advSecretKey = a.advSecretKey
	// Reads: 1st (undefined-check) -> meA, 2nd (id) -> meA... the
	// baseline reads a.me for the undefined check, then a.me?.id,
	// then a.me?.name. Flip so id-read matches b while the pinned
	// first read does not: seq [A, B, B] forges true on baseline.
	const meA = { id: '628111@s.whatsapp.net', name: 'Rig User' }
	const meB = { id: '628222@s.whatsapp.net', name: 'Rig User' }
	const seq = [meA, meB, meB, meB]
	let index = 0
	Object.defineProperty(a, 'me', {
		get() {
			return seq[Math.min(index++, seq.length - 1)]
		}
	})
	assert.equal(sameCredentialsSnapshot(a, b), false)
})

test('HB-924 add. 3 control: genuinely equal snapshots still compare equal', () => {
	const a = credsWith('628111@s.whatsapp.net')
	const b = credsWith('628111@s.whatsapp.net')
	b.identityKey = a.identityKey
	b.noiseKey = a.noiseKey
	b.advSecretKey = a.advSecretKey
	assert.equal(sameCredentialsSnapshot(a, b), true)
})
