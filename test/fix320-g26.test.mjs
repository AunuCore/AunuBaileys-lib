// fix320-g26.test.mjs — batch 3.0.20 group G26 (run-2731, signal focus)
// regressions: iterator step reads escaping the sender-key state
// guard raw, non-canonical group JID userparts opening ghost
// sender-key chains, required SignalStore slots never validated at
// construction, and session-record pre-check/restore parses running
// without the size cap or examined budget. Fully offline against
// in-memory stores.

import assert from 'node:assert/strict'
import test from 'node:test'

import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'

const codeOf = async (fn) => {
	try {
		await fn()
		return 'RESOLVED'
	} catch (err) {
		return err && err.code ? err.code : `NONE:${err && err.constructor ? err.constructor.name : typeof err}`
	}
}

// HB-1004 addendum 157: a custom skippedMessageKeys iterator whose
// step.done / step.value getters throw (or whose next() answers
// null) used to escape assertSenderKeyState as a raw Error/TypeError
// with no code; the guard must answer corrupt-sender-key-state.
test('HB-1004 add. 157: throwing iterator step reads refuse as corrupt-sender-key-state', async () => {
	const base = new InMemorySignalStore()
	const maker = new EngineSignalProvider(base)
	await maker.createGroupSession('gA')
	const good = await base.loadSenderKeyState('own:gA')
	const wrap = (skipped) => {
		const store = new InMemorySignalStore()
		const orig = store.loadSenderKeyState.bind(store)
		store.loadSenderKeyState = async (k) => (k === 'own:gA' ? { ...good, skippedMessageKeys: skipped } : orig(k))
		return new EngineSignalProvider(store)
	}
	const evilDone = [0]
	evilDone[Symbol.iterator] = () => ({
		next: () => ({
			get done() {
				throw new Error('done boom')
			},
			value: undefined
		})
	})
	const evilValue = [0]
	evilValue[Symbol.iterator] = () => ({
		next: () => ({
			done: false,
			get value() {
				throw new Error('value boom')
			}
		})
	})
	const evilNull = [0]
	evilNull[Symbol.iterator] = () => ({ next: () => null })
	const evilNext = [0]
	evilNext[Symbol.iterator] = () => ({
		next: () => {
			throw new Error('next boom')
		}
	})
	for (const evil of [evilDone, evilValue, evilNull, evilNext]) {
		assert.equal(
			await codeOf(() => wrap(evil).encryptForGroup('gA', new Uint8Array([1]))),
			'signal/corrupt-sender-key-state'
		)
	}
	// Controls: a plain empty skipped list encrypts, and a plain
	// malformed entry keeps the same structured verdict.
	assert.equal(await codeOf(() => wrap([]).encryptForGroup('gA', new Uint8Array([1]))), 'RESOLVED')
	assert.equal(
		await codeOf(() => wrap([{ iteration: 99, messageKey: new Uint8Array(32) }]).encryptForGroup('gA', new Uint8Array([1]))),
		'signal/corrupt-sender-key-state'
	)
})

// HB-849 addendum 8: a JID-shaped groupId must carry a canonical
// decimal userpart — leading-zero, device-suffixed and non-digit
// spellings used to open sender-key state under ghost spellings the
// canonical lookup could never hit.
test('HB-849 add. 8: non-canonical group JID userparts refuse as invalid-group-id', async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage } = await alice.createGroupSession('123@g.us')
	const ct = await alice.encryptForGroup('123@g.us', new TextEncoder().encode('hi'))
	assert.equal(
		await codeOf(() => bob.processGroupDistribution('00123@g.us', 'alice', distributionMessage)),
		'signal/invalid-group-id'
	)
	assert.equal(await codeOf(() => alice.createGroupSession('123:5@g.us')), 'signal/invalid-group-id')
	assert.equal(await codeOf(() => alice.createGroupSession('abc@g.us')), 'signal/invalid-group-id')
	assert.equal(await codeOf(() => alice.createGroupSession('00123-456@g.us')), 'signal/invalid-group-id')
	// Controls: the canonical spelling and the legacy
	// creator-timestamp hyphen form still work end to end, and a
	// bare host-chosen id stays opaque.
	await bob.processGroupDistribution('123@g.us', 'alice', distributionMessage)
	assert.equal(new TextDecoder().decode(await bob.decryptFromGroup('123@g.us', 'alice', ct)), 'hi')
	assert.equal(await codeOf(() => alice.createGroupSession('123-456@g.us')), 'RESOLVED')
	assert.equal(await codeOf(() => alice.createGroupSession('host-chosen')), 'RESOLVED')
	assert.equal(await codeOf(() => alice.createGroupSession('999@newsletter')), 'signal/invalid-group-id')
})

// HB-975 addendum 53: the 16 required SignalStore slots were never
// validated — an empty or non-function store constructed cleanly
// and failed generically at the first operation. Construction must
// refuse with invalid-argument, like the optional slots.
test('HB-975 add. 53: missing or non-function required store slots refuse at construction', async () => {
	assert.equal(await codeOf(async () => new EngineSignalProvider({})), 'signal/invalid-argument')
	const nonFn = new InMemorySignalStore()
	nonFn.loadIdentity = 42
	assert.equal(await codeOf(async () => new EngineSignalProvider(nonFn)), 'signal/invalid-argument')
	const missing = new InMemorySignalStore()
	missing.saveSession = undefined
	assert.equal(await codeOf(async () => new EngineSignalProvider(missing)), 'signal/invalid-argument')
	const getterStore = new InMemorySignalStore()
	Object.defineProperty(getterStore, 'loadIdentity', {
		get() {
			throw new Error('slot boom')
		}
	})
	assert.equal(await codeOf(async () => new EngineSignalProvider(getterStore)), 'signal/invalid-argument')
	// Controls: a complete store constructs and serves, and an
	// optional non-function slot keeps its earlier verdict.
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	assert.equal((await provider.identityKeyPair()).publicKey.length, 33)
	const optStore = new InMemorySignalStore()
	optStore.signedPreKeyIds = 42
	assert.equal(await codeOf(async () => new EngineSignalProvider(optStore)), 'signal/invalid-argument')
})

// HB-982 addendum 79: the decrypt pre-check parsed and scanned a
// stored session record without the 8 MiB cap or the 128-entry
// examined budget, the encrypt pre-check scanned unbounded, and
// restore parsed both records uncapped. Past the cap/budget the
// pre-checks must stay silent so the load guard classifies the
// record (corrupt-session) instead of the pre-check's verdict.
test('HB-982 add. 79: session pre-checks honour the size cap and examined budget', async () => {
	const varint = (n) => {
		const out = []
		let v = n
		do {
			let b = v % 128
			v = Math.floor(v / 128)
			if (v > 0) b |= 0x80
			out.push(b)
		} while (v > 0)
		return out
	}
	const lenField = (field, bytes) => [field * 8 + 2, ...varint(bytes.length), ...bytes]
	const varField = (field, n) => [field * 8, ...varint(n)]
	const mkBody = (eph, counter) =>
		new Uint8Array([0x33, ...lenField(1, eph), ...varField(2, counter), ...lenField(4, [9]), 0, 0, 0, 0, 0, 0, 0, 0])
	const storeWith = (recordText) => {
		const store = new InMemorySignalStore()
		store.loadSession = async () => recordText
		return new EngineSignalProvider(store)
	}
	const probe = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await probe.ownPreKeyBundle({ oneTimeCount: 1 })
	const eph = bundle.signedPreKey.keyPair.publicKey
	const ephId = Buffer.from(eph).toString('base64')
	// Batch 3.0.23: the load guard judges chain shape too, so
	// the match entry carries a well-formed chain key.
	const matchEntry = {
		indexInfo: { closed: -1 },
		_chains: { [ephId]: { chainType: 2, chainKey: { counter: 0, key: Buffer.alloc(32, 7).toString('base64') }, messageKeys: {} } }
	}
	const buildRecord = (filler, withMatch, pad) => {
		const sessions = {}
		for (let i = 0; i < filler; i++) sessions[`f${i}`] = {}
		if (withMatch) sessions['match'] = matchEntry
		return JSON.stringify({ _sessions: sessions }) + ' '.repeat(pad)
	}
	const body = mkBody(eph, 5)
	// Oversize record with a closed-chain match at the tail: the
	// pre-check used to reach it and answer invalid-ciphertext;
	// now the load guard refuses the record unread.
	assert.equal(
		await codeOf(() => storeWith(buildRecord(5000, true, 9 * 1024 * 1024)).decryptFromPeer('bob', 'msg', body)),
		'signal/corrupt-session'
	)
	// Within the size cap but past the examined budget: same
	// load-guard classification, not the pre-check's.
	assert.equal(
		await codeOf(() => storeWith(buildRecord(5000, true, 0)).decryptFromPeer('bob', 'msg', body)),
		'signal/corrupt-session'
	)
	// Control: a small record with the same match. Batch
	// 3.0.23's session-shape load guards judge the synthetic
	// match entry itself unusable, so the load classification
	// stands here too; the genuine-session pre-check verdict
	// is covered by the fix323 signal tests.
	assert.equal(
		await codeOf(() => storeWith(buildRecord(3, true, 0)).decryptFromPeer('bob', 'msg', body)),
		'signal/corrupt-session'
	)
	// Batch 3.0.26 amendment (HB-636 add. 48): the closed-only
	// scan also answers to the load guard's cheap domain — a
	// closed entry needs a registrationId in [1, MAX], a
	// baseKeyType in {1, 2} and an indexInfo.baseKey naming
	// its map key, or the record is corrupt-session, not
	// no-session. The budget fixture therefore carries
	// in-domain closed entries keyed by canonical public
	// keys; the budget substance is unchanged.
	const closedKey = (i) => {
		const key = new Uint8Array(33).fill(7)
		key[0] = 0x05
		key[29] = (i >>> 16) & 0xff
		key[30] = i & 0xff
		key[31] = (i >>> 8) & 0xff
		key[32] = 0x01
		return Buffer.from(key).toString('base64')
	}
	const closedRecord = (n) => {
		const sessions = {}
		for (let i = 0; i < n; i++) {
			const key = closedKey(i + 1)
			sessions[key] = { registrationId: 7, indexInfo: { closed: 1700000000000, baseKey: key, baseKeyType: 1 } }
		}
		return JSON.stringify({ _sessions: sessions })
	}
	// Encrypt: 5000 all-closed entries used to answer no-session;
	// the load guard's corrupt-session is the honest verdict.
	assert.equal(
		await codeOf(() => storeWith(closedRecord(5000)).encryptForPeer('bob', new Uint8Array([1]))),
		'signal/corrupt-session'
	)
	// Control: a small all-closed record. Batch 3.0.27
	// (HB-636 add.56): the silence domain is the load domain —
	// these indexInfo-only entries cannot load, so the verdict
	// is corrupt-session, not the rebuild path's no-session.
	assert.equal(
		await codeOf(() => storeWith(closedRecord(3)).encryptForPeer('bob', new Uint8Array([1]))),
		'signal/corrupt-session'
	)
	// Control (add. 48 domain): a small all-closed record
	// whose entries sit outside the closed domain answers
	// corrupt-session, not the rebuild path's no-session.
	const outOfDomain = JSON.stringify({
		_sessions: { c0: { indexInfo: { closed: 1700000000000 } }, c1: { indexInfo: { closed: 1700000000000 } } }
	})
	assert.equal(await codeOf(() => storeWith(outOfDomain).encryptForPeer('bob', new Uint8Array([1]))), 'signal/corrupt-session')
})
