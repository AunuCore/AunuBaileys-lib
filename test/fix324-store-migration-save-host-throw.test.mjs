// fix324-store-migration-save-host-throw.test.mjs — Batch
// 3.0.24 regression tests (group F, store/auth/migration):
// - HB-676 add. 106: applyMigration's save phase called the
//   host save/link methods unwrapped. A plain host Error
//   escaped raw — no migration/* code, no slot named, no
//   warning that earlier writes had landed (and the
//   emptiness proof then refused a re-apply). The phase now
//   wraps every save: a KernelError passes through, anything
//   else becomes migration/apply-failed with the slot and
//   partial:true once the first write has landed.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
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
		lidMappings: [{ pnJid: '628111@s.whatsapp.net', lidJid: '6212345@lid' }],
		report: []
	}
}

const rejectsApplyFailed = async (promise, slot, partial) => {
	await assert.rejects(promise, (err) => {
		assert.ok(err instanceof KernelError, `expected a KernelError, got: ${err}`)
		assert.equal(err.code, 'migration/apply-failed')
		assert.equal(err.context?.slot, slot)
		assert.equal(err.context?.partial, partial)
		return true
	})
}

test('HB-676 add.106: a plain host Error from savePreKey becomes apply-failed naming the slot, partial after creds landed', async () => {
	const result = await genuineResult()
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	signalStore.savePreKey = async () => {
		throw new Error('disk full')
	}
	await rejectsApplyFailed(applyMigration(result, { credsStore, signalStore }), 'pre-key', true)
	assert.ok(await credsStore.load(), 'creds landed before the failure — the partial flag must say so')
})

test('HB-676 add.106: a plain host Error from the first save reports partial:false', async () => {
	const result = await genuineResult()
	const credsStore = new MemoryCredsStore()
	credsStore.save = async () => {
		throw new Error('read-only')
	}
	await rejectsApplyFailed(applyMigration(result, { credsStore, signalStore: new InMemorySignalStore() }), 'creds', false)
})

test('HB-676 add.106: a synchronous plain throw from linkIdentity becomes apply-failed', async () => {
	const result = await genuineResult()
	const identityMap = {
		link: () => {
			throw new Error('map unavailable')
		}
	}
	await rejectsApplyFailed(
		applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore(), identityMap }),
		'lid-mapping',
		true
	)
})

test('HB-676 add.106: a revoked throw from a save becomes apply-failed, not a raw TypeError', async () => {
	const result = await genuineResult()
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	const signalStore = new InMemorySignalStore()
	signalStore.saveSignedPreKey = async () => {
		throw proxy
	}
	await rejectsApplyFailed(applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore }), 'signed-pre-key', true)
})

test('HB-676 add.133: a KernelError from the store wraps with slot/partial context, keeping its code as the cause', async () => {
	const result = await genuineResult()
	const signalStore = new InMemorySignalStore()
	signalStore.savePreKey = async () => {
		throw new KernelError('signal/invalid-record', 'store verdict')
	}
	await assert.rejects(applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore }), (err) => {
		assert.equal(err.code, 'migration/apply-failed')
		assert.equal(err.context?.slot, 'pre-key')
		assert.equal(err.context?.partial, true, 'creds landed before the failure')
		assert.equal(err.context?.causeCode, 'signal/invalid-record', 'the store verdict survives as the cause')
		assert.match(err.message, /store verdict/)
		return true
	})
})

test('HB-676 add.106: control — the genuine result still applies cleanly', async () => {
	const result = await genuineResult()
	const summary = await applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: new InMemorySignalStore() })
	assert.equal(summary.preKeys, 1)
})
