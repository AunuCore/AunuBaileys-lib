// fix320-g19.test.mjs — batch 3.0.20 group G19 regression tests:
// run-2724 (focus signal) items 445-450.
//
// HB-676 addendum 76: the local one-level settleThenable copies
// in signal let a two-level thenable orphan its level-2
// rejection as an unhandled rejection.
// HB-1004 addendum 150: Proxy typed-array/iterator, getter-flip
// and length-shadow residue in signal threw raw errors instead
// of the sites' structured verdicts (and a length-shadowed
// peer key ran key agreement over bytes outside the view).
// HB-975 addendum 48: an array was accepted as the
// ownPreKeyBundle options container.
// HB-982 addendum 72: the identity-bound sweep counted invalid
// enumeration entries against its examined budget, starving
// valid entries behind them; session-record parses ran without
// a length cap.
// HB-625 addendum 19: saveSession accepted deep session shapes
// the load guard refuses, overwriting healthy sessions.
// HB-1027 addendum 5: the one-time-key reuse slot was keyed by
// the verbatim peer-id spelling, not the canonical address.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	aesGcmEncrypt,
	ed25519Sign,
	ed25519Verify,
	generateEd25519KeyPair,
	generateX25519KeyPair,
	sha256,
	x25519SharedSecret
} from '../dist/esm/kernel/session/crypto.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { makeAuthStateFromStore, MemoryAuthKeyValueStore } from '../dist/esm/store/auth-state.js'

const enc = (text) => new TextEncoder().encode(text)
const dec = (bytes) => new TextDecoder().decode(bytes)

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))

const codeOf = (err) => err?.code

async function makePair() {
	const bobStore = new InMemorySignalStore()
	const bob = new EngineSignalProvider(bobStore)
	const bundle = await bob.ownPreKeyBundle({ oneTimeCount: 2 })
	const peerBundle = {
		registrationId: await bob.registrationId(),
		identityKey: (await bob.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	}
	const aliceStore = new InMemorySignalStore()
	const alice = new EngineSignalProvider(aliceStore)
	await alice.processPeerBundle('bob', peerBundle)
	return { alice, aliceStore, bob, bobStore, bundle, peerBundle }
}

async function genuineSession() {
	const { alice, bob, bobStore } = await makePair()
	const pk = await alice.encryptForPeer('bob', enc('hello'))
	await bob.decryptFromPeer('alice', pk.kind, pk.body)
	const genuine = await bobStore.loadSession('alice.0')
	assert.equal(typeof genuine, 'string')
	return { alice, bob, bobStore, genuine }
}

// ---- HB-676 addendum 76 -----------------------------------------------------

test('HB-676 addendum 76 fix320-thenable-two-level-signal: two-level thenables settle without orphaning', async () => {
	const evil1 = {
		then(res) {
			if (typeof res === 'function') res()
			return Promise.reject(new Error('lvl1'))
		}
	}
	const evil2 = {
		then(res) {
			if (typeof res === 'function') res()
			return {
				then(res2) {
					if (typeof res2 === 'function') res2()
					return Promise.reject(new Error('lvl2'))
				}
			}
		}
	}

	async function groupDecryptWithHook(hook) {
		const sender = new EngineSignalProvider(new InMemorySignalStore())
		const { distributionMessage } = await sender.createGroupSession('123@g.us')
		const ct = await sender.encryptForGroup('123@g.us', enc('hi'))
		const store = new InMemorySignalStore()
		const recv = new EngineSignalProvider(store, { onStoreFailure: hook })
		await recv.processGroupDistribution('123@g.us', 'alice', distributionMessage)
		store.saveSenderKeyState = async () => {
			throw new Error('store down')
		}
		return recv.decryptFromGroup('123@g.us', 'alice', ct)
	}

	let before = unhandled
	const pt = await groupDecryptWithHook(() => evil2)
	assert.equal(dec(pt), 'hi')
	await settle()
	assert.equal(unhandled - before, 0, 'onStoreFailure two-level thenable orphaned a rejection')

	before = unhandled
	await groupDecryptWithHook(() => evil1)
	await settle()
	assert.equal(unhandled - before, 0, 'onStoreFailure one-level thenable orphaned a rejection')

	before = unhandled
	await groupDecryptWithHook(() => Promise.reject(new Error('plain')))
	await settle()
	assert.equal(unhandled - before, 0, 'onStoreFailure rejected promise orphaned a rejection')

	// memory-store onEvict: 2001 genuine session saves evict the first.
	const { genuine } = await genuineSession()
	async function evictWith(hook) {
		const store = new InMemorySignalStore({ onEvict: hook })
		for (let i = 0; i < 2001; i += 1) {
			await store.saveSession(`peer${i}.1`, genuine)
		}
		return store.evictionCounts().session
	}

	before = unhandled
	assert.ok((await evictWith(() => evil2)) >= 1)
	await settle()
	assert.equal(unhandled - before, 0, 'onEvict two-level thenable orphaned a rejection')

	before = unhandled
	assert.ok((await evictWith(() => evil1)) >= 1)
	await settle()
	assert.equal(unhandled - before, 0, 'onEvict one-level thenable orphaned a rejection')
})

// ---- HB-1004 addendum 150 ---------------------------------------------------

test('HB-1004 addendum 150 fix320-proxy-signal-residue: Proxy views and iterators refuse structurally', async () => {
	const { alice, peerBundle } = await makePair()

	// Bundle identityKey as a Proxy view: structured invalid-bundle.
	await assert.rejects(
		alice.processPeerBundle('carol', { ...peerBundle, identityKey: new Proxy(new Uint8Array(peerBundle.identityKey), {}) }),
		(err) => codeOf(err) === 'signal/invalid-bundle'
	)
	// Control: a short plain key takes the same verdict.
	await assert.rejects(
		alice.processPeerBundle('carol', { ...peerBundle, identityKey: new Uint8Array(5) }),
		(err) => codeOf(err) === 'signal/invalid-bundle'
	)

	// Ciphertext body as a Proxy view: structured invalid-ciphertext.
	await assert.rejects(
		alice.decryptFromPeer('bob', 'msg', new Proxy(new Uint8Array(20).fill(0x33), {})),
		(err) => codeOf(err) === 'signal/invalid-ciphertext'
	)
	await assert.rejects(
		alice.decryptFromPeer('bob', 'msg', new Uint8Array(0)),
		(err) => codeOf(err) === 'signal/invalid-ciphertext'
	)

	// Plaintext as a Proxy view: structured invalid-argument.
	await assert.rejects(
		alice.encryptForPeer('bob', new Proxy(new Uint8Array(4), {})),
		(err) => codeOf(err) === 'signal/invalid-argument'
	)

	// Crypto primitives: intrinsic lengths, structured verdicts.
	const own = generateX25519KeyPair()
	assert.throws(
		() => x25519SharedSecret(own, new Proxy(new Uint8Array(32).fill(7), {})),
		(err) => codeOf(err) === 'session/bad-peer-key'
	)
	assert.throws(
		() => x25519SharedSecret(own, new Uint8Array(5)),
		(err) => codeOf(err) === 'session/bad-peer-key'
	)
	// Length-shadow: a 5-byte view claiming length 32 must not run DH.
	const shadow = new Uint8Array(5).fill(9)
	Object.defineProperty(shadow, 'length', { value: 32 })
	assert.throws(
		() => x25519SharedSecret(own, shadow),
		(err) => codeOf(err) === 'session/bad-peer-key'
	)
	// A genuine 32-byte peer key still agrees.
	assert.equal(x25519SharedSecret(own, generateX25519KeyPair().publicKey).length, 32)

	const ed = generateEd25519KeyPair()
	const sig = ed25519Sign(ed, enc('m'))
	assert.equal(ed25519Verify(new Proxy(new Uint8Array(ed.publicKey), {}), enc('m'), sig), false)
	assert.equal(ed25519Verify(ed.publicKey, enc('m'), new Uint8Array(64)), false)
	assert.equal(ed25519Verify(ed.publicKey, enc('m'), sig), true)

	assert.throws(
		() => aesGcmEncrypt(new Proxy(new Uint8Array(32), {}), new Uint8Array(12), enc('x')),
		(err) => codeOf(err) === 'session/bad-cipher-key'
	)
	assert.throws(
		() => aesGcmEncrypt(new Uint8Array(5), new Uint8Array(12), enc('x')),
		(err) => codeOf(err) === 'session/bad-cipher-key'
	)
	assert.throws(
		() => sha256(new Proxy(new Uint8Array(4), {})),
		(err) => codeOf(err) === 'session/sha256-failed'
	)
	assert.equal(sha256(new Uint8Array(4)).length, 32)

	// Proxy-array iteration that throws mid-walk.
	const throwArray = () =>
		new Proxy([1, 2], {
			get(target, prop, receiver) {
				if (prop === '0') throw new Error('iter boom')
				return Reflect.get(target, prop, receiver)
			}
		})

	// Store slots pin at construction (HB-975 addendum 53),
	// so hostile overrides land before the provider exists.
	const s8 = new InMemorySignalStore()
	s8.preKeyIds = async () => throwArray()
	const p8 = new EngineSignalProvider(s8)
	await assert.rejects(p8.ownPreKeyBundle({ oneTimeCount: 1 }), (err) => codeOf(err) === 'signal/corrupt-pre-key')
	const s8b = new InMemorySignalStore()
	s8b.preKeyIds = async () => ['x']
	const p8b = new EngineSignalProvider(s8b)
	await assert.rejects(p8b.ownPreKeyBundle({ oneTimeCount: 1 }), (err) => codeOf(err) === 'signal/corrupt-pre-key')

	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage } = await sender.createGroupSession('123@g.us')
	// HB-695 add. 12 supersedes the corrupt verdict here: a
	// shape-corrupt retired slot heals — the distribution
	// proceeds on the in-memory list and the slot is owed an
	// overwrite, instead of wedging the chain forever.
	const s9 = new InMemorySignalStore()
	s9.loadRetiredSenderKeyIds = async () => throwArray()
	const p9 = new EngineSignalProvider(s9)
	await p9.processGroupDistribution('123@g.us', 'alice', distributionMessage)
	const s9b = new InMemorySignalStore()
	s9b.loadRetiredSenderKeyIds = async () => ['x']
	const p9b = new EngineSignalProvider(s9b)
	await p9b.processGroupDistribution('123@g.us', 'alice', distributionMessage)

	const s10 = new InMemorySignalStore()
	await assert.rejects(s10.saveRetiredSenderKeyIds('peer:g:a.1', throwArray()), (err) => codeOf(err) === 'signal/invalid-record')
	await assert.rejects(s10.saveRetiredSenderKeyIds('peer:g:a.1', ['x']), (err) => codeOf(err) === 'signal/invalid-record')

	// adoptSignalStore getter-flip: the slot is pinned once, so a
	// getter that throws on a second read never gets one.
	let reads = 0
	const flipStore = new Proxy(new InMemorySignalStore(), {
		get(target, prop, receiver) {
			if (prop === 'signedPreKeyIds') {
				reads += 1
				if (reads >= 2) throw new Error('flip boom')
				return undefined
			}
			const value = Reflect.get(target, prop, receiver)
			return typeof value === 'function' ? value.bind(target) : value
		}
	})
	assert.doesNotThrow(() => new EngineSignalProvider(flipStore))
	assert.equal(reads, 1)

	const calmStore = new Proxy(new InMemorySignalStore(), {
		get(target, prop, receiver) {
			if (prop === 'signedPreKeyIds') return undefined
			const value = Reflect.get(target, prop, receiver)
			return typeof value === 'function' ? value.bind(target) : value
		}
	})
	assert.doesNotThrow(() => new EngineSignalProvider(calmStore))
})

// ---- HB-975 addendum 48 -----------------------------------------------------

test('HB-975 addendum 48 fix320-array-options-ownbundle: array options refuse as invalid-argument', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const arr = []
	arr.oneTimeCount = 1
	await assert.rejects(provider.ownPreKeyBundle(arr), (err) => codeOf(err) === 'signal/invalid-argument')
	await assert.rejects(provider.ownPreKeyBundle(null), (err) => codeOf(err) === 'signal/invalid-argument')
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundle.preKeys.length, 1)
})

// ---- HB-982 addendum 72 -----------------------------------------------------

test('HB-982 addendum 72 fix320-sweep-examined-filter: invalid head entries do not starve the sweep', async () => {
	async function sweepRun(sessionList, pinList) {
		const store = new InMemorySignalStore()
		const sessions = [...sessionList]
		const pins = [...pinList]
		const removedSessions = []
		const removedPins = []
		// Removals shrink the enumeration, like a real store.
		store.sessionAddresses = async () => [...sessions]
		store.removeSession = async (address) => {
			removedSessions.push(address)
			const index = sessions.indexOf(address)
			if (index >= 0) sessions.splice(index, 1)
		}
		store.peerIdentityIds = async () => [...pins]
		store.removePeerIdentity = async (identifier) => {
			removedPins.push(identifier)
			const index = pins.indexOf(identifier)
			if (index >= 0) pins.splice(index, 1)
		}
		const provider = new EngineSignalProvider(store)
		await provider.identityKeyPair()
		const donor = new EngineSignalProvider(new InMemorySignalStore())
		await provider.reseedIdentity({
			identity: await donor.identityKeyPair(),
			registrationId: await donor.registrationId()
		})
		return { removedSessions, removedPins }
	}

	const invalid = Array.from({ length: 10001 }, () => 42)
	const starved = await sweepRun([...invalid, 'bob.0'], [...invalid, 'alice.0'])
	assert.deepEqual(starved.removedSessions, ['bob.0'])
	assert.deepEqual(starved.removedPins, ['alice.0'])

	const validFirst = await sweepRun(['bob.0'], ['alice.0'])
	assert.deepEqual(validFirst.removedSessions, ['bob.0'])
	assert.deepEqual(validFirst.removedPins, ['alice.0'])

	const invalid9999 = Array.from({ length: 9999 }, () => 42)
	const withinBudget = await sweepRun([...invalid9999, 'bob.0'], [...invalid9999, 'alice.0'])
	assert.deepEqual(withinBudget.removedSessions, ['bob.0'])
	assert.deepEqual(withinBudget.removedPins, ['alice.0'])
})

test('HB-982 addendum 72 fix320-loadsession-parse-cap: oversize stored records refuse before parse', async () => {
	const { bob, bobStore, genuine } = await genuineSession()
	const origLoad = bobStore.loadSession.bind(bobStore)

	const ok = await bob.encryptForPeer('alice', enc('x'))
	assert.equal(ok.kind, 'msg')

	const padded = genuine + ' '.repeat(9 * 1024 * 1024)
	bobStore.loadSession = async () => padded
	await assert.rejects(bob.encryptForPeer('alice', enc('x')), (err) => codeOf(err) === 'signal/corrupt-session')
	assert.equal(await bob.peerSessionInfo('alice'), undefined)

	bobStore.loadSession = origLoad
	const after = await bob.encryptForPeer('alice', enc('ok'))
	assert.equal(after.kind, 'msg')
})

// ---- HB-625 addendum 19 -----------------------------------------------------

test('HB-625 addendum 19 fix320-savesession-deep-shape: deep shapes the load guard refuses are refused at save', async () => {
	const { bob, bobStore, genuine } = await genuineSession()

	async function expectRefused(label, serialized) {
		await assert.rejects(
			bobStore.saveSession('alice.0', serialized),
			(err) => codeOf(err) === 'signal/invalid-record',
			label
		)
		// The healthy slot survives every refused save.
		assert.equal(await bobStore.loadSession('alice.0'), genuine, label)
		const result = await bob.encryptForPeer('alice', enc('x'))
		assert.equal(result.kind, 'msg', label)
		// Encrypt advanced the ratchet; restore the captured record.
		await bobStore.saveSession('alice.0', genuine)
	}

	await expectRefused('entry-empty', JSON.stringify({ _sessions: { AAAA: {} } }))

	const many = {}
	for (let i = 0; i < 129; i += 1) many[`k${i}`] = {}
	await expectRefused('entries-129', JSON.stringify({ _sessions: many }))

	const closed0 = JSON.parse(genuine)
	Object.values(closed0._sessions)[0].indexInfo.closed = 0
	await expectRefused('closed-zero', JSON.stringify(closed0))

	const frac = JSON.parse(genuine)
	Object.values(Object.values(frac._sessions)[0]._chains)[0].chainKey.counter = 1.5
	await expectRefused('counter-fraction', JSON.stringify(frac))

	// Control: the genuine record re-saves and encrypts.
	await bobStore.saveSession('alice.0', genuine)
	const control = await bob.encryptForPeer('alice', enc('ok'))
	assert.equal(control.kind, 'msg')

	// The auth-state adapter refuses the same shapes.
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await assert.rejects(
		auth.signalStore.saveSession('alice.0', JSON.stringify({ _sessions: { AAAA: {} } })),
		(err) => codeOf(err) === 'auth-state/invalid-record'
	)
	await assert.rejects(
		auth.signalStore.saveSession('alice.0', JSON.stringify(closed0)),
		(err) => codeOf(err) === 'auth-state/invalid-record'
	)
	await auth.signalStore.saveSession('alice.0', genuine)
	assert.equal(await auth.signalStore.loadSession('alice.0'), genuine)
})

// ---- HB-1027 addendum 5 -----------------------------------------------------

test('HB-1027 addendum 5 fix320-reuse-slot-canonical: reuse slot keys by canonical address', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const options = { oneTimeCount: 1, reuseUnconsumedOneTimeKey: true }

	const b1 = await provider.ownPreKeyBundle({ ...options, reusePeerId: 'bob' })
	const b2 = await provider.ownPreKeyBundle({ ...options, reusePeerId: 'bob.0' })
	assert.equal(b2.preKeys[0].keyId, b1.preKeys[0].keyId)
	const b3 = await provider.ownPreKeyBundle({ ...options, reusePeerId: 'bob' })
	assert.equal(b3.preKeys[0].keyId, b1.preKeys[0].keyId)

	const n1 = await provider.ownPreKeyBundle({ ...options, reusePeerId: '00628222' })
	const n2 = await provider.ownPreKeyBundle({ ...options, reusePeerId: '628222' })
	assert.equal(n2.preKeys[0].keyId, n1.preKeys[0].keyId)
	const n3 = await provider.ownPreKeyBundle({ ...options, reusePeerId: '00628222' })
	assert.equal(n3.preKeys[0].keyId, n1.preKeys[0].keyId)

	// A different peer still mints its own key.
	const other = await provider.ownPreKeyBundle({ ...options, reusePeerId: 'carol' })
	assert.notEqual(other.preKeys[0].keyId, b1.preKeys[0].keyId)
})
