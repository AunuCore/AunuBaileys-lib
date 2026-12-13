// Fix 3.0.2 regression tests: SCAN-X1 — the migration converter
// emitted sender-key states the v3 provider rejects on EVERY load
// (skipped keys above its 200 cap, chain iteration at/above 2^31,
// keyId above 2^32-1), reporting them `moved` while the group stayed
// permanently wedged. The converter now keeps only provider-range
// states: out-of-range chain positions are rejected per component,
// and excess skipped keys are truncated to the newest 200.
// Fully offline.

import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const FIXTURE_CREDS = new URL('./fixtures/migration/legacy-auth/creds.json', import.meta.url)
const GROUP = '120363012345678901@g.us'

/** A bare conversion dir still needs a valid creds.json: a missing one is fatal to the whole conversion. */
const genuineProvider = new EngineSignalProvider(new InMemorySignalStore())
const genuineIdentity = await genuineProvider.identityKeyPair()
const genuineBundle = await genuineProvider.ownPreKeyBundle({ oneTimeCount: 1 })
const genuineNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const writeFixtureCreds = async (dir) => {
	const creds = JSON.parse(await fs.readFile(FIXTURE_CREDS, 'utf8'))
	// HB-625 addendum 19 / HB-1004 addendum 150: migration
	// pre-validates pair consistency, so the fixture carries
	// genuine pairs minted by a live provider.
	creds.signedIdentityKey = {
		public: { type: 'Buffer', data: [...genuineIdentity.publicKey.slice(1)] },
		private: { type: 'Buffer', data: [...genuineIdentity.privateKey] }
	}
	creds.noiseKey = {
		public: { type: 'Buffer', data: [...genuineNoise.publicKey.slice(1)] },
		private: { type: 'Buffer', data: [...genuineNoise.privateKey] }
	}
	creds.signedPreKey = {
		keyId: genuineBundle.signedPreKey.keyId,
		keyPair: {
			public: { type: 'Buffer', data: [...genuineBundle.signedPreKey.keyPair.publicKey.slice(1)] },
			private: { type: 'Buffer', data: [...genuineBundle.signedPreKey.keyPair.privateKey] }
		},
		signature: { type: 'Buffer', data: [...genuineBundle.signedPreKey.signature] }
	}
	await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify(creds))
}
const enc = new TextEncoder()
const dec = new TextDecoder()
const b64 = (bytes) => Buffer.from(bytes).toString('base64')

// HB-975 addendum 61: the converter now proves the signing pair
// per file, so the legacy record carries a genuine pair (the
// synthetic fills it used before are exactly what the converter
// rejects now).
const genuineSigning = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const legacySenderKeyRecord = ({ keyId = 7, iteration = 3, skipped = [] } = {}) => ({
	_senderKeyStates: [
		{
			senderKeyId: keyId,
			senderChainKey: { iteration, seed: b64(new Uint8Array(32).fill(0xaa)) },
			senderSigningKey: { public: b64(genuineSigning.publicKey), private: b64(genuineSigning.privateKey) },
			senderMessageKeys: skipped.map((entryIteration) => ({ iteration: entryIteration, seed: b64(new Uint8Array(32).fill(0xcc)) }))
		}
	]
})

const convertOnly = async (record) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix302-migration-'))
	try {
		await writeFixtureCreds(dir)
		await fs.writeFile(path.join(dir, `sender-key-${GROUP}__628222@s.whatsapp.net.json`), JSON.stringify(record))
		const result = await convertLegacyAuthState(dir)
		const entry = result.report.find((item) => item.component === `sender-key/${GROUP}`)
		return { result, entry }
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
}

test('SCAN-X1: a legacy state with 201 skipped keys is moved truncated to the newest 200', async () => {
	const skipped = Array.from({ length: 201 }, (_, i) => i + 1)
	const { result, entry } = await convertOnly(legacySenderKeyRecord({ iteration: 300, skipped }))
	assert.equal(entry?.status, 'moved')
	assert.equal(result.senderKeys.length, 1)
	const state = result.senderKeys[0].state
	assert.equal(state.skippedMessageKeys.length, 200)
	assert.equal(state.skippedMessageKeys[0].iteration, 2, 'the oldest skipped key is the one dropped')
	assert.equal(state.skippedMessageKeys.at(-1).iteration, 201)
})

test('SCAN-X1: a chain iteration at 2^31 is rejected per component, never moved', async () => {
	const { result, entry } = await convertOnly(legacySenderKeyRecord({ iteration: 2 ** 31 }))
	assert.equal(entry?.status, 'rejected')
	assert.equal(result.senderKeys.length, 0)
})

test('SCAN-X1: a keyId above 2^32-1 is rejected per component, never moved', async () => {
	const { result, entry } = await convertOnly(legacySenderKeyRecord({ keyId: 2 ** 32 }))
	assert.equal(entry?.status, 'rejected')
	assert.equal(result.senderKeys.length, 0)
})

test('SCAN-X1: a skipped entry with an out-of-range iteration is dropped, the state still moves', async () => {
	const { result, entry } = await convertOnly(legacySenderKeyRecord({ iteration: 10, skipped: [4, 2 ** 31, 5] }))
	assert.equal(entry?.status, 'moved')
	assert.deepEqual(
		result.senderKeys[0].state.skippedMessageKeys.map((skipped) => skipped.iteration),
		[4, 5]
	)
})

test('SCAN-X1: a truncated migrated state passes the provider load assertion and decrypts', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const receiverStore = new InMemorySignalStore()
	const receiver = new EngineSignalProvider(receiverStore)

	const dist = await sender.createGroupSession(GROUP)
	await receiver.processGroupDistribution(GROUP, '628222', dist.distributionMessage)
	await sender.encryptForGroup(GROUP, enc.encode('group secret 0'))
	const ciphertext = await sender.encryptForGroup(GROUP, enc.encode('group secret after truncation'))

	const state = await receiverStore.loadSenderKeyState(`peer:${GROUP}:628222.1`)
	assert.ok(state)
	// A GENUINE over-cap skipped set, derived by stepping the
	// sender chain the way the provider does (message key =
	// HMAC(chain, 0x01), next chain = HMAC(chain, 0x02)): 201
	// skipped keys 0..200 behind a chain at iteration 201, as a
	// predecessor with a higher cap could have stored. (The
	// original fixture invented skipped entries AHEAD of the
	// chain; the provider now refuses those as a replay hole and
	// the converter drops them, so only a behind-the-chain set
	// can exercise truncation.)
	let chainKey = state.chainKey
	const senderMessageKeys = []
	for (let iteration = 0; iteration <= 200; iteration += 1) {
		senderMessageKeys.push({
			iteration,
			seed: b64(createHmac('sha256', chainKey).update(Buffer.from([0x01])).digest())
		})
		chainKey = createHmac('sha256', chainKey).update(Buffer.from([0x02])).digest()
	}
	const legacyState = {
		_senderKeyStates: [
			{
				senderKeyId: state.keyId,
				senderChainKey: { iteration: 201, seed: b64(chainKey) },
				senderSigningKey: {
					public: b64(state.signingPublicKey),
					...(state.signingPrivateKey ? { private: b64(state.signingPrivateKey) } : {})
				},
				senderMessageKeys
			}
		]
	}

	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix302-migration-'))
	try {
		await writeFixtureCreds(dir)
		await fs.writeFile(path.join(dir, `sender-key-${GROUP}__628222@s.whatsapp.net.json`), JSON.stringify(legacyState))
		const result = await convertLegacyAuthState(dir)
		const migratedStore = new InMemorySignalStore()
		await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: migratedStore })
		const stored = await migratedStore.loadSenderKeyState(`peer:${GROUP}:628222.1`)
		assert.equal(stored.skippedMessageKeys.length, 200)
		const migratedReceiver = new EngineSignalProvider(migratedStore)
		// Iteration 1 is inside the retained newest 200 (1..200).
		assert.equal(dec.decode(await migratedReceiver.decryptFromGroup(GROUP, '628222', ciphertext)), 'group secret after truncation')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
