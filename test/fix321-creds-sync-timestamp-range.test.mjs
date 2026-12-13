// fix321-creds-sync-timestamp-range.test.mjs — HB-974 add. 30.
// lastAccountSyncTimestamp had no epoch ceiling: 2^53-1 normalized,
// snapshotted and round-tripped, then echoed to the server verbatim.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	generateX25519KeyPair,
	normalizeCredentials,
	snapshotCredentials
} from '../dist/esm/kernel/session/index.js'

const rawCreds = (extra = {}) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '12345@s.whatsapp.net', name: 'Rig User' },
		...extra
	}
}

const isBadCreds = (err) => err && err.code === 'session/bad-credentials'

test('HB-974 add. 30: an astronomical sync mark is refused at normalize', () => {
	assert.throws(() => normalizeCredentials(rawCreds({ lastAccountSyncTimestamp: 2 ** 53 - 1 })), isBadCreds)
})

test('HB-974 add. 30: an astronomical sync mark is refused at snapshot', () => {
	const creds = normalizeCredentials(rawCreds({ lastAccountSyncTimestamp: 1000 }))
	assert.throws(() => snapshotCredentials({ ...creds, lastAccountSyncTimestamp: 2 ** 53 - 1 }), isBadCreds)
})

test('HB-974 add. 30 control: marks at and below the 2100 ceiling pass', () => {
	const at = normalizeCredentials(rawCreds({ lastAccountSyncTimestamp: 4_102_444_800 }))
	assert.equal(at.lastAccountSyncTimestamp, 4_102_444_800)
	assert.throws(() => normalizeCredentials(rawCreds({ lastAccountSyncTimestamp: 4_102_444_801 })), isBadCreds)
	const normal = normalizeCredentials(rawCreds({ lastAccountSyncTimestamp: 1_700_000_000 }))
	assert.equal(snapshotCredentials(normal).lastAccountSyncTimestamp, 1_700_000_000)
})
