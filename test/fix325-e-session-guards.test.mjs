// fix325-e-session-guards.test.mjs — Batch 3.0.25
// regression tests (group E, signal):
// - HB-636 add. 40 (item 65): a session entry without
//   registrationId passed both guards and blinded
//   registration recovery exactly like regId 0.
// - HB-636 add. 41 (item 102): indexInfo.baseKeyType outside
//   {1,2} passed both guards; echoes and redeliveries took
//   wrong verdicts.
// - HB-905 add. 3 (item 199): peerSessionInfo reported a
//   session from a record whose non-open entry is outside
//   the load guard's closed domain.
// - HB-636 add. 44 (item 235): encryptForPeer with no record
//   answered generic encrypt-failed instead of no-session.
// - HB-570 add. 5 (item 234): processPeerBundle accepted our
//   own bundle as a peer bundle and pinned our identity.
// - HB-636 add. 42 (item 117): the decrypt pre-check drew
//   verdicts from chain counters outside the load domain.
// Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const A_PEER = '628111'
const B_PEER = '628222'
const enc = new TextEncoder()
const dec = new TextDecoder()

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

const bundleOf = async (provider) => {
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	return {
		registrationId: await provider.registrationId(),
		identityKey: (await provider.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	}
}

const wrapStore = (inner, overrides = {}) => ({
	loadIdentity: () => inner.loadIdentity(),
	saveIdentity: (v) => inner.saveIdentity(v),
	loadRegistrationId: () => inner.loadRegistrationId(),
	saveRegistrationId: (v) => inner.saveRegistrationId(v),
	loadPreKey: (id) => inner.loadPreKey(id),
	savePreKey: (r) => inner.savePreKey(r),
	removePreKey: (id) => inner.removePreKey(id),
	preKeyIds: () => inner.preKeyIds(),
	loadSignedPreKey: (id) => inner.loadSignedPreKey(id),
	saveSignedPreKey: (r) => inner.saveSignedPreKey(r),
	signedPreKeyIds: () => inner.signedPreKeyIds(),
	loadSession: (a) => inner.loadSession(a),
	saveSession: (a, s) => inner.saveSession(a, s),
	sessionAddresses: () => inner.sessionAddresses(),
	peerIdentityIds: () => inner.peerIdentityIds(),
	loadPeerIdentity: (id) => inner.loadPeerIdentity(id),
	savePeerIdentity: (id, k) => inner.savePeerIdentity(id, k),
	removeSession: (a) => inner.removeSession(a),
	removePeerIdentity: (id) => inner.removePeerIdentity(id),
	loadPreKeyHighWater: () => inner.loadPreKeyHighWater(),
	savePreKeyHighWater: (m) => inner.savePreKeyHighWater(m),
	loadSenderKeyState: (k) => inner.loadSenderKeyState(k),
	saveSenderKeyState: (k, s) => inner.saveSenderKeyState(k, s),
	senderKeyStateKeys: () => inner.senderKeyStateKeys(),
	loadRetiredSenderKeyIds: (k) => inner.loadRetiredSenderKeyIds(k),
	saveRetiredSenderKeyIds: (k, ids) => inner.saveRetiredSenderKeyIds(k, ids),
	loadGroupSenderKeyHolders: (g) => inner.loadGroupSenderKeyHolders(g),
	saveGroupSenderKeyHolders: (g, h) => inner.saveGroupSenderKeyHolders(g, h),
	loadSessionPruneTombstones: (a) => inner.loadSessionPruneTombstones(a),
	saveSessionPruneTombstones: (a, t) => inner.saveSessionPruneTombstones(a, t),
	...overrides
})

// A live A<->B session where A holds a current receiving
// chain for B, with A's stored record tamperable at load.
const livePair = async () => {
	const inner = new InMemorySignalStore()
	const tamper = { apply: undefined }
	const a = new EngineSignalProvider(
		wrapStore(inner, {
			loadSession: async (address) => {
				const raw = await inner.loadSession(address)
				if (raw === undefined || tamper.apply === undefined) return raw
				return tamper.apply(raw)
			}
		})
	)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const first = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, first.kind, first.body)), 'first')
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, reply.kind, reply.body)), 'reply')
	return { inner, tamper, a, b }
}

const tamperRecord = (raw, mutate) => {
	const record = JSON.parse(raw)
	const entry = Object.values(record._sessions)[0]
	mutate(entry, record)
	return JSON.stringify(record)
}

test('HB-636 add. 40: a session entry without registrationId is corrupt-session at load and refused at save', async () => {
	const { inner, tamper, a, b } = await livePair()
	const genuine = await inner.loadSession(`${B_PEER}.1`)
	const next = await b.encryptForPeer(A_PEER, enc.encode('next'))

	tamper.apply = (raw) =>
		tamperRecord(raw, (entry) => {
			delete entry.registrationId
		})
	// Pre-fix: decrypted fine while peerSessionInfo answered
	// unknown forever.
	assert.equal(await codeOf(() => a.decryptFromPeer(B_PEER, next.kind, next.body)), 'signal/corrupt-session')
	tamper.apply = undefined
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, next.kind, next.body)), 'next')

	const absent = tamperRecord(genuine, (entry) => {
		delete entry.registrationId
	})
	const store = new InMemorySignalStore()
	assert.equal(await codeOf(() => store.saveSession(`${B_PEER}.1`, absent)), 'signal/invalid-record')
})

test('HB-636 add. 41: baseKeyType outside {1,2} is corrupt-session at load and refused at save', async () => {
	const { inner, tamper, a, b } = await livePair()
	const genuine = await inner.loadSession(`${B_PEER}.1`)
	const next = await b.encryptForPeer(A_PEER, enc.encode('next'))

	for (const badType of [7, '1', 0]) {
		tamper.apply = (raw) =>
			tamperRecord(raw, (entry) => {
				entry.indexInfo.baseKeyType = badType
			})
		assert.equal(
			await codeOf(() => a.decryptFromPeer(B_PEER, next.kind, next.body)),
			'signal/corrupt-session',
			`baseKeyType ${JSON.stringify(badType)} takes the corrupt-session verdict`
		)
	}
	tamper.apply = undefined
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, next.kind, next.body)), 'next')

	const garbage = tamperRecord(genuine, (entry) => {
		entry.indexInfo.baseKeyType = 7
	})
	const store = new InMemorySignalStore()
	assert.equal(await codeOf(() => store.saveSession(`${B_PEER}.1`, garbage)), 'signal/invalid-record')
})

test('HB-636 add. 41: a pending-pre-key entry flipped to baseKeyType 2 is corrupt-session', async () => {
	const inner = new InMemorySignalStore()
	const tamper = { apply: undefined }
	const a = new EngineSignalProvider(
		wrapStore(inner, {
			loadSession: async (address) => {
				const raw = await inner.loadSession(address)
				if (raw === undefined || tamper.apply === undefined) return raw
				return tamper.apply(raw)
			}
		})
	)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	// A initiated: the entry carries pendingPreKey and type 1.
	const genuine = await inner.loadSession(`${B_PEER}.1`)
	const entry = Object.values(JSON.parse(genuine)._sessions)[0]
	assert.equal(entry.indexInfo.baseKeyType, 1)
	assert.ok(entry.pendingPreKey !== undefined)

	tamper.apply = (raw) =>
		tamperRecord(raw, (e) => {
			e.indexInfo.baseKeyType = 2
		})
	assert.equal(await codeOf(() => a.encryptForPeer(B_PEER, enc.encode('echo'))), 'signal/corrupt-session')
	tamper.apply = undefined
	const ok = await a.encryptForPeer(B_PEER, enc.encode('still-ok'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, ok.kind, ok.body)), 'still-ok')

	const flipped = tamperRecord(genuine, (e) => {
		e.indexInfo.baseKeyType = 2
	})
	const store = new InMemorySignalStore()
	assert.equal(await codeOf(() => store.saveSession(`${B_PEER}.1`, flipped)), 'signal/invalid-record')
})

test('HB-905 add. 3: peerSessionInfo answers unknown when a sibling entry is outside the closed domain', async () => {
	const { inner, a } = await livePair()
	const genuine = await inner.loadSession(`${B_PEER}.1`)
	const info = await a.peerSessionInfo(B_PEER)
	assert.ok(info !== undefined, 'control: the genuine record speaks')

	// Batch 3.0.26 amendment (item 20, HB-905 add. 6): a
	// closed sibling is judged against the load guard's
	// cheap domain — registrationId in [1, MAX],
	// baseKeyType in {1, 2}, and indexInfo.baseKey naming
	// its canonical map key (a real 33-byte prefixed
	// public key). The sibling therefore rides a genuine
	// minted public key, not a fill-byte string.
	const otherKey = Buffer.from(
		(await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()).publicKey
	).toString('base64')
	const withSibling = (closed) =>
		tamperRecord(genuine, (entry, record) => {
			const sibling = JSON.parse(JSON.stringify(entry))
			// A second entry under a different, well-formed map key.
			sibling.indexInfo.baseKey = otherKey
			sibling.indexInfo.closed = closed
			record._sessions[otherKey] = sibling
		})

	const store = new InMemorySignalStore()
	const reader = new EngineSignalProvider(store)
	await store.saveSession(`${B_PEER}.1`, genuine)
	assert.ok((await reader.peerSessionInfo(B_PEER)) !== undefined)
	// Seed the sibling records directly (the save guard now
	// refuses the corrupt one; peerSessionInfo reads raw).
	const innerStore = store
	await innerStore.saveSession(`${B_PEER}.1`, withSibling(1_700_000_000_000)).catch(() => undefined)
	// A valid closed sibling keeps the verdict.
	const reader2 = new EngineSignalProvider(
		wrapStore(new InMemorySignalStore(), {
			loadSession: async () => withSibling(1_700_000_000_000)
		})
	)
	assert.ok((await reader2.peerSessionInfo(B_PEER)) !== undefined, 'a valid closed sibling still speaks')

	for (const badClosed of [0, 1.5, 'closed']) {
		const corruptReader = new EngineSignalProvider(
			wrapStore(new InMemorySignalStore(), {
				loadSession: async () => withSibling(badClosed)
			})
		)
		// Pre-fix: the open entry was reported beside the
		// corrupt sibling.
		assert.equal(
			await corruptReader.peerSessionInfo(B_PEER),
			undefined,
			`closed=${JSON.stringify(badClosed)} sibling silences the introspection`
		)
	}
})

test('HB-636 add. 44: encryptForPeer without a session record answers no-session', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	// Pre-fix: signal/encrypt-failed ("No sessions").
	assert.equal(await codeOf(() => a.encryptForPeer(B_PEER, enc.encode('hello'))), 'signal/no-session')
})

test('HB-570 add. 5: our own bundle is refused as a peer bundle, leaving no session and no pin', async () => {
	const inner = new InMemorySignalStore()
	const a = new EngineSignalProvider(inner)
	const b = new EngineSignalProvider(new InMemorySignalStore())

	// Pre-fix: resolved, pinIsOurs=true, and the genuine peer
	// then wedged as identity-changed.
	const ownBundle = await bundleOf(a)
	assert.equal(await codeOf(() => a.processPeerBundle(B_PEER, ownBundle)), 'signal/invalid-bundle')
	assert.equal(await inner.loadSession(`${B_PEER}.1`), undefined)
	assert.equal(await inner.loadPeerIdentity(`${B_PEER}.1`), undefined)
	assert.equal(await codeOf(() => a.encryptForPeer(B_PEER, enc.encode('x'))), 'signal/no-session')

	// Control: the genuine peer bundle still lands and speaks.
	await a.processPeerBundle(B_PEER, await bundleOf(b))
	const first = await a.encryptForPeer(B_PEER, enc.encode('g-1'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, first.kind, first.body)), 'g-1')
})

test('HB-636 add. 42: a chain counter outside the load domain silences the pre-check into corrupt-session', async () => {
	const { tamper, a, b } = await livePair()
	const next = await b.encryptForPeer(A_PEER, enc.encode('next'))

	tamper.apply = (raw) =>
		tamperRecord(raw, (entry) => {
			const receiving = Object.values(entry._chains).find((chain) => chain.chainType === 2)
			receiving.chainKey.counter = -5
			delete receiving.chainKey.key
		})
	// Pre-fix: signal/invalid-ciphertext (the pre-check read
	// the -5 counter as a closed chain and ack-dropped the
	// genuine message permanently).
	assert.equal(await codeOf(() => a.decryptFromPeer(B_PEER, next.kind, next.body)), 'signal/corrupt-session')
	tamper.apply = undefined
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, next.kind, next.body)), 'next')
})
