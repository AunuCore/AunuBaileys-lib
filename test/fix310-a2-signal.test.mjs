// fix310-a2-signal.test.mjs — Batch A2 regression tests for release
// 3.0.10:
// - HB-636 add. 1: 'signal/corrupt-session' is a deterministic
//   load-phase failure — it escalates (reset + retry receipt) at
//   the FIRST failure, like the corrupt pre-key family, instead of
//   burning three strikes. It is NOT in the non-escalating
//   validation set: that path never resets, which would wedge the
//   peer behind its corrupt record forever.
// - HB-636 add. 2-13: ONE combined load-time shape guard in
//   loadSession refuses cleanly-deserialising but wrong-shaped
//   session records as 'signal/corrupt-session': string `closed`
//   (2), string chain counter (3), short ephemeral pubKey (4),
//   empty / map-mismatched baseKey (5), short remoteIdentityKey
//   (6), short chainKey.key (7), short rootKey (8), short ephemeral
//   privKey (9), open entry with no chains (10), swapped chainType
//   (11), short stored message key (12), out-of-range chain
//   counter (13). String indexInfo.used / created are BENIGN by
//   probe and must still load.
// - HB-936: a stored sender-key distributionMessage snapshot of
//   garbage bytes must fail the load guard — it has to decode as a
//   valid v:1 distribution envelope, not merely be non-empty.
// - HB-619 add. 4: generatePreKeys seeds its floor from the highest
//   STORED pre-key id even when a persistent high-water mark exists
//   but lags behind the stored ids.
// - HB-680 add. 1: the migration converter accepts a 32-byte raw
//   sender-key signing public key and prefixes it to 33 bytes;
//   other lengths are still rejected.
// - HB-751 add. 2: encryptForGroup refuses a chain parked at
//   iteration MAX_KEY_ID instead of persisting MAX + 1 (the brick
//   the loader then refuses forever). The memberAddMode tests that
//   3.0.9 mislabelled "HB-751 add. 2" live in fix309-e under their
//   correct HB-729 label.
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const A_PEER = '628111'
const B_PEER = '628222'
const GROUP = '120207@g.us'
const MAX_KEY_ID = 0x7fffffff
const enc = new TextEncoder()
const dec = new TextDecoder()
const b64 = (bytes) => Buffer.from(bytes).toString('base64')
const b64Of = (length, fill = 0xab) => b64(new Uint8Array(length).fill(fill))

const codeOf = async (fn) => {
	try {
		await fn()
		return 'NO-THROW'
	} catch (err) {
		return err instanceof SignalError ? err.code : `RAW:${String(err)}`
	}
}

// ---- provider harness (fix309-a / fix310-a1 style) ------------------------------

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

const pairedPeers = async () => {
	const aStore = new InMemorySignalStore()
	const bStore = new InMemorySignalStore()
	const a = new EngineSignalProvider(aStore)
	const b = new EngineSignalProvider(bStore)
	await a.processPeerBundle(B_PEER, await bundleFor(b))
	await b.processPeerBundle(A_PEER, await bundleFor(a, 600))
	return { a, b, aStore, bStore }
}

const genuineBodies = async () => {
	const ctx = await pairedPeers()
	const { a, b } = ctx
	const pk = await a.encryptForPeer(B_PEER, enc.encode('first'))
	assert.equal(pk.kind, 'pkmsg')
	await b.decryptFromPeer(A_PEER, pk.kind, pk.body)
	const reply = await b.encryptForPeer(A_PEER, enc.encode('reply'))
	await a.decryptFromPeer(B_PEER, reply.kind, reply.body)
	const msg = await a.encryptForPeer(B_PEER, enc.encode('second'))
	assert.equal(msg.kind, 'msg')
	return { ...ctx, msgBody: msg.body }
}

// ---- HB-636 addenda 2-13: the combined load-time shape guard ---------------------

const corruptBSession = async (bStore, mutate) => {
	const raw = await bStore.loadSession(`${A_PEER}.0`)
	assert.ok(raw, 'a stored session record exists')
	const parsed = JSON.parse(raw)
	const open = Object.values(parsed._sessions).find((entry) => entry.indexInfo.closed === -1)
	assert.ok(open, 'an open session entry exists')
	mutate(parsed, open)
	// HB-625 addendum 19: the save guard refuses these records
	// at save, so the corruption is injected at load — the
	// shape a torn or hostile backend leaves behind.
	const corrupted = JSON.stringify(parsed)
	const wrapped = Object.create(bStore)
	wrapped.loadSession = async (address) => (address === `${A_PEER}.0` ? corrupted : bStore.loadSession(address))
	return new EngineSignalProvider(wrapped)
}

const expectCorruptSession = async (mutate) => {
	const { bStore, msgBody } = await genuineBodies()
	const b = await corruptBSession(bStore, mutate)
	assert.equal(await codeOf(() => b.encryptForPeer(A_PEER, enc.encode('out'))), 'signal/corrupt-session')
	assert.equal(await codeOf(() => b.decryptFromPeer(A_PEER, 'msg', msgBody)), 'signal/corrupt-session')
}

test('HB-636 add. 2: a string indexInfo.closed is refused at load as corrupt-session', async () => {
	await expectCorruptSession((_parsed, open) => {
		open.indexInfo.closed = 'closed'
	})
})

test('HB-636 add. 3: a string chainKey.counter is refused at load as corrupt-session', async () => {
	await expectCorruptSession((_parsed, open) => {
		const chain = Object.values(open._chains)[0]
		chain.chainKey.counter = '5'
	})
})

test('HB-636 add. 4: a 3-byte ephemeral pubKey is refused at load as corrupt-session', async () => {
	await expectCorruptSession((_parsed, open) => {
		open.currentRatchet.ephemeralKeyPair.pubKey = b64Of(3)
	})
})

test('HB-636 add. 5a: an empty indexInfo.baseKey is refused at load as corrupt-session', async () => {
	await expectCorruptSession((_parsed, open) => {
		open.indexInfo.baseKey = ''
	})
})

test('HB-636 add. 5b: a baseKey that does not match its session map key is refused at load', async () => {
	await expectCorruptSession((_parsed, open) => {
		const other = new Uint8Array(33).fill(0x09)
		other[0] = 0x05
		open.indexInfo.baseKey = b64(other)
	})
})

test('HB-636 add. 6: a 3-byte remoteIdentityKey is refused at load as corrupt-session', async () => {
	await expectCorruptSession((_parsed, open) => {
		open.indexInfo.remoteIdentityKey = b64Of(3)
	})
})

test('HB-636 add. 7: a 3-byte chainKey.key is refused at load as corrupt-session', async () => {
	await expectCorruptSession((_parsed, open) => {
		const chain = Object.values(open._chains).find((entry) => entry.chainKey.key)
		assert.ok(chain, 'a chain with key material exists')
		chain.chainKey.key = b64Of(3)
	})
})

test('HB-636 add. 8: a 3-byte rootKey is refused at load as corrupt-session', async () => {
	await expectCorruptSession((_parsed, open) => {
		open.currentRatchet.rootKey = b64Of(3)
	})
})

test('HB-636 add. 9: a 3-byte ephemeral privKey is refused at load as corrupt-session', async () => {
	await expectCorruptSession((_parsed, open) => {
		open.currentRatchet.ephemeralKeyPair.privKey = b64Of(3)
	})
})

test('HB-636 add. 10: an open entry with no chains is refused at load as corrupt-session', async () => {
	await expectCorruptSession((_parsed, open) => {
		open._chains = {}
	})
})

test('HB-636 add. 11: swapped chainType values are refused at load as corrupt-session', async () => {
	await expectCorruptSession((_parsed, open) => {
		const chains = Object.values(open._chains)
		assert.ok(chains.some((chain) => chain.chainType === 1), 'a sending chain exists')
		assert.ok(chains.some((chain) => chain.chainType === 2), 'a receiving chain exists')
		for (const chain of chains) {
			chain.chainType = chain.chainType === 1 ? 2 : 1
		}
	})
})

test('HB-636 add. 12: a 3-byte stored message key is refused at load as corrupt-session', async () => {
	await expectCorruptSession((_parsed, open) => {
		const chain = Object.values(open._chains)[0]
		chain.messageKeys = { '7': b64Of(3) }
	})
})

test('HB-636 add. 13: a chain counter of 2^40 is refused at load as corrupt-session', async () => {
	await expectCorruptSession((_parsed, open) => {
		const chain = Object.values(open._chains)[0]
		chain.chainKey.counter = 2 ** 40
	})
})

test('HB-636 add. 2-13 benign control: string indexInfo.used / created still load and work', async () => {
	const { a, b, bStore } = await genuineBodies()
	await corruptBSession(bStore, (_parsed, open) => {
		open.indexInfo.used = 'a string timestamp'
		open.indexInfo.created = 'another string'
	})
	const out = await b.encryptForPeer(A_PEER, enc.encode('still works'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_PEER, out.kind, out.body)), 'still works')
	const msg = await a.encryptForPeer(B_PEER, enc.encode('inbound too'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_PEER, msg.kind, msg.body)), 'inbound too')
})

// ---- HB-936: garbage distributionMessage snapshot ---------------------------------

test('HB-936: a garbage distributionMessage snapshot fails the sender-key load guard', async () => {
	const store = new InMemorySignalStore()
	const a = new EngineSignalProvider(store)
	const created = await a.createGroupSession(GROUP)
	const state = await store.loadSenderKeyState(`own:${GROUP}`)
	assert.ok(state)
	const garbage = new Uint8Array(32).fill(0xab)
	state.distributionMessage = garbage
	// HB-625 add. 12: the save boundary now refuses this state
	// before it can be stored, so it is planted at the load
	// boundary instead — this test exercises the provider's load
	// guard, which must keep refusing a state however it reached
	// the store.
	const genuineLoad = store.loadSenderKeyState.bind(store)
	store.loadSenderKeyState = async () => state
	// The non-healing path still takes the guard's verdict: the
	// garbage snapshot is refused, never encrypted under.
	assert.equal(await codeOf(() => a.encryptForGroup(GROUP, enc.encode('x'))), 'signal/corrupt-sender-key-state')
	// Batch 3.0.24 item 53 (HB-695 addendum 9): creation is a
	// healing path — it must not accept the garbage snapshot as
	// valid or hand it to peers, so it retires the corrupt
	// chain id and mints a fresh chain over the slot instead of
	// throwing the wedge verdict the pre-item-53 create took.
	const healed = await a.createGroupSession(GROUP)
	assert.notEqual(healed.keyId, created.keyId, 'the heal mints a fresh chain, it does not revive the corrupt one')
	assert.notDeepEqual([...healed.distributionMessage], [...garbage], 'the garbage snapshot is never handed out')
	store.loadSenderKeyState = genuineLoad
	const stored = await store.loadSenderKeyState(`own:${GROUP}`)
	assert.equal(stored.keyId, healed.keyId)
	assert.deepEqual([...stored.distributionMessage], [...healed.distributionMessage])
	// And the healed chain is a working one: a peer processes
	// the fresh distribution and decrypts under it.
	const b = new EngineSignalProvider(new InMemorySignalStore())
	await b.processGroupDistribution(GROUP, A_PEER, healed.distributionMessage)
	const ct = await a.encryptForGroup(GROUP, enc.encode('healed group'))
	assert.equal(dec.decode(await b.decryptFromGroup(GROUP, A_PEER, ct)), 'healed group')
})

test('HB-936 control: a genuine distribution snapshot is returned and processes cleanly', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const created = await a.createGroupSession(GROUP)
	const again = await a.createGroupSession(GROUP)
	assert.deepEqual([...again.distributionMessage], [...created.distributionMessage])
	await b.processGroupDistribution(GROUP, A_PEER, again.distributionMessage)
	const ct = await a.encryptForGroup(GROUP, enc.encode('hello group'))
	assert.equal(dec.decode(await b.decryptFromGroup(GROUP, A_PEER, ct)), 'hello group')
})

// ---- HB-619 addendum 4: lagging persistent high-water mark -------------------------

test('HB-619 add. 4: a lagging persistent mark does not blind the re-mint guard after restart', async () => {
	const store = new InMemorySignalStore()
	const life1 = new EngineSignalProvider(store)
	await life1.generatePreKeys(31, 30)
	const before = await store.loadPreKey(31)
	assert.ok(before)
	// The mark lives in a separate write from the records and the
	// memory store's own save is monotonic, so a lagging mark
	// (crash between the two writes, partial restore) is simulated
	// the way the HB-619 add. 4 probe did: a store view whose
	// loadPreKeyHighWater reports the stale value.
	const laggingStore = new Proxy(store, {
		get(target, prop) {
			if (prop === 'loadPreKeyHighWater') {
				return async () => 30
			}

			const value = target[prop]
			return typeof value === 'function' ? value.bind(target) : value
		}
	})
	const life2 = new EngineSignalProvider(laggingStore)
	assert.equal(await codeOf(() => life2.generatePreKeys(31, 5)), 'signal/invalid-argument')
	const after = await store.loadPreKey(31)
	assert.deepEqual([...after.keyPair.publicKey], [...before.keyPair.publicKey], 'the stored private key was not overwritten')
	// Minting strictly above the stored ids still works.
	const fresh = await life2.generatePreKeys(61, 5)
	assert.equal(fresh.length, 5)
	assert.equal(fresh[0].keyId, 61)
})

test('HB-619 add. 4 control: an accurate persistent mark still refuses the overlap', async () => {
	const store = new InMemorySignalStore()
	const life1 = new EngineSignalProvider(store)
	await life1.generatePreKeys(31, 30)
	const life2 = new EngineSignalProvider(store)
	assert.equal(await codeOf(() => life2.generatePreKeys(31, 5)), 'signal/invalid-argument')
})

// ---- HB-751 addendum 2: encrypt-side iteration ceiling ------------------------------

test('HB-751 add. 2: encryptForGroup at iteration MAX refuses instead of persisting MAX + 1', async () => {
	const store = new InMemorySignalStore()
	const a = new EngineSignalProvider(store)
	await a.createGroupSession(GROUP)
	const state = await store.loadSenderKeyState(`own:${GROUP}`)
	assert.ok(state)
	state.iteration = MAX_KEY_ID
	await store.saveSenderKeyState(`own:${GROUP}`, state)
	assert.equal(await codeOf(() => a.encryptForGroup(GROUP, enc.encode('x'))), 'signal/corrupt-sender-key-state')
	const after = await store.loadSenderKeyState(`own:${GROUP}`)
	assert.equal(after.iteration, MAX_KEY_ID, 'the brick value MAX + 1 was never persisted')
	// The chain is parked, not bricked: createGroupSession
	// rotates it to a fresh chain instead of re-issuing a
	// distribution every receiver arm refuses (HB-751
	// addendum 5; supersedes the same-keyId expectation this
	// test originally pinned).
	const session = await a.createGroupSession(GROUP)
	assert.notEqual(session.keyId, state.keyId)
	const rotated = await store.loadSenderKeyState(`own:${GROUP}`)
	assert.equal(rotated.iteration, 0)
	assert.equal(rotated.keyId, session.keyId)
})

test('HB-751 add. 2 control: a chain below the ceiling encrypts and decrypts normally', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage } = await a.createGroupSession(GROUP)
	await b.processGroupDistribution(GROUP, A_PEER, distributionMessage)
	const ct = await a.encryptForGroup(GROUP, enc.encode('normal'))
	assert.equal(dec.decode(await b.decryptFromGroup(GROUP, A_PEER, ct)), 'normal')
})

// ---- HB-680 addendum 1: 32-byte sender-key signing public ---------------------------

const FIXTURE_CREDS = new URL('./fixtures/migration/legacy-auth/creds.json', import.meta.url)

// HB-975 addendum 61: the converter proves the signing pair
// per file, so the records carry a genuine pair in whichever
// public-key spelling the test exercises.
const genuineSigning = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
const legacySenderKeyRecord = (publicBytes) => ({
	_senderKeyStates: [
		{
			senderKeyId: 7,
			senderChainKey: { iteration: 3, seed: b64(new Uint8Array(32).fill(0xaa)) },
			senderSigningKey: { public: b64(publicBytes), private: b64(genuineSigning.privateKey) },
			senderMessageKeys: []
		}
	]
})

const convertSenderKeyOnly = async (fileContent) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix310-a2-migration-'))
	try {
		await fs.writeFile(path.join(dir, 'creds.json'), await fs.readFile(FIXTURE_CREDS, 'utf8'))
		await fs.writeFile(path.join(dir, `sender-key-${GROUP}__628222@s.whatsapp.net.json`), fileContent)
		const result = await convertLegacyAuthState(dir)
		const entry = result.report.find((item) => item.component === `sender-key/${GROUP}`)
		return { result, entry }
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
}

test('HB-680 add. 1: a 32-byte raw signing public key is prefixed to 33 bytes and moved', async () => {
	const raw = genuineSigning.publicKey.slice(1)
	const { result, entry } = await convertSenderKeyOnly(JSON.stringify(legacySenderKeyRecord(raw)))
	assert.equal(entry?.status, 'moved')
	assert.equal(result.senderKeys.length, 1)
	const publicKey = result.senderKeys[0].state.signingPublicKey
	assert.equal(publicKey.byteLength, 33)
	assert.equal(publicKey[0], 0x05)
	assert.deepEqual([...publicKey.slice(1)], [...raw])
})

test('HB-680 add. 1: the 32-byte form also moves inside the BufferJSON envelope', async () => {
	const raw = genuineSigning.publicKey.slice(1)
	const record = legacySenderKeyRecord(raw)
	const envelope = { type: 'Buffer', data: b64(new TextEncoder().encode(JSON.stringify(record))) }
	const { result, entry } = await convertSenderKeyOnly(JSON.stringify(envelope))
	assert.equal(entry?.status, 'moved')
	assert.equal(result.senderKeys.length, 1)
	assert.equal(result.senderKeys[0].state.signingPublicKey.byteLength, 33)
	assert.equal(result.senderKeys[0].state.signingPublicKey[0], 0x05)
})

test('HB-680 add. 1: a signing public key of another length (31 bytes) is still rejected', async () => {
	const { result, entry } = await convertSenderKeyOnly(JSON.stringify(legacySenderKeyRecord(new Uint8Array(31).fill(0x07))))
	assert.equal(entry?.status, 'rejected')
	assert.equal(result.senderKeys.length, 0)
})

test('HB-680 add. 1 control: a 33-byte prefixed signing public key moves unchanged', async () => {
	const prefixed = genuineSigning.publicKey
	const { result, entry } = await convertSenderKeyOnly(JSON.stringify(legacySenderKeyRecord(prefixed)))
	assert.equal(entry?.status, 'moved')
	assert.deepEqual([...result.senderKeys[0].state.signingPublicKey], [...prefixed])
})

// ---- HB-636 addendum 1: service-level escalation at the first failure --------------

const SELF = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const instantSleep = () => Promise.resolve()
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label) => {
	for (let attempt = 0; attempt < 600; attempt++) {
		if (predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timed out waiting for ${label}`)
}
const pub33 = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

class StubSignal {
	constructor() {
		this.resetPeerIds = []
		this.decryptError = undefined
	}

	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async peerSessionInfo() {
		return undefined
	}

	async encryptForPeer(_peerId, plaintext) {
		return { kind: 'msg', body: plaintext }
	}

	async decryptFromPeer() {
		if (this.decryptError !== undefined) {
			throw this.decryptError
		}

		return buildOutgoing({ text: 'balasan' }).protoBytes
	}

	async processPeerBundle() {}

	async ownPreKeyBundle() {
		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub33(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub33(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}

	async identityKeyPair() {
		return { publicKey: pub33(12), privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async processGroupDistribution() {}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		return buildOutgoing({ text: 'grup' }).protoBytes
	}
}

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.meJid = meJid
		this.sent = []
		this.handlers = new Map()
	}

	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}

		set.add(handler)
		return () => set.delete(handler)
	}

	state() {
		return 'registered'
	}

	creds() {
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}

	async query() {
		throw new Error('query is not used by these tests')
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	async sendNode(node) {
		this.sent.push(node)
	}

	async sendNodeTracked(node) {
		this.sent.push(node)
	}
}

test('HB-636 add. 1 service: a corrupt-session failure escalates and recovers at the FIRST failure', async () => {
	const signal = new StubSignal()
	const port = new FakePort(signal, SELF)
	const bus = new TypedBus()
	const events = { decryptFailure: [], escalation: [] }
	bus.on('messages.decrypt-failure', (event) => events.decryptFailure.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => events.escalation.push(event))
	const service = new MessagesService(port, bus, { store: new MemoryMessageStore(), sleep: instantSleep })
	service.start()
	signal.decryptError = new SignalError('corrupt-session', 'stub corrupt session')
	port.inject({
		tag: 'message',
		attrs: { from: B_JID, id: 'S-1', type: 'text' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: enc.encode('S-1') }]
	})
	await waitFor(() => events.escalation.length === 1, 'escalation at the FIRST corrupt-session failure')
	await settle(150)
	assert.equal(events.decryptFailure.length, 1)
	assert.equal(events.decryptFailure[0].code, 'signal/corrupt-session')
	assert.equal(signal.resetPeerIds.length, 1, 'resetPeer runs at threshold 1, not after three strikes')
	const receipts = port.sent.filter((node) => node.tag === 'receipt' && node.attrs.type === 'retry')
	assert.equal(receipts.length, 1, 'the reset draws its retry receipt immediately')
	service.dispose()
})
