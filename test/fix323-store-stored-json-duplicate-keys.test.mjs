// fix323-store-stored-json-duplicate-keys.test.mjs — Batch
// 3.0.23 regression tests (group F1, store/auth):
// - HB-1015 add. 25: duplicate JSON keys in a stored record
//   resolved last-wins silently — the first value vanished
//   and two readers with different duplicate policies read
//   different facts from the same bytes. No writer in this
//   tree can produce a duplicate key, so every stored parse
//   (adapter records, the single-file store) now refuses
//   them as corruption, escapes decoded so "keyId" and
//   "key\u0049d" collide like they do in the parsed object.
// Fully offline.

import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { normalizeCredentials } from '../dist/esm/kernel/session/creds.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryAuthKeyValueStore, SingleFileKeyValueStore, makeAuthStateFromStore } from '../dist/esm/store/index.js'

const rejectsWithCode = async (promise, code, messagePart) => {
	await assert.rejects(promise, (err) => {
		assert.ok(!(err instanceof TypeError), `expected a structured error, got raw TypeError: ${err.message}`)
		assert.equal(err.code, code)
		if (messagePart !== undefined) {
			assert.ok(err.message.includes(messagePart), `expected message to mention ${messagePart}: ${err.message}`)
		}

		return true
	})
}

const genuineCreds = async () => {
	const identity = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const noise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	return normalizeCredentials({
		identityKey: { public: identity.publicKey.slice(1), private: identity.privateKey },
		noiseKey: { public: noise.publicKey.slice(1), private: noise.privateKey },
		registrationId: 7
	})
}

test('HB-1015 add.25: a single-file store with a duplicate entry key refuses as corrupt-file', async () => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix323-store-'))
	try {
		const file = path.join(dir, 'auth.json')
		await fs.writeFile(file, '{"version":1,"entries":{"k":"first","k":"second"}}')
		await rejectsWithCode(new SingleFileKeyValueStore(file).get('k'), 'auth-state/corrupt-file', 'duplicate')

		await fs.writeFile(file, '{"version":1,"entries":{"k":"only"}}')
		assert.equal(await new SingleFileKeyValueStore(file).get('k'), 'only', 'the single-key control loads')
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
})

test('HB-1015 add.25: stored creds with a duplicate registrationId refuse as corrupt', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	await auth.credsStore.save(await genuineCreds())
	const stored = await backend.get('default:creds')
	assert.ok(stored.includes('"registrationId":7'))

	const tampered = stored.replace('"registrationId":7', '"registrationId":7,"registrationId":9')
	await backend.set('default:creds', tampered)
	await rejectsWithCode(makeAuthStateFromStore(backend).credsStore.load(), 'auth-state/corrupt-record', 'duplicate')

	await backend.set('default:creds', stored)
	const loaded = await makeAuthStateFromStore(backend).credsStore.load()
	assert.equal(loaded.registrationId, 7, 'the untampered control loads')
})

test('HB-1015 add.25: duplicate, escaped-equivalent and nested keys refuse in holders records', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	const seed = (text) => backend.set('default:group-sender-key-holders:g1', text)

	await seed('{"keyId":1,"keyId":2,"holders":[]}')
	await rejectsWithCode(auth.signalStore.loadGroupSenderKeyHolders('g1'), 'auth-state/corrupt-record', 'duplicate')

	await seed('{"keyId":1,"key\\u0049d":2,"holders":[]}')
	await rejectsWithCode(auth.signalStore.loadGroupSenderKeyHolders('g1'), 'auth-state/corrupt-record', 'duplicate')

	await seed('{"keyId":1,"holders":[],"meta":{"x":1,"x":2}}')
	await rejectsWithCode(auth.signalStore.loadGroupSenderKeyHolders('g1'), 'auth-state/corrupt-record', 'duplicate')

	// Batch 3.0.27 (HB-729 add.47): holders must be canonical
	// peer ids, so the braces-in-a-string control rides a
	// canonical holder; a non-canonical holder string now
	// refuses as a corrupt record on its own.
	await seed('{"keyId":1,"holders":["628111.1"]}')
	const loaded = await auth.signalStore.loadGroupSenderKeyHolders('g1')
	assert.equal(loaded.keyId, 1, 'braces inside a string value are not keys')
	assert.deepEqual(loaded.holders, ['628111.1'])
	await seed('{"keyId":1,"holders":["a{\\"x\\":1}"]}')
	await rejectsWithCode(auth.signalStore.loadGroupSenderKeyHolders('g1'), 'auth-state/corrupt-record', 'holder')
})

test('HB-1015 add.25: duplicate keys refuse in stored session and tombstone texts', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)

	await backend.set('default:session:628111.1', '{"_sessions":{},"_sessions":{}}')
	await rejectsWithCode(auth.signalStore.loadSession('628111.1'), 'auth-state/corrupt-record', 'duplicate')

	await backend.set(
		'default:session-prune-tombstones:628111.1',
		'[{"chainId":"c1","chainId":"c2","evictedThrough":1,"wholeChain":false}]'
	)
	await rejectsWithCode(auth.signalStore.loadSessionPruneTombstones('628111.1'), 'auth-state/corrupt-record', 'duplicate')
})

test('HB-1015 add.25: saveSession refuses a duplicate-key text the load side would refuse', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await rejectsWithCode(
		auth.signalStore.saveSession('628111.1', '{"_sessions":{},"_sessions":{}}'),
		'auth-state/invalid-record',
		'duplicate'
	)
})
