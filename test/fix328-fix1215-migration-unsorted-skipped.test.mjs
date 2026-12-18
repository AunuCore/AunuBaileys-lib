// fix328-fix1215 — HB-975 addendum 86: an unsorted skipped
// sender-key list within the 200 cap rejected the whole
// state at the converter's consistency guard, although the
// over-cap branch sorted and salvaged the same entries.
// The converter now sorts before the guard. The trial
// fails without the fix; the sorted control pins the
// salvage.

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
	const dir = mkdtempSync(join(tmpdir(), 'fix328-1215-'))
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

test('fix1215: unsorted skipped entries salvage instead of rejecting the state', async () => {
	const unsorted = [...genuineSkipped].reverse()
	const result = await convertLegacyAuthState(legacyDir(unsorted))
	assert.equal(result.senderKeys.length, 1)
	const line = result.report.find((r) => r.component.startsWith('sender-key'))
	assert.equal(line.status, 'moved')
	assert.deepEqual(result.senderKeys[0].state.skippedMessageKeys.map((e) => e.iteration), [0, 1, 2, 3, 4])

	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	await applyMigration(result, { credsStore, signalStore })
	const migratedProvider = new EngineSignalProvider(signalStore)
	const plain = await migratedProvider.decryptFromGroup(GROUP, '628222.0', bodies[3])
	assert.equal(new TextDecoder().decode(plain), 'msg-3')
})

test('fix1215 control: sorted skipped entries move as before', async () => {
	const result = await convertLegacyAuthState(legacyDir(genuineSkipped))
	assert.equal(result.senderKeys.length, 1)
	assert.equal(result.report.find((r) => r.component.startsWith('sender-key')).status, 'moved')
})
