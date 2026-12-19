// fix330-fix1390 — HB-982 addendum 177: refused VALUES (not
// keys) on the signal surface echoed whole into SignalError
// messages and contexts — generatePreKeys start/count, the
// signed pre-key mint, the bundle count, the seed registration
// id, the ciphertext kind, the store's pre-key/signed id
// enumerations and high-water mark, the memory store's id
// refusals, and IdentityMap's max-entries bound. A 100.000-char
// host value became a 100.000-char error. Every echo is now
// capped at 512 well-formed code units.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IdentityMap } from '../dist/esm/identity/identity.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const LONG = 'v'.repeat(100_000)
const PEER = '628222'

const captureAsync = async (fn) => {
	try {
		await fn()
	} catch (err) {
		return err
	}
	throw new Error('expected a throw')
}
const capture = (fn) => {
	try {
		fn()
	} catch (err) {
		return err
	}
	throw new Error('expected a throw')
}

const assertCapped = (err, label) => {
	assert.ok(err.message.length <= 700, `${label}: message capped (got ${err.message.length})`)
	assert.ok(!err.message.includes(LONG), `${label}: the whole value does not ride into the message`)
	for (const [field, value] of Object.entries(err.context ?? {})) {
		if (typeof value === 'string') {
			assert.ok(value.length <= 512, `${label}: context ${field} capped at 512 (got ${value.length})`)
		}
	}
}

test('HB-982 add. 177: generatePreKeys start/count echoes are capped', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	assertCapped(await captureAsync(() => provider.generatePreKeys(LONG, 1)), 'startId')
	assertCapped(await captureAsync(() => provider.generatePreKeys(1, LONG)), 'count')
})

test('HB-982 add. 177: generateSignedPreKey echo is capped', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	assertCapped(await captureAsync(() => provider.generateSignedPreKey(LONG)), 'signed keyId')
})

test('HB-982 add. 177: ownPreKeyBundle count echo is capped', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	assertCapped(await captureAsync(() => provider.ownPreKeyBundle({ oneTimeCount: LONG })), 'bundle count')
})

test('HB-982 add. 177: seed registration echo is capped', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await provider.identityKeyPair()
	assertCapped(
		await captureAsync(() => provider.seedIdentity({ identity, registrationId: LONG })),
		'seed registration'
	)
})

test('HB-982 add. 177: unknown ciphertext kind echo is capped', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	assertCapped(await captureAsync(() => provider.decryptFromPeer(PEER, LONG, new Uint8Array([1]))), 'kind')
})

test('HB-982 add. 177: store id enumeration and high-water echoes are capped', async () => {
	const base = new InMemorySignalStore()
	const badIds = new EngineSignalProvider({
		...Object.getPrototypeOf(base),
		loadIdentity: (...a) => base.loadIdentity(...a),
		saveIdentity: (...a) => base.saveIdentity(...a),
		loadRegistrationId: (...a) => base.loadRegistrationId(...a),
		saveRegistrationId: (...a) => base.saveRegistrationId(...a),
		loadPreKey: (...a) => base.loadPreKey(...a),
		savePreKey: (...a) => base.savePreKey(...a),
		removePreKey: (...a) => base.removePreKey(...a),
		preKeyIds: async () => [LONG],
		loadSignedPreKey: (...a) => base.loadSignedPreKey(...a),
		saveSignedPreKey: (...a) => base.saveSignedPreKey(...a),
		loadSession: (...a) => base.loadSession(...a),
		saveSession: (...a) => base.saveSession(...a),
		loadPeerIdentity: (...a) => base.loadPeerIdentity(...a),
		savePeerIdentity: (...a) => base.savePeerIdentity(...a),
		loadSenderKeyState: (...a) => base.loadSenderKeyState(...a),
		saveSenderKeyState: (...a) => base.saveSenderKeyState(...a)
	})
	assertCapped(await captureAsync(() => badIds.generatePreKeys(1, 1)), 'preKeyIds')

	const store2 = new InMemorySignalStore()
	store2.loadPreKeyHighWater = async () => LONG
	const markProvider = new EngineSignalProvider(store2)
	assertCapped(await captureAsync(() => markProvider.generatePreKeys(1, 1)), 'highWater')
})

test('HB-982 add. 177: memory-store id refusal echo is capped', async () => {
	const store = new InMemorySignalStore()
	assertCapped(await captureAsync(() => store.loadPreKey(LONG)), 'memory request id')
})

test('HB-982 add. 177: IdentityMap max-entries echo is capped', () => {
	assertCapped(capture(() => new IdentityMap(LONG)), 'IdentityMap maxEntries')
})

test('HB-982 add. 177: short refused values still echo verbatim', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const err = await captureAsync(() => provider.generatePreKeys('abc', 1))
	assert.equal(err.context?.startId, 'abc')
	const kindErr = await captureAsync(() => provider.decryptFromPeer(PEER, 'bogus', new Uint8Array([1])))
	assert.ok(kindErr.message.includes('"bogus"'))
})
