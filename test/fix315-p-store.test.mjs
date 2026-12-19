// fix315-p-store.test.mjs — 3.0.15 regression tests (heartbeat
// run-2566, auth-state/store focus):
// - HB-975 add. 5: applyMigration pre-validation was looser than
//   the destination store (length-only / any non-empty bytes), so
//   whitespace entries and short keys were refused by the store
//   only AFTER creds/identity/registration had landed, and a
//   whitespace lidMapping linked outright.
// - HB-1018 add. 4: whitespace-only me.id/pairingCode crossed the
//   creds and migration boundaries, and whitespace id/author
//   crossed the status store.
// Fully offline: in-memory stores + a temp legacy dir only.

import assert from 'node:assert/strict'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { MemoryCredsStore, normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/convert.js'
import { extractStatusEntry, makeStatusStore } from '../dist/esm/services/status-store.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const b32 = (n) => new Uint8Array(32).fill(n)
const pub33 = () => {
	const key = new Uint8Array(33).fill(7)
	key[0] = 0x05
	return key
}
// HB-625 addendum 19 / HB-795 addendum 30: migration and
// normalize boundaries prove pair consistency and
// identity != noise, so the base fixtures are genuine pairs.
const genuineIdentity = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const genuineNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const genuineEphemeral = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const pair = () => ({ publicKey: genuineIdentity.publicKey.slice(1), privateKey: genuineIdentity.privateKey })
const noisePair = () => ({ publicKey: genuineNoise.publicKey.slice(1), privateKey: genuineNoise.privateKey })
const rawPair = () => ({ public: genuineIdentity.publicKey.slice(1), private: genuineIdentity.privateKey })
const rawNoisePair = () => ({ public: genuineNoise.publicKey.slice(1), private: genuineNoise.privateKey })
const baseCreds = () => ({ identityKey: pair(), noiseKey: noisePair(), registrationId: 1234 })
const baseResult = () => ({
	creds: baseCreds(),
	preKeys: [],
	sessions: [],
	peerIdentities: [],
	senderKeys: [],
	appStateSyncKeys: [],
	appStateSyncVersions: [],
	lidMappings: [],
	report: []
})
const hasCode = (code) => (err) => err?.code === code
const senderState = (overrides = {}) => ({
	keyId: 1,
	iteration: 0,
	chainKey: b32(3),
	signingPublicKey: pub33(),
	skippedMessageKeys: [],
	...overrides
})

const applyExpectingRefusal = async (mutate, withMap = false) => {
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	const links = []
	const result = baseResult()
	mutate(result)
	const targets = { credsStore, signalStore, ...(withMap ? { identityMap: { link: (a, b) => links.push([a, b]) } } : {}) }
	await assert.rejects(applyMigration(result, targets), hasCode('migration/bad-result'))
	assert.equal(await credsStore.load(), undefined, 'no creds landed')
	assert.equal(await signalStore.loadRegistrationId(), undefined, 'no registration landed')
	assert.equal(await signalStore.loadIdentity(), undefined, 'no identity landed')
	assert.deepEqual(links, [])
}

test('HB-975 add. 5: whitespace session/peer/sender entries refuse before any write', async () => {
	await applyExpectingRefusal((r) => {
		r.sessions = [{ address: ' ', serialized: '{"x":1}' }]
	})
	await applyExpectingRefusal((r) => {
		r.sessions = [{ address: '62812.1', serialized: '  \n' }]
	})
	await applyExpectingRefusal((r) => {
		r.peerIdentities = [{ identifier: ' ', identityKey: pub33() }]
	})
	await applyExpectingRefusal((r) => {
		r.senderKeys = [{ stateKey: ' ', state: senderState() }]
	})
	await applyExpectingRefusal(
		(r) => {
			r.lidMappings = [{ pnJid: ' ', lidJid: ' ' }]
		},
		true
	)
})

test('HB-975 add. 5: short sender/peer key material refuses before any write', async () => {
	await applyExpectingRefusal((r) => {
		r.peerIdentities = [{ identifier: '62812.1', identityKey: new Uint8Array([5]) }]
	})
	await applyExpectingRefusal((r) => {
		const badPrefix = pub33()
		badPrefix[0] = 0x04
		r.peerIdentities = [{ identifier: '62812.1', identityKey: badPrefix }]
	})
	await applyExpectingRefusal((r) => {
		r.senderKeys = [{ stateKey: 'g:62812.1', state: senderState({ chainKey: new Uint8Array([1]) }) }]
	})
	await applyExpectingRefusal((r) => {
		r.senderKeys = [{ stateKey: 'g:62812.1', state: senderState({ signingPublicKey: b32(9) }) }]
	})
	await applyExpectingRefusal((r) => {
		r.senderKeys = [{ stateKey: 'g:62812.1', state: senderState({ signingPrivateKey: new Uint8Array([1]) }) }]
	})
	await applyExpectingRefusal((r) => {
		r.senderKeys = [
			{
				stateKey: 'g:62812.1',
				state: senderState({ skippedMessageKeys: [{ iteration: 0, messageKey: new Uint8Array([1]) }] })
			}
		]
	})
})

test('HB-975 add. 5: a normal migration still applies in full', async () => {
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	const result = baseResult()
	const sessionSa = new InMemorySignalStore()
	const sessionSb = new InMemorySignalStore()
	const sessionA = new EngineSignalProvider(sessionSa)
	const sessionB = new EngineSignalProvider(sessionSb)
	const rawBundle = await sessionB.ownPreKeyBundle({ oneTimeCount: 1 })
await sessionA.processPeerBundle('628222', {
		registrationId: await sessionB.registrationId(),
		identityKey: (await sessionB.identityKeyPair()).publicKey,
		signedPreKey: { keyId: rawBundle.signedPreKey.keyId, publicKey: rawBundle.signedPreKey.keyPair.publicKey, signature: rawBundle.signedPreKey.signature },
		oneTimePreKey: { keyId: rawBundle.preKeys[0].keyId, publicKey: rawBundle.preKeys[0].keyPair.publicKey }
	})
	await sessionA.encryptForPeer('628222', new TextEncoder().encode('seed'))
	result.sessions = [{ address: '62812.1', serialized: await sessionSa.loadSession('628222.0') }]
	result.peerIdentities = [{ identifier: '62812.1', identityKey: pub33() }]
	// HB-625 add. 12: a normal migration carries a consistent
	// sender-key state, so the signing pair is a genuine one (a
	// provider identity pair) instead of two unrelated fills the
	// save boundary now refuses.
	const signing = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	result.senderKeys = [
		{
			stateKey: 'peer:120363001@g.us:62812.1',
			state: senderState({ signingPublicKey: signing.publicKey, signingPrivateKey: signing.privateKey })
		}
	]
	const summary = await applyMigration(result, { credsStore, signalStore })
	assert.equal(summary.sessions, 1)
	assert.equal(summary.peerIdentities, 1)
	assert.equal(summary.senderKeys, 1)
	assert.equal(await signalStore.loadRegistrationId(), 1234)
})

test('HB-1018 add. 4: whitespace me.id/pairingCode refuse at normalize and snapshot', () => {
	for (const extra of [{ me: { id: '  \n' } }, { me: { id: ' @s.whatsapp.net' } }, { pairingCode: '   ' }]) {
		assert.throws(
			() => normalizeCredentials({ identityKey: rawPair(), noiseKey: rawNoisePair(), registrationId: 1, ...extra }),
			hasCode('session/bad-credentials')
		)
	}
	for (const extra of [{ me: { id: ' ' } }, { pairingCode: ' \t' }]) {
		assert.throws(() => snapshotCredentials({ ...baseCreds(), ...extra }), hasCode('session/bad-credentials'))
	}
	// Batch 3.0.32 integration (HB-974 addendum 85): a `me`
	// beside a pairingCode is the provisional placeholder
	// (HB-611), not registered residue, so the healthy
	// control carries the complete staged set — code with
	// its ephemeral — instead of a code alone, which the
	// coherence boundary now refuses.
	const ok = normalizeCredentials({
		identityKey: rawPair(),
		noiseKey: rawNoisePair(),
		registrationId: 1,
		me: { id: '6281212@s.whatsapp.net' },
		pairingCode: 'ABCD1234',
		pairingEphemeralKeyPair: { public: genuineEphemeral.publicKey.slice(1), private: genuineEphemeral.privateKey }
	})
	assert.equal(ok.me.id, '6281212@s.whatsapp.net')
	assert.equal(ok.pairingCode, 'ABCD1234')
})

test('HB-1018 add. 4: whitespace status id/author never store or extract', () => {
	const store = makeStatusStore()
	assert.throws(
		() => store.saveStatus({ id: ' ', author: ' ', timestamp: 1, content: { conversation: 'x' } }),
		hasCode('runtime/status-invalid-entry')
	)
	assert.equal(store.size, 0)
	assert.equal(
		extractStatusEntry({ chatId: 'status@broadcast', id: ' ', from: ' ', timestamp: 1, content: { conversation: 'x' } }),
		undefined
	)
	const saved = store.saveStatus({ id: 'abc', author: '6281212@s.whatsapp.net', timestamp: 2, content: { conversation: 'x' } })
	assert.equal(saved.id, 'abc')
	assert.equal(store.size, 1)
})

test('HB-1018 add. 4: legacy conversion refuses a whitespace me.id', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'fix315-p-'))
	// HB-795 add. 43 (3.0.22): genuine pairs in the legacy
	// record, so the whitespace me.id — not pair consistency —
	// is the conversion refusal cause.
	await writeFile(
		join(dir, 'creds.json'),
		JSON.stringify({
			registered: true,
			registrationId: 42,
			signedIdentityKey: { public: Buffer.from(genuineIdentity.publicKey.slice(1)).toString('base64'), private: Buffer.from(genuineIdentity.privateKey).toString('base64') },
			noiseKey: { public: Buffer.from(genuineNoise.publicKey.slice(1)).toString('base64'), private: Buffer.from(genuineNoise.privateKey).toString('base64') },
			me: { id: ' @s.whatsapp.net' }
		})
	)
	await assert.rejects(convertLegacyAuthState(dir), hasCode('migration/bad-creds'))
})
