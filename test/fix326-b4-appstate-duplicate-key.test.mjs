// Item 34 (HB-1015 add. 38): the app-state version parse in
// applyMigration accepted duplicate JSON keys last-wins and
// rebuilt away unknown keys. Both now refuse as bad-result.

import assert from 'node:assert/strict'
import { createHmac, hkdfSync } from 'node:crypto'
import test from 'node:test'

import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { applyMigration } from '../dist/esm/migration/index.js'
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

const macKeyBytes = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 13 + 6) % 256))
const macValueBytes = Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 17 + 8) % 256))
const macKey = macKeyBytes.toString('base64')
const macValue = macValueBytes.toString('base64')
// HB-593 add. 9 (3.0.28): the collection hash must fold
// from its index map or the creds boundary heals it away.
const foldHash = (valueMacs) => {
	const hash = Buffer.alloc(128)
	for (const valueMac of valueMacs) {
		const expanded = Buffer.from(hkdfSync('sha256', valueMac, new Uint8Array(0), Buffer.from('WhatsApp Patch Integrity', 'utf8'), 128))
		for (let at = 0; at < 128; at += 2) {
			hash.writeUInt16LE((hash.readUInt16LE(at) + expanded.readUInt16LE(at)) & 0xffff, at)
		}
	}

	return hash
}
const hash = foldHash([macValueBytes]).toString('base64')
const clean = JSON.stringify({ version: 3, hash, indexValueMap: { [macKey]: macValue } })

test('item 34: a duplicated version key refuses instead of landing last-wins', async () => {
	const result = await genuineResult()
	const dup = `{"version":1,"version":999,"hash":"${hash}","indexValueMap":{"${macKey}":"${macValue}"}}`
	const credsStore = new MemoryCredsStore()
	await assert.rejects(
		applyMigration({ ...result, appStateSyncVersions: [{ collection: 'regular_low', version: 999, serialized: dup }] }, { credsStore, signalStore: new InMemorySignalStore() }),
		(error) => error?.code === 'migration/bad-result'
	)
	assert.equal(await credsStore.load(), undefined, 'nothing was written')

	const okStore = new MemoryCredsStore()
	await applyMigration(
		{ ...result, appStateSyncVersions: [{ collection: 'regular_low', version: 3, serialized: clean }] },
		{ credsStore: okStore, signalStore: new InMemorySignalStore() }
	)
	assert.equal((await okStore.load())?.appStateCollections?.regular_low?.version, 3, 'the clean record lands at its stated version')
})

test('item 34: an unknown record key refuses as bad-result', async () => {
	const result = await genuineResult()
	const withUnknown = JSON.stringify({ version: 3, hash, indexValueMap: { [macKey]: macValue }, versoin: 4 })
	await assert.rejects(
		applyMigration({ ...result, appStateSyncVersions: [{ collection: 'regular_low', version: 3, serialized: withUnknown }] }, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() }),
		(error) => error?.code === 'migration/bad-result'
	)
})
