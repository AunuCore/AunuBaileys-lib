// Item 31 (HB-975 add. 71): non-canonical pin/signing alias
// spellings passed migration pre-validation and the converter,
// then refused mid-apply after creds had landed. The canonical
// domain now binds at both boundaries, before any write.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const genuineResult = async () => {
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await donor.identityKeyPair()
	const noise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const bundle = await donor.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		creds: {
			identityKey: { publicKey: identity.publicKey.slice(1), privateKey: identity.privateKey },
			noiseKey: { publicKey: noise.publicKey.slice(1), privateKey: noise.privateKey },
			registrationId: 1234
		},
		preKeys: bundle.preKeys.map((record) => ({
			keyId: record.keyId,
			keyPair: { publicKey: record.keyPair.publicKey.slice(1), privateKey: record.keyPair.privateKey }
		})),
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			keyPair: { publicKey: bundle.signedPreKey.keyPair.publicKey.slice(1), privateKey: bundle.signedPreKey.keyPair.privateKey },
			signature: bundle.signedPreKey.signature
		},
		sessions: [],
		peerIdentities: [],
		senderKeys: [],
		appStateSyncKeys: [],
		appStateSyncVersions: [],
		lidMappings: [],
		report: []
	}
}

const aliasOf = (public32) => {
	const alias = new Uint8Array(public32)
	alias[31] |= 0x80
	return alias
}

const prefixed = (public32) => new Uint8Array([0x05, ...public32])

test('item 31: an alias peer pin refuses as bad-result before any write', async () => {
	const result = await genuineResult()
	const pin = prefixed(aliasOf(result.creds.identityKey.publicKey))
	const credsStore = new MemoryCredsStore()
	await assert.rejects(
		applyMigration({ ...result, peerIdentities: [{ identifier: '628222.5', identityKey: pin }] }, { credsStore, signalStore: new InMemorySignalStore() }),
		(error) => error?.code === 'migration/bad-result'
	)
	assert.equal(await credsStore.load(), undefined, 'nothing was written')

	const okStore = new MemoryCredsStore()
	await applyMigration(
		{ ...result, peerIdentities: [{ identifier: '628222.5', identityKey: prefixed(result.creds.identityKey.publicKey) }] },
		{ credsStore: okStore, signalStore: new InMemorySignalStore() }
	)
	assert.ok(await okStore.load(), 'the canonical pin applies')
})

test('item 31: an alias sender signing key refuses as bad-result before any write', async () => {
	const result = await genuineResult()
	const state = {
		keyId: 1,
		iteration: 3,
		chainKey: new Uint8Array(32).fill(7),
		signingPublicKey: prefixed(aliasOf(result.creds.identityKey.publicKey)),
		skippedMessageKeys: []
	}
	const credsStore = new MemoryCredsStore()
	await assert.rejects(
		applyMigration({ ...result, senderKeys: [{ stateKey: 'peer:120363000000000000@g.us:628222.1', state }] }, { credsStore, signalStore: new InMemorySignalStore() }),
		(error) => error?.code === 'migration/bad-result'
	)
	assert.equal(await credsStore.load(), undefined, 'nothing was written')
})

test('item 31: the converter rejects an alias pin instead of reporting it moved', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix326-b4-31-'))
	try {
		const fixtureDir = fileURLToPath(new URL('./fixtures/migration/legacy-auth/', import.meta.url))
		await fs.cp(fixtureDir, dir, { recursive: true })
		const creds = JSON.parse(await fs.readFile(path.join(dir, 'creds.json'), 'utf8'))
		creds.signalIdentities[0].identifierKey.data[32] |= 0x80
		await fs.writeFile(path.join(dir, 'creds.json'), JSON.stringify(creds))
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.peerIdentities.length, 0, 'the alias pin does not move')
		assert.ok(result.report.some((entry) => entry.component === 'creds/signal-identities' && entry.status === 'rejected'))
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})
