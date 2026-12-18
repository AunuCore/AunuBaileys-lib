// fix326-b3-session-text-verdicts.test.mjs — batch 3.0.26
// B3 item 32 (HB-1015 addendum 37), envelope facet: session
// text with a foreign envelope key was corrupt to the
// auth-state adapter but healthy to the memory store and to
// migration pre-validation. The shared consistency guard now
// closes the envelope key set, so every boundary answers
// the same verdict. (The duplicate-key pre-validation facet
// lives in the migration converter's pre-validation parse
// and is parked for that file's owner; see the batch
// report.)

import assert from 'node:assert/strict'
import test from 'node:test'

import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'
import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
const enc = new TextEncoder()

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err && typeof err.code === 'string' ? err.code : `RAW:${String(err)}`
	}
}

const signedIdByProvider = new WeakMap()
const bundleFor = async (provider, preKeyStart = 500) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signedId = (signedIdByProvider.get(provider) ?? 0) + 1
	signedIdByProvider.set(provider, signedId)
	const signed = await provider.generateSignedPreKey(signedId)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

const genuineSessionText = async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const bStore = new InMemorySignalStore()
	const b = new EngineSignalProvider(bStore)
	await a.processPeerBundle(B_PEER, await bundleFor(b))
	await b.processPeerBundle(A_PEER, await bundleFor(a, 600))
	const m0 = await a.encryptForPeer(B_PEER, enc.encode('m0'))
	await b.decryptFromPeer(A_PEER, m0.kind, m0.body)
	const text = await bStore.loadSession(`${A_PEER}.0`)
	assert.ok(text)
	return text
}

test('item 32: the memory store refuses a foreign envelope key at saveSession', async () => {
	const genuine = await genuineSessionText()
	const record = JSON.parse(genuine)
	record.foreignEnvelopeKey = 1
	const store = new InMemorySignalStore()
	assert.equal(await codeOf(() => store.saveSession(`${A_PEER}.1`, JSON.stringify(record))), 'signal/invalid-record')
	assert.equal(await store.loadSession(`${A_PEER}.1`), undefined, 'nothing landed')
})

test('item 32 control: the genuine envelope still saves in the memory store', async () => {
	const genuine = await genuineSessionText()
	const store = new InMemorySignalStore()
	await store.saveSession(`${A_PEER}.1`, genuine)
	assert.equal(await store.loadSession(`${A_PEER}.1`), genuine)
})

test('item 32: migration pre-validation refuses a foreign envelope key before any write', async () => {
	const genuine = await genuineSessionText()
	const record = JSON.parse(genuine)
	record.foreignEnvelopeKey = 1
	const fs = await import('node:fs/promises')
	const os = await import('node:os')
	const path = await import('node:path')
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix326-b3-'))
	let converted
	try {
		await fs.writeFile(path.join(dir, 'creds.json'), await fs.readFile(new URL('./fixtures/migration/legacy-auth/creds.json', import.meta.url), 'utf8'))
		converted = await convertLegacyAuthState(dir)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
	const result = {
		...converted,
		sessions: [{ address: `${A_PEER}.1`, serialized: JSON.stringify(record) }]
	}
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const applied = await codeOf(() =>
		applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: auth.signalStore })
	)
	assert.notEqual(applied, 'NO-THROW', 'the foreign envelope is refused at pre-validation')
	assert.equal(await auth.signalStore.loadSession(`${A_PEER}.1`), undefined, 'no partial apply landed')
	assert.equal(await auth.signalStore.loadIdentity(), undefined, 'creds/identity never landed either')
})

test('item 32: migration pre-validation refuses a duplicate-key session text before any write', async () => {
	const genuine = await genuineSessionText()
	// Duplicate top-level key: JSON.parse keeps the last
	// value, so the last-wins form is the genuine record —
	// consistent, yet the stored text carries two verdicts.
	const dupKey = `{"version":0,${genuine.slice(1)}`
	assert.equal(JSON.parse(dupKey).version, JSON.parse(genuine).version)
	const fs = await import('node:fs/promises')
	const os = await import('node:os')
	const path = await import('node:path')
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix326-b3-'))
	let converted
	try {
		await fs.writeFile(path.join(dir, 'creds.json'), await fs.readFile(new URL('./fixtures/migration/legacy-auth/creds.json', import.meta.url), 'utf8'))
		converted = await convertLegacyAuthState(dir)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
	const result = {
		...converted,
		sessions: [{ address: `${A_PEER}.1`, serialized: dupKey }]
	}
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const applied = await codeOf(() =>
		applyMigration(result, { credsStore: new MemoryCredsStore(), signalStore: auth.signalStore })
	)
	assert.notEqual(applied, 'NO-THROW', 'the duplicate-key text is refused at pre-validation')
	assert.equal(await auth.signalStore.loadSession(`${A_PEER}.1`), undefined, 'no partial apply landed')
	assert.equal(await auth.signalStore.loadIdentity(), undefined, 'creds/identity never landed either')
})
