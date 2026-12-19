// fix1564-migration-concurrent-apply.test.mjs — HB-975
// addendum 90 (batch 3.0.31 item 96): two overlapping
// applyMigration calls to the same targets both passed the
// emptiness proof and merged two accounts record by record.
// An in-flight latch on the target stores now spans
// proof-to-last-save; the second apply refuses
// migration/bad-targets while the first runs.

import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'

import { MemoryCredsStore } from '../dist/esm/kernel/session/creds.js'
import { applyMigration } from '../dist/esm/migration/convert.js'
import { InMemorySignalStore } from '../dist/esm/signal/memory-store.js'

const pair = () => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	return {
		publicKey: new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
		privateKey: new Uint8Array(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32))
	}
}
const mkResult = (reg, preKeyId) => ({
	creds: { identityKey: pair(), noiseKey: pair(), registrationId: reg },
	preKeys: [{ keyId: preKeyId, keyPair: pair() }],
	sessions: [],
	peerIdentities: [],
	senderKeys: [],
	appStateSyncKeys: [],
	appStateSyncVersions: [],
	lidMappings: [],
	report: []
})

test('control: a sequential second apply refuses bad-targets', async () => {
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	const targets = { credsStore, signalStore }
	await applyMigration(mkResult(111, 7), targets)
	await assert.rejects(applyMigration(mkResult(222, 9), targets), (err) => err && err.code === 'migration/bad-targets')
	assert.equal(await signalStore.loadPreKey(9), undefined)
})

test('a concurrent second apply refuses and never merges', async () => {
	const inner = new MemoryCredsStore()
	let loadCalls = 0
	let release
	const barrier = new Promise((resolve) => {
		release = resolve
	})
	const credsStore = {
		load: async () => {
			loadCalls += 1
			if (loadCalls === 1) await barrier
			return inner.load()
		},
		save: (c) => inner.save(c),
		clear: () => inner.clear(),
		loadPairingWindow: () => inner.loadPairingWindow(),
		savePairingWindow: (w) => inner.savePairingWindow(w),
		clearPairingWindow: () => inner.clearPairingWindow()
	}
	const signalStore = new InMemorySignalStore()
	const targets = { credsStore, signalStore }
	const rA = mkResult(111, 7)
	const rB = mkResult(222, 9)
	const pA = applyMigration(rA, targets)
	const pB = applyMigration(rB, targets)
	await assert.rejects(pB, (err) => err && err.code === 'migration/bad-targets', 'the overlapping apply refuses')
	release()
	await pA
	const creds = await inner.load()
	assert.equal(creds.registrationId, 111)
	const identity = await signalStore.loadIdentity()
	assert.ok(Buffer.from(identity.privateKey).equals(Buffer.from(rA.creds.identityKey.privateKey)), 'identity is A')
	assert.notEqual(await signalStore.loadPreKey(7), undefined, 'A pre-key present')
	assert.equal(await signalStore.loadPreKey(9), undefined, 'B pre-key never landed')
})
