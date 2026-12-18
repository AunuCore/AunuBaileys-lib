// fix328-fix1182 — batch 3.0.28 item 16 (HB-1004 addendum 339):
// snapshotCredentials validated advSecretKey/accountDetails
// lengths from the host view, then ran the me getters,
// then copied — a getter shrinking a resizable buffer in
// between made the snapshot return a byte field its own
// boundary refuses (a 32-byte advSecretKey copying as 16,
// accountDetails copying as empty). The byte fields are
// now copied at validation time, before any me getter
// runs. Trials fail without the fix; controls pin honest
// snapshots round-tripping.

import assert from 'node:assert/strict'
import test from 'node:test'

import { generateX25519KeyPair } from '../dist/esm/kernel/session/crypto.js'
import { normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'

const b64 = (bytes) => Buffer.from(bytes).toString('base64')
const pairRaw = (pair) => ({ public: b64(pair.publicKey), private: b64(pair.privateKey) })
const patterned = (seed) => Buffer.from(Array.from({ length: 32 }, (_, index) => (seed + index * 7) % 251))
const baseCreds = () =>
	normalizeCredentials({
		identityKey: pairRaw(generateX25519KeyPair()),
		noiseKey: pairRaw(generateX25519KeyPair()),
		registrationId: 42,
		me: { id: '628111111111@s.whatsapp.net' },
		advSecretKey: patterned(3),
		accountDetails: Buffer.from([1, 2, 3])
	})

test('fix1182: a shrink getter cannot shorten the snapshotted advSecretKey', () => {
	const creds = baseCreds()
	const buffer = new ArrayBuffer(32, { maxByteLength: 64 })
	const view = new Uint8Array(buffer)
	view.set(patterned(3))
	const snap = snapshotCredentials({
		...creds,
		advSecretKey: view,
		me: {
			get id() {
				buffer.resize(16)
				return '628111111111@s.whatsapp.net'
			}
		}
	})
	assert.equal(snap.advSecretKey.length, 32)
	assert.deepEqual([...snap.advSecretKey], [...patterned(3)])
	assert.equal(snapshotCredentials(snap).advSecretKey.length, 32)
})

test('fix1182: a shrink getter cannot empty the snapshotted accountDetails', () => {
	const creds = baseCreds()
	const buffer = new ArrayBuffer(3, { maxByteLength: 64 })
	const view = new Uint8Array(buffer)
	view.set([1, 2, 3])
	const snap = snapshotCredentials({
		...creds,
		accountDetails: view,
		me: {
			get id() {
				buffer.resize(0)
				return '628111111111@s.whatsapp.net'
			}
		}
	})
	assert.deepEqual([...snap.accountDetails], [1, 2, 3])
	assert.deepEqual([...snapshotCredentials(snap).accountDetails], [1, 2, 3])
})

test('fix1182 control: an honest snapshot round-trips', () => {
	const creds = baseCreds()
	const snap = snapshotCredentials(snapshotCredentials(creds))
	assert.equal(snap.advSecretKey.length, 32)
	assert.deepEqual([...snap.accountDetails], [1, 2, 3])
})
