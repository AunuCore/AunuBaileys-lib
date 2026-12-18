// fix328-fix1214 — HB-627 addendum 29: the legacy converter
// dropped a corrupt skipped sender-key entry (valid
// iteration, unusable seed) without recording the eviction,
// so a redelivery at that iteration classified as a replay
// instead of drawing redistribution. The dropped iteration
// now lands in the evicted ranges. The trial fails without
// the fix; controls pin the intact and evicted-recorded
// classifications.

import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { MemoryCredsStore, generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const GROUP = '120363000000000000@g.us'
const senderStore = new InMemorySignalStore()
const senderProvider = new EngineSignalProvider(senderStore)
const created = await senderProvider.createGroupSession(GROUP)
const bodies = []
for (let i = 0; i < 6; i += 1) {
	bodies.push(await senderProvider.encryptForGroup(GROUP, new TextEncoder().encode(`msg-${i}`)))
}
const receiverStore = new InMemorySignalStore()
const receiverProvider = new EngineSignalProvider(receiverStore)
await receiverProvider.processGroupDistribution(GROUP, '628222', created.distributionMessage)
await receiverProvider.decryptFromGroup(GROUP, '628222', bodies[5])
const receiverKeys = await receiverStore.senderKeyStateKeys()
const receiverState = await receiverStore.loadSenderKeyState(receiverKeys[0])

const b64 = (bytes) => Buffer.from(bytes).toString('base64')
const legacyDir = (skippedEntries) => {
	const dir = mkdtempSync(join(tmpdir(), 'fix328-1214-'))
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	writeFileSync(join(dir, 'creds.json'), JSON.stringify({
		registered: true,
		signedIdentityKey: { public: b64(identity.publicKey), private: b64(identity.privateKey) },
		noiseKey: { public: b64(noise.publicKey), private: b64(noise.privateKey) },
		registrationId: 4242,
		me: { id: '628111@s.whatsapp.net', name: 'Probe' }
	}))
	writeFileSync(join(dir, `sender-key-${GROUP}__628222@s.whatsapp.net.json`), JSON.stringify({
		senderKeyId: receiverState.keyId,
		senderChainKey: { iteration: receiverState.iteration, seed: b64(receiverState.chainKey) },
		senderSigningKey: { public: b64(receiverState.signingPublicKey) },
		senderMessageKeys: skippedEntries
	}))
	return dir
}
const genuineSkipped = receiverState.skippedMessageKeys.map((e) => ({ iteration: e.iteration, seed: b64(e.messageKey) }))

test('fix1214: a corrupt skipped seed records its iteration as evicted', async () => {
	const corrupted = genuineSkipped.map((e) =>
		e.iteration === 3 ? { iteration: 3, seed: b64(receiverState.skippedMessageKeys.find((s) => s.iteration === 3).messageKey.subarray(0, 31)) } : e
	)
	const result = await convertLegacyAuthState(legacyDir(corrupted))
	assert.equal(result.senderKeys.length, 1)
	const state = result.senderKeys[0].state
	assert.deepEqual(state.skippedMessageKeys.map((e) => e.iteration), [0, 1, 2, 4])
	assert.deepEqual(state.skippedEvictedRanges, [{ from: 3, through: 3 }])

	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	await applyMigration(result, { credsStore, signalStore })
	const migratedProvider = new EngineSignalProvider(signalStore)
	await assert.rejects(
		() => migratedProvider.decryptFromGroup(GROUP, '628222.0', bodies[3]),
		(err) => err.code === 'signal/no-sender-key'
	)
})

test('fix1214 control: the intact conversion still decrypts the late message', async () => {
	const result = await convertLegacyAuthState(legacyDir(genuineSkipped))
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	await applyMigration(result, { credsStore, signalStore })
	const migratedProvider = new EngineSignalProvider(signalStore)
	const plain = await migratedProvider.decryptFromGroup(GROUP, '628222.0', bodies[3])
	assert.equal(new TextDecoder().decode(plain), 'msg-3')
})
