// FIX 3.0.5 regression tests — LEFTOVERS + SWEEP agent.
//
// Part A (leftover numbered items): HB-702 add.2 (completion),
// HB-712 add.1, HB-712 add.2 (+ folded JSON.parse facet), HB-734,
// HB-530 addendum facet 3, HB-676 add.1, HB-591 add.4,
// HB-671 add.1, HB-738, HB-744, HB-759 site 2, HB-765.
// Part B (area sweep): session (TransportCipher counters,
// PairingCodeManager injected functions), rich/message
// (buildOutgoing / relayOutgoing / assertAddressable /
// buildMessageProto null options, builder sender port), audio
// (AudioNormalizer processor port — control pinning, area clean).
//
// Fully offline: fake ports, fake transports, in-memory stores.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { PairingCodeManager } from '../dist/esm/kernel/session/pairing-code.js'
import { TransportCipher, frameMessage, generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { AntiDeleteWatcher } from '../dist/esm/services/anti-delete.js'
import { buildOutgoing, relayOutgoing, assertAddressable } from '../dist/esm/services/content.js'
import { MediaService } from '../dist/esm/services/media.js'
import { ButtonBuilder } from '../dist/esm/services/message-builder.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { AudioNormalizer } from '../dist/esm/services/relay-extras.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { UsernameService } from '../dist/esm/services/username.js'

const enc = new TextEncoder()
const dec = new TextDecoder()
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// CI keepalive: some library timers on the client path are unref'd,
// so a test awaiting only such a timer could be cancelled by the
// Node 20 runner on an otherwise empty event loop.
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const isSignalError = (err) => err.name === 'SignalError' && typeof err.code === 'string' && err.code.startsWith('signal/')
const hasSignalCode = (code) => (err) => isSignalError(err) && err.code === code
const isKernelCode = (code) => (err) => err instanceof KernelError && err.code === code

// ---- shared node / port helpers ---------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

class FakePort {
	constructor(responder) {
		this.queries = []
		this.responder = responder ?? null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode() {}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
	}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: this.me, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

// ---------------------------------------------------------------- HB-702 add.2

class ArmedStore extends InMemorySignalStore {
	constructor() {
		super()
		this.failLoadSenderKey = false
		this.failSaveSenderKey = false
		this.failLoadSignedPreKey = false
	}

	async loadSenderKeyState(key) {
		if (this.failLoadSenderKey) throw new Error('boom-load-sender-key')
		return super.loadSenderKeyState(key)
	}

	async saveSenderKeyState(key, state) {
		if (this.failSaveSenderKey) throw new Error('boom-save-sender-key')
		return super.saveSenderKeyState(key, state)
	}

	async loadSignedPreKey(id) {
		if (this.failLoadSignedPreKey) throw new Error('boom-load-signed-pre-key')
		return super.loadSignedPreKey(id)
	}
}

const GROUP = '120363001@g.us'
const A_ID = '628111'
const B_ID = '628222'

test('HB-702 add.2: createGroupSession load failure surfaces as signal/store-failed, never a raw Error', async () => {
	const store = new ArmedStore()
	store.failLoadSenderKey = true
	const provider = new EngineSignalProvider(store)
	await assert.rejects(() => provider.createGroupSession(GROUP), hasSignalCode('signal/store-failed'))
})

test('HB-702 add.2: createGroupSession save failure surfaces as signal/store-failed, never a raw Error', async () => {
	const store = new ArmedStore()
	store.failSaveSenderKey = true
	const provider = new EngineSignalProvider(store)
	await assert.rejects(() => provider.createGroupSession(GROUP), hasSignalCode('signal/store-failed'))
})

test('HB-702 add.2: ownPreKeyBundle loadSignedPreKey failure surfaces as signal/store-failed, never a raw Error', async () => {
	const store = new ArmedStore()
	const provider = new EngineSignalProvider(store)
	// Bootstrap the identity first, so the only loadSignedPreKey left
	// on the bundle path is the one inside ownPreKeyBundleLocked.
	await provider.identityKeyPair()
	store.failLoadSignedPreKey = true
	await assert.rejects(() => provider.ownPreKeyBundle({ oneTimeCount: 0 }), hasSignalCode('signal/store-failed'))
})

test('HB-702 add.2: processGroupDistribution load failure is already wrapped as signal/store-failed (completion audit control)', async () => {
	const sender = new EngineSignalProvider()
	const dist = await sender.createGroupSession(GROUP)
	const store = new ArmedStore()
	store.failLoadSenderKey = true
	const receiver = new EngineSignalProvider(store)
	await assert.rejects(
		() => receiver.processGroupDistribution(GROUP, A_ID, dist.distributionMessage),
		hasSignalCode('signal/store-failed')
	)
})

// ------------------------------------------------------------- HB-712 add.1/2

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

class SessionFlakeStore extends InMemorySignalStore {
	constructor() {
		super()
		this.loadFailuresLeft = 0
		this.corruptNextLoad = false
		this.saveCalls = 0
		this.failSaveAtCall = 0
	}

	async loadSession(address) {
		if (this.corruptNextLoad) {
			this.corruptNextLoad = false
			return '{"_sessions": broken'
		}

		if (this.loadFailuresLeft > 0) {
			this.loadFailuresLeft -= 1
			throw new Error('session load flake (scripted)')
		}

		return super.loadSession(address)
	}

	async saveSession(address, serialized) {
		this.saveCalls += 1
		if (this.failSaveAtCall === this.saveCalls) {
			this.failSaveAtCall = 0
			throw new Error('session save flake (scripted)')
		}

		return super.saveSession(address, serialized)
	}
}

/** The HB-712 scenario up to (but not including) the stale decrypt. */
const staleScenario = async (storeB, providerOptions = {}) => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider(storeB, providerOptions)
	await a.processPeerBundle(B_ID, await bundleFor(b))
	await b.processPeerBundle(A_ID, await bundleFor(a, 600))
	const m0 = await a.encryptForPeer(B_ID, enc.encode('m0'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, m0.kind, m0.body)), 'm0')
	const r0 = await b.encryptForPeer(A_ID, enc.encode('r0'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, r0.kind, r0.body)), 'r0')
	const m1Stale = await a.encryptForPeer(B_ID, enc.encode('stale-s1'))
	await a.processPeerBundle(B_ID, await bundleFor(b, 800))
	const pk2 = await a.encryptForPeer(B_ID, enc.encode('pk2'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, pk2.kind, pk2.body)), 'pk2')
	const r1 = await b.encryptForPeer(A_ID, enc.encode('r1'))
	assert.equal(dec.decode(await a.decryptFromPeer(B_ID, r1.kind, r1.body)), 'r1')
	const m2 = await a.encryptForPeer(B_ID, enc.encode('m2'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, m2.kind, m2.body)), 'm2')
	const m3 = await a.encryptForPeer(B_ID, enc.encode('m3'))
	return { a, b, m1Stale, m3 }
}

test('HB-712 add.1: a one-time flake on the restore save is retried — the open session survives the stale decrypt', async () => {
	const storeB = new SessionFlakeStore()
	const { a, b, m1Stale, m3 } = await staleScenario(storeB)
	// Saves during the stale decrypt: #1 is the engine's own record
	// store, #2 is the HB-712 restore save. Fail #2 exactly once.
	storeB.failSaveAtCall = storeB.saveCalls + 2
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, m1Stale.kind, m1Stale.body)), 'stale-s1')
	assert.equal(storeB.failSaveAtCall, 0, 'the scripted restore-save failure was actually hit')
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, m3.kind, m3.body)), 'm3')
	const m4 = await a.encryptForPeer(B_ID, enc.encode('m4'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, m4.kind, m4.body)), 'm4')
})

test('HB-712 add.2: a one-time flake on the snapshot load is retried — the restore still runs', async () => {
	const storeB = new SessionFlakeStore()
	const { a, b, m1Stale, m3 } = await staleScenario(storeB)
	storeB.loadFailuresLeft = 1
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, m1Stale.kind, m1Stale.body)), 'stale-s1')
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, m3.kind, m3.body)), 'm3')
	const m4 = await a.encryptForPeer(B_ID, enc.encode('m4'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, m4.kind, m4.body)), 'm4')
})

// Batch 3.0.25 amendment (HB-712 add. 5): a snapshot capture
// that keeps failing is fail-closed — the decrypt refuses
// with signal/store-failed BEFORE the engine touches the
// session (the add. 2 "plaintext still wins" shape let the
// archive decrypt ratchet the durable open session with no
// restore safety net). The session stays untouched, so the
// redelivery decrypts once the store answers again.
test('HB-712 add.2/add.5: a snapshot load that keeps failing refuses signal/store-failed, session untouched', async () => {
	const storeB = new SessionFlakeStore()
	const failures = []
	const { a, b, m1Stale, m3 } = await staleScenario(storeB, { onStoreFailure: (err) => failures.push(err) })
	storeB.loadFailuresLeft = 2
	await assert.rejects(
		() => b.decryptFromPeer(A_ID, m1Stale.kind, m1Stale.body),
		(err) => err.code === 'signal/store-failed'
	)
	// The flake budget is spent: the same redelivery now
	// decrypts, and the live chain still works — nothing was
	// ratcheted by the refused attempt.
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, m1Stale.kind, m1Stale.body)), 'stale-s1')
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, m3.kind, m3.body)), 'm3')
	const m4 = await a.encryptForPeer(B_ID, enc.encode('m4'))
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, m4.kind, m4.body)), 'm4')
})

test('HB-712 add.2: a corrupt snapshot surfaces signal/store-failed on the host seam instead of being swallowed (JSON.parse facet)', async () => {
	const storeB = new SessionFlakeStore()
	const failures = []
	const { b, m1Stale } = await staleScenario(storeB, { onStoreFailure: (err) => failures.push(err) })
	storeB.corruptNextLoad = true
	assert.equal(dec.decode(await b.decryptFromPeer(A_ID, m1Stale.kind, m1Stale.body)), 'stale-s1')
	assert.ok(
		failures.some((err) => err.code === 'signal/store-failed'),
		`expected a signal/store-failed surface, got ${failures.map((err) => err.code).join(', ') || 'none'}`
	)
})

// ------------------------------------------------------------------- HB-734

const registeredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

class FloodTransport {
	constructor() {
		this.dataHandlers = new Set()
		this.closeHandlers = new Set()
		this.errorHandlers = new Set()
		this.state = 'idle'
	}

	async connect() {
		this.state = 'open'
		setTimeout(() => {
			for (let i = 0; i < 20; i += 1) {
				this.deliver(frameMessage(new Uint8Array(1024 * 1024)))
			}
		}, 30)
	}

	deliver(bytes) {
		for (const handler of [...this.dataHandlers]) {
			handler(bytes)
		}
	}

	send() {}

	async close() {
		this.state = 'closed'
	}

	dispose() {
		this.state = 'closed'
		this.dataHandlers.clear()
		this.closeHandlers.clear()
		this.errorHandlers.clear()
	}

	onData(handler) {
		this.dataHandlers.add(handler)
		return () => this.dataHandlers.delete(handler)
	}

	onClose(handler) {
		this.closeHandlers.add(handler)
		return () => this.closeHandlers.delete(handler)
	}

	onError(handler) {
		this.errorHandlers.add(handler)
		return () => this.errorHandlers.delete(handler)
	}
}

test('HB-734: earlyFrames are byte-capped at 16 MiB and cleared by end()', async () => {
	const client = createClient({
		url: 'ws://rig.invalid',
		initialCreds: registeredRaw(),
		fetchLatestVersion: async () => {
			await sleep(600)
			return [2, 3000, 1056665813]
		},
		transportFactory: () => new FloodTransport(),
		reconnect: { enabled: false }
	})
	const outcome = client.connect().then(
		() => 'resolved',
		() => 'rejected'
	)
	try {
		const deadline = Date.now() + 3000
		while (client.earlyFramesBytes < 16 * 1024 * 1024 && Date.now() < deadline) {
			await sleep(5)
		}

		// 20 x 1 MiB arrived; the count cap (64) never binds, the
		// byte cap parks exactly 16 MiB and drops the rest.
		assert.equal(client.earlyFrames.length, 16)
		assert.equal(client.earlyFramesBytes, 16 * 1024 * 1024)
	} finally {
		await client.end()
	}

	assert.equal(client.earlyFrames.length, 0, 'end() must release the parked frames')
	assert.equal(client.earlyFramesBytes, 0)
	assert.equal(await outcome, 'rejected')
})

// ------------------------------------------------------- HB-530 addendum f.3

const sha256 = (bytes) => new Uint8Array(createHash('sha256').update(bytes).digest())

const mediaConnResult = (hosts, ttl = '3600') =>
	iqResult([
		node(
			'media_conn',
			{ auth: 'auth-token', ttl },
			hosts.map((hostname) => node('host', { hostname }))
		)
	])

const hostileStreamResponse = () => ({
	ok: true,
	status: 200,
	json: async () => {
		throw new Error('not json')
	},
	arrayBuffer: async () => new ArrayBuffer(0),
	body: {
		getReader: () => ({
			read: () => new Promise(() => {}),
			cancel: () => new Promise(() => {})
		})
	}
})

test('HB-530 add.3: a never-settling reader.cancel() cannot swallow the media timeout', async () => {
	const port = new FakePort(() => mediaConnResult(['h1.example.test']))
	const media = new MediaService(port, undefined, { fetch: async () => hostileStreamResponse(), timeoutMs: 80 })
	const bytes = new TextEncoder().encode('hostile stream payload')
	const digest = sha256(bytes)
	const outcome = await Promise.race([
		media
			.downloadMedia({
				mediaType: 'image',
				fileSha256: digest,
				fileEncSha256: digest,
				url: 'https://mmg.whatsapp.net/mms/image/hostile'
			})
			.then(
				() => 'resolved',
				(err) => err
			),
		sleep(1500).then(() => 'TIMEOUT')
	])
	assert.notEqual(outcome, 'TIMEOUT', 'downloadMedia must settle even when reader.cancel() never does')
	assert.notEqual(outcome, 'resolved')
	assert.equal(outcome.code, 'service/media-timeout')
})

// ---------------------------------------------------------------- HB-676 add.1

test('HB-676 add.1: MediaService rejects a non-function now at construction with service/invalid-request', () => {
	const port = new FakePort(() => mediaConnResult(['h1.example.test']))
	assert.throws(() => new MediaService(port, undefined, { now: 'bukan-fungsi' }), isKernelCode('service/invalid-request'))
	assert.throws(() => new MediaService(port, undefined, { now: 42 }), isKernelCode('service/invalid-request'))
	// Controls: omitted and valid clocks construct normally.
	assert.ok(new MediaService(port))
	assert.ok(new MediaService(port, undefined, { now: () => 1000 }))
})

// ---------------------------------------------------------------- HB-591 add.4

const usernameReply = (entries) =>
	node('iq', { type: 'result' }, [
		node('usync', {}, [
			node(
				'list',
				{},
				entries.map(([jid, username]) =>
					node('user', { jid }, username === undefined ? [] : [node('username', {}, username)])
				)
			)
		])
	])

const USER_A = '6281111111111@s.whatsapp.net'
const USER_B = '6282222222222@s.whatsapp.net'

test('HB-591 add.4: queryUsernames accounts for a user the server did not answer', async () => {
	const port = new FakePort(() => usernameReply([[USER_A, 'aunu.core']]))
	const service = new UsernameService(port, { sidGenerator: () => '0123456789abcdef' })
	const results = await service.queryUsernames([USER_A, USER_B])
	assert.deepEqual(results, [
		{ jid: USER_A, username: 'aunu.core' },
		{ jid: USER_B, username: null }
	])
})

test('HB-591 add.4: queryUsername never returns a foreign user entry for an unanswered target', async () => {
	const port = new FakePort(() => usernameReply([[USER_B, 'other.name']]))
	const service = new UsernameService(port, { sidGenerator: () => '0123456789abcdef' })
	assert.equal(await service.queryUsername(USER_A), undefined)
	// Control: an answered target still resolves to its own entry.
	const port2 = new FakePort(() => usernameReply([[USER_A, 'aunu.core']]))
	const service2 = new UsernameService(port2, { sidGenerator: () => '0123456789abcdef' })
	assert.deepEqual(await service2.queryUsername(USER_A), { jid: USER_A, username: 'aunu.core' })
})

// ------------------------------------------------------- HB-671 add.1 + HB-738

const makeFakeSocket = (connectImpl) => {
	const handlers = new Map()
	return {
		handlers,
		connectCalls: 0,
		endCalls: 0,
		events: {
			on(event, handler) {
				handlers.set(event, handler)
				return () => {
					if (handlers.get(event) === handler) {
						handlers.delete(event)
					}
				}
			}
		},
		async connect() {
			this.connectCalls += 1
			if (connectImpl) {
				await connectImpl()
			}
		},
		async end() {
			this.endCalls += 1
		},
		emitClose(info) {
			handlers.get('close')?.(info)
		}
	}
}

test('HB-671 add.1 / HB-738: a socket whose connect() rejects is end()ed before the manager replaces or gives up on it', async () => {
	const sockets = []
	const giveUps = []
	const manager = createReconnectManager({
		connect: () => {
			const socket = makeFakeSocket(async () => {
				throw new Error('connect failed (scripted)')
			})
			sockets.push(socket)
			return socket
		},
		maxAttempts: 2,
		sleep: async () => {},
		onGiveUp: (code) => giveUps.push(code)
	})
	await manager.start()
	assert.equal(sockets.length, 2)
	assert.deepEqual(
		sockets.map((socket) => socket.endCalls),
		[1, 1],
		'every failed socket must be ended exactly once — none may keep its own reconnect running'
	)
	assert.equal(giveUps.length, 1)
	await manager.dispose()
	// Dispose must not double-end the already-ended failed sockets.
	assert.deepEqual(
		sockets.map((socket) => socket.endCalls),
		[1, 1]
	)
})

// ------------------------------------------------------------------- HB-744

const CHAT = '628111@s.whatsapp.net'
const fakeMessagesService = () => ({ onContent: undefined })
const storedText = (id) => ({
	id,
	chatId: CHAT,
	from: '628222@s.whatsapp.net',
	fromMe: false,
	content: { text: `pesan ${id}` },
	timestamp: 1_700_000_000_000
})

test('HB-744: stop() on the earlier of two chained watchers leaves the later watcher attached', () => {
	const messages = fakeMessagesService()
	const w1 = new AntiDeleteWatcher(messages, () => {})
	const w2 = new AntiDeleteWatcher(messages, () => {})
	messages.onContent({ message: storedText('M1'), parsed: { content: { text: 'pesan M1' } } })
	assert.equal(w1.size, 1)
	assert.equal(w2.size, 1)

	w1.stop()
	// The chain above w1 must still deliver: w2 keeps retaining.
	messages.onContent({ message: storedText('M2'), parsed: { content: { text: 'pesan M2' } } })
	assert.equal(w2.size, 2, 'the later watcher must still be attached after the earlier one stops')
	assert.equal(w1.size, 0, 'the stopped watcher cleared its own store')

	w2.stop()
	assert.equal(messages.onContent, undefined, 'stopping the last watcher in chain order restores the empty hook')
})

test('HB-744 control: stopping in LIFO order restores the previous hook step by step', () => {
	const messages = fakeMessagesService()
	const w1 = new AntiDeleteWatcher(messages, () => {})
	const hookAfterW1 = messages.onContent
	const w2 = new AntiDeleteWatcher(messages, () => {})
	w2.stop()
	assert.equal(messages.onContent, hookAfterW1)
	w1.stop()
	assert.equal(messages.onContent, undefined)
})

// ---------------------------------------------------------------- HB-759 site 2

test('HB-759 site 2: an InMemorySignalStore onEvict hook that saves the evicted entry back cannot cascade', async () => {
	let hookCalls = 0
	const records = new Map()
	const store = new InMemorySignalStore({
		onEvict: (eviction) => {
			hookCalls += 1
			if (eviction.kind === 'signedPreKey') {
				const record = records.get(eviction.key)
				if (record) {
					void store.saveSignedPreKey(record)
				}
			}
		}
	})
	// 33-byte prefixed public key: the store's exact-length save
	// guard (HB-625 addendum 7) rejects the raw 32-byte form, and
	// saves prove pair consistency (HB-625 addendum 19).
	const genuinePair = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const makeRecord = (keyId) => ({
		keyId,
		keyPair: genuinePair,
		signature: new Uint8Array(64).fill(3)
	})

	for (let keyId = 1; keyId <= 1000; keyId += 1) {
		const record = makeRecord(keyId)
		records.set(keyId, record)
		await store.saveSignedPreKey(record)
	}

	assert.equal(hookCalls, 0, 'no eviction while the store is at (not over) its cap')
	await store.saveSignedPreKey(makeRecord(1001))
	assert.equal(hookCalls, 1, 'exactly one notification for the triggering save — no cascade')
	assert.ok(await store.loadSignedPreKey(1001), 'the just-inserted entry survives')
	assert.equal(store.evictionCounts().signedPreKey, 2, 'the re-entrant eviction is counted but not notified')
})

// ------------------------------------------------------------------- HB-765

test('HB-765: reactToMessage rejects an empty or non-string messageId and a non-string reaction before sending', async () => {
	const port = new FakePort(() => iqResult([]))
	const newsletter = new NewsletterService(port)
	for (const badId of ['', 123, undefined, null]) {
		await assert.rejects(
			() => newsletter.reactToMessage('120363000@newsletter', badId, '❤️'),
			isKernelCode('service/invalid-request')
		)
	}

	await assert.rejects(
		() => newsletter.reactToMessage('120363000@newsletter', 'msg-1', 123),
		isKernelCode('service/invalid-request')
	)
	assert.equal(port.queries.length, 0, 'nothing may be sent for a malformed reaction')

	// Controls: a valid reaction sends, and a removal (no reaction) sends.
	await newsletter.reactToMessage('120363000@newsletter', 'msg-1', '❤️')
	await newsletter.reactToMessage('120363000@newsletter', 'msg-1')
	assert.equal(port.queries.length, 2)
	assert.equal(port.queries[0].attrs.server_id, 'msg-1')
})

// ------------------------------------------------------------ SWEEP: session

test('SWEEP session: TransportCipher rejects a null or non-object initialCounters with a structured SessionError', () => {
	const key = new Uint8Array(32).fill(7)
	// Batch 3.1.1 amendment (fix1782): equal send/receive keys are
	// refused, so the fixture keys differ per direction.
	const other = new Uint8Array(32).fill(8)
	for (const bad of [null, 123, 'counters']) {
		assert.throws(
			() => new TransportCipher(key, other, bad),
			(err) => err.name === 'SessionError' && err.code === 'session/bad-counter' && !(err instanceof TypeError)
		)
	}

	// Control: valid counters construct and round-trip.
	const send = new TransportCipher(key, other, { send: 0, receive: 0 })
	const recv = new TransportCipher(other, key, { send: 0, receive: 0 })
	const sealed = send.encrypt(new TextEncoder().encode('ping'))
	assert.equal(new TextDecoder().decode(recv.decrypt(sealed)), 'ping')
})

test('SWEEP session: PairingCodeManager rejects non-function now/setTimer/clearTimer at construction', () => {
	// HB-840: the base port/host must now be shape-valid — a
	// method-less port/host is itself refused at construction,
	// which is the behaviour this sweep's base previously pinned
	// as acceptable.
	const base = {
		port: { query: async () => ({}), sendNode: () => {} },
		host: { getCreds: () => undefined, setCreds: () => {}, saveCreds: async () => {}, isRegistered: () => false }
	}
	for (const bad of [{ now: 'x' }, { setTimer: 42 }, { clearTimer: null }]) {
		assert.throws(
			() => new PairingCodeManager({ ...base, ...bad }),
			(err) => err.name === 'SessionError' && err.code === 'session/bad-pairing-code-options' && !(err instanceof TypeError)
		)
	}

	assert.ok(new PairingCodeManager(base))
	assert.ok(new PairingCodeManager({ ...base, now: () => 0 }))
})

// ------------------------------------------------------ SWEEP: rich / message

test('SWEEP rich: buildOutgoing, relayOutgoing, assertAddressable and buildMessageProto reject null options structurally', () => {
	const content = { text: 'hello' }
	for (const bad of [null, 42]) {
		assert.throws(() => buildOutgoing(content, bad), isKernelCode('content/invalid-options'))
		assert.throws(() => buildMessageProto(content, bad), isKernelCode('content/invalid-options'))
		assert.throws(() => assertAddressable('text', '628111@s.whatsapp.net', bad), isKernelCode('content/invalid-options'))
	}

	const bytes = buildOutgoing(content).protoBytes
	assert.throws(() => relayOutgoing(bytes, null), isKernelCode('content/invalid-options'))
	// Controls: omitted options still build and relay.
	assert.ok(buildOutgoing(content).protoBytes.length > 0)
	assert.ok(relayOutgoing(bytes).protoBytes.length > 0)
})

test('SWEEP rich/sticker: a builder with a malformed sender port rejects send() structurally, never a raw TypeError', async () => {
	for (const badSender of [{}, 'sender', 42]) {
		const builder = new ButtonBuilder(badSender)
		builder.setBody('body')
		builder.addReply('OK', 'ok-1')
		await assert.rejects(
			() => builder.send('628111@s.whatsapp.net'),
			(err) => err instanceof KernelError && err.code === 'content/builder-invalid-sender' && !(err instanceof TypeError)
		)
	}

	// Control: a working sender still delivers.
	const sent = []
	const builder = new ButtonBuilder({
		send: async (jid, content) => {
			sent.push([jid, content])
			return { id: 'm1' }
		}
	})
	builder.setBody('body')
	builder.addReply('OK', 'ok-1')
	await builder.send('628111@s.whatsapp.net')
	assert.equal(sent.length, 1)
})

// --------------------------------------------------------------- SWEEP: audio

test('SWEEP audio: AudioNormalizer wraps a malformed processor port in a structured error (area control)', async () => {
	const bytes = new Uint8Array([1, 2, 3])
	// A non-function processor is invoked inside the guarded call and
	// surfaces as the structured processor-failed error, not a raw
	// TypeError; a missing processor refuses by name.
	await assert.rejects(() => new AudioNormalizer(123).normalizeAudio(bytes), isKernelCode('service/audio-normalize-processor-failed'))
	await assert.rejects(() => new AudioNormalizer().normalizeAudio(bytes), isKernelCode('service/audio-normalize-no-processor'))
	// Control: a working processor round-trips.
	const out = await new AudioNormalizer(async ({ audio }) => audio).normalizeAudio(bytes)
	assert.deepEqual(out.audio, bytes)
})
