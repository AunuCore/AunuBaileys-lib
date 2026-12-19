// fix320-g8.test.mjs — batch 3.0.20 group G8 regression tests:
// HB-975 addenda 12-33 + 47. Present-but-invalid options, arrays
// standing in for records/ports, and falsy credential fields used
// to be silently defaulted, dropped, or executed across the
// migration, store, focus-4, media, send, and socket surfaces.
// Every trial below asserts the structured refusal (or the
// preserved value) that only the fix produces. Fully offline:
// fake ports and in-memory stores only.

import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { composeClientPayload, snapshotClientPayloadOptions } from '../dist/esm/client/payload.js'
import { fetchLatestBaileysVersion, fetchLatestWaWebVersion } from '../dist/esm/client/wa-version.js'
import { MemoryCredsStore, normalizeCredentials, snapshotCredentials } from '../dist/esm/kernel/session/creds.js'
import { PairingMachine } from '../dist/esm/kernel/session/pairing.js'
import { ReconnectTimer, WsTransport, backoffDelay } from '../dist/esm/kernel/transport/index.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { computeMediaEncSha256 } from '../dist/esm/services/media.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { IqClient } from '../dist/esm/services/iq.js'
import { MediaService } from '../dist/esm/services/media.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PhotoReactions, ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { BroadcastRelay, KeepInChat } from '../dist/esm/services/relay-extras.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'
import { buildSoundSticker } from '../dist/esm/services/sound-sticker.js'
import { makeStatusStore } from '../dist/esm/services/status-store.js'
import { buildSticker } from '../dist/esm/services/sticker.js'
import { RecentMessageStore, ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'
import {
	MemoryAuthKeyValueStore,
	SingleFileKeyValueStore,
	makeAuthStateFromStore,
	useRedisAuthState,
	useSqliteAuthState
} from '../dist/esm/store/auth-state.js'
import { BoundedMap } from '../dist/esm/store/bounded-map.js'

const hasCode = (code) => (err) => err && err.code === code
const arrWith = (props = {}) => Object.assign([], props)
const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363000000000002@g.us'
const CHANNEL = '120363000000000001@newsletter'
const b64 = (bytes) => Buffer.from(bytes).toString('base64')

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iqResult = (content = []) => node('iq', { type: 'result' }, content)

const makePort = (responder = () => iqResult([])) => {
	const port = {
		sent: [],
		queries: [],
		handlers: new Map(),
		sendNode(sent) {
			port.sent.push(sent)
		},
		async query(sent) {
			port.queries.push(sent)
			return responder(sent)
		},
		onNode(tag, fn) {
			port.handlers.set(tag, fn)
			return () => port.handlers.delete(tag)
		},
		state() {
			return 'open'
		},
		creds() {
			return { me: { id: SELF } }
		}
	}
	return port
}

const makeBus = () => {
	const events = []
	const listeners = new Map()
	return {
		events,
		emit(name, payload) {
			events.push([name, payload])
			for (const fn of listeners.get(name) ?? []) {
				fn(payload)
			}
		},
		on(name, fn) {
			if (!listeners.has(name)) {
				listeners.set(name, new Set())
			}

			listeners.get(name).add(fn)
			return () => listeners.get(name).delete(fn)
		}
	}
}

// HB-795 add. 43 (3.0.22): normalization proves pair consistency,
// so creds fixtures carry genuine X25519 pairs (one per fill).
const genuinePairs = new Map()
const genuineRawPair = (fillByte) => {
	if (!genuinePairs.has(fillByte)) {
		const { publicKey, privateKey } = generateKeyPairSync('x25519')
		genuinePairs.set(fillByte, {
			public: new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
			private: new Uint8Array(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32))
		})
	}

	const pair = genuinePairs.get(fillByte)
	return { public: new Uint8Array(pair.public), private: new Uint8Array(pair.private) }
}
const validCreds = (patch = {}) =>
	normalizeCredentials({
		identityKey: genuineRawPair(3),
		noiseKey: genuineRawPair(5),
		registrationId: 42,
		...patch
	})

// ---- migration (HB-975 addenda 12/13/14/16) ---------------------------------

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/migration/legacy-auth/', import.meta.url))
const fixtureCreds = JSON.parse(await readFile(join(FIXTURE_DIR, 'creds.json'), 'utf8'))

const makeLegacyDir = async (files = {}, credsPatch = {}) => {
	const dir = await mkdtemp(join(tmpdir(), 'g8-legacy-'))
	// HB-625 addendum 19: the stores prove pair consistency at
	// save, so the legacy fixture's fill-pattern pairs are
	// replaced with genuine pairs before conversion.
	const genuineProvider = new EngineSignalProvider(new InMemorySignalStore())
	const genuineBundle = await genuineProvider.ownPreKeyBundle({ oneTimeCount: 1 })
	const genuineIdentity = await genuineProvider.identityKeyPair()
	const genuineNoise = await new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()
	const raw32 = (bytes) => (bytes.length === 33 ? bytes.slice(1) : bytes)
	const genuineCreds = {
		signedIdentityKey: { public: b64(raw32(genuineIdentity.publicKey)), private: b64(genuineIdentity.privateKey) },
		noiseKey: { public: b64(raw32(genuineNoise.publicKey)), private: b64(genuineNoise.privateKey) },
		signedPreKey: {
			keyId: genuineBundle.signedPreKey.keyId,
			keyPair: {
				public: b64(raw32(genuineBundle.signedPreKey.keyPair.publicKey)),
				private: b64(genuineBundle.signedPreKey.keyPair.privateKey)
			},
			signature: b64(genuineBundle.signedPreKey.signature)
		}
	}
	await writeFile(join(dir, 'creds.json'), JSON.stringify({ ...fixtureCreds, ...genuineCreds, ...credsPatch }))
	for (const [name, content] of Object.entries(files)) {
		await writeFile(join(dir, name), typeof content === 'string' ? content : JSON.stringify(content))
	}

	return dir
}

const senderKeyFile = (signing, patch = {}) => ({
	_senderKeyStates: [
		{
			senderKeyId: 777,
			senderChainKey: { iteration: 5, seed: b64(new Uint8Array(32).fill(11)) },
			senderSigningKey: { public: b64(signing.publicKey), private: b64(signing.privateKey) },
			senderMessageKeys: [{ iteration: 1, seed: b64(new Uint8Array(32).fill(12)) }],
			...patch
		}
	]
})

const genuineSigning = async () => new EngineSignalProvider(new InMemorySignalStore()).identityKeyPair()

test('HB-975 add. 12: applyMigration pre-validates sender/session shapes before any write lands', async () => {
	const signing = await genuineSigning()
	const dir = await makeLegacyDir({
		[`sender-key-${GROUP}__${PEER}.json`]: senderKeyFile(signing)
	})
	try {
		const converted = await convertLegacyAuthState(dir)
		assert.equal(converted.senderKeys.length, 1)

		const tamperings = [
			(result) => {
				result.senderKeys[0].state.distributionMessage = new Uint8Array(5000).fill(1)
			},
			(result) => {
				result.senderKeys[0].state.skippedMessageKeys = [{ iteration: 5, messageKey: new Uint8Array(32).fill(2) }]
			},
			(result) => {
				result.sessions = [{ address: '123 456.1', serialized: '{"x":1}' }]
			}
		]
		for (const tamper of tamperings) {
			const result = structuredClone(converted)
			// structuredClone drops Buffer prototypes; restore byte fields.
			result.senderKeys[0].state.chainKey = new Uint8Array(converted.senderKeys[0].state.chainKey)
			result.senderKeys[0].state.signingPublicKey = new Uint8Array(converted.senderKeys[0].state.signingPublicKey)
			result.senderKeys[0].state.signingPrivateKey = new Uint8Array(converted.senderKeys[0].state.signingPrivateKey)
			result.senderKeys[0].state.skippedMessageKeys = converted.senderKeys[0].state.skippedMessageKeys.map((entry) => ({
				iteration: entry.iteration,
				messageKey: new Uint8Array(entry.messageKey)
			}))
			tamper(result)
			const credsStore = new MemoryCredsStore()
			const signalStore = new InMemorySignalStore()
			await assert.rejects(applyMigration(result, { credsStore, signalStore }), hasCode('migration/bad-result'))
			// No partial writes: the creds store is still empty.
			assert.equal(await credsStore.load(), undefined)
		}

		// Control: the untouched conversion applies.
		const credsStore = new MemoryCredsStore()
		const summary = await applyMigration(converted, { credsStore, signalStore: new InMemorySignalStore() })
		assert.equal(summary.senderKeys, 1)
		assert.ok(await credsStore.load())
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('HB-975 add. 13: converter dedupes skipped iterations per entry and the migration applies', async () => {
	const signing = await genuineSigning()
	const dir = await makeLegacyDir({
		[`sender-key-${GROUP}__${PEER}.json`]: senderKeyFile(signing, {
			senderMessageKeys: [
				{ iteration: 4, seed: b64(new Uint8Array(32).fill(21)) },
				{ iteration: 4, seed: b64(new Uint8Array(32).fill(22)) }
			]
		})
	})
	try {
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.senderKeys.length, 1)
		assert.deepEqual(
			result.senderKeys[0].state.skippedMessageKeys.map((entry) => entry.iteration),
			[4]
		)
		const summary = await applyMigration(result, {
			credsStore: new MemoryCredsStore(),
			signalStore: new InMemorySignalStore()
		})
		assert.equal(summary.senderKeys, 1)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('HB-975 add. 14: 33-byte keys without the 0x05 prefix are rejected per entry, valid keys move', async () => {
	const signing = await genuineSigning()
	const badSigning = { publicKey: new Uint8Array(signing.publicKey), privateKey: signing.privateKey }
	badSigning.publicKey[0] = 0x06
	const badIdentityKey = new Uint8Array(33).fill(9)
	badIdentityKey[0] = 0x06
	const goodIdentityKey = new Uint8Array(33).fill(8)
	goodIdentityKey[0] = 0x05
	const dir = await makeLegacyDir(
		{
			[`sender-key-${GROUP}__${PEER}.json`]: senderKeyFile(badSigning)
		},
		{
			signalIdentities: [
				{ identifier: '628222', identityKey: b64(badIdentityKey) },
				{ identifier: '628333', identityKey: b64(goodIdentityKey) }
			]
		}
	)
	try {
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.senderKeys.length, 0)
		assert.deepEqual(
			result.peerIdentities.map((entry) => entry.identifier),
			['628333.0']
		)
		assert.ok(result.report.some((entry) => entry.component.startsWith('sender-key/') && entry.status === 'rejected'))
		assert.ok(result.report.some((entry) => entry.component === 'creds/signal-identities' && entry.status === 'rejected'))
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

test('HB-975 add. 16: malformed legacy identifiers and signing material reject per entry', async () => {
	const signing = await genuineSigning()
	// HB-975 addendum 58: the converter deep-validates session
	// records per file, so the valid-identifier file carries a
	// genuine session record (the identifier verdicts under
	// test are unchanged).
	const sessionStoreA = new InMemorySignalStore()
	const sessionA = new EngineSignalProvider(sessionStoreA)
	const sessionB = new EngineSignalProvider(new InMemorySignalStore())
	const sessionBundle = await sessionB.ownPreKeyBundle({ oneTimeCount: 1 })
	await sessionA.processPeerBundle('628222', {
		registrationId: await sessionB.registrationId(),
		identityKey: (await sessionB.identityKeyPair()).publicKey,
		signedPreKey: { keyId: sessionBundle.signedPreKey.keyId, publicKey: sessionBundle.signedPreKey.keyPair.publicKey, signature: sessionBundle.signedPreKey.signature },
		oneTimePreKey: { keyId: sessionBundle.preKeys[0].keyId, publicKey: sessionBundle.preKeys[0].keyPair.publicKey }
	})
	await sessionA.encryptForPeer('628222', new TextEncoder().encode('seed'))
	const sessionRecord = JSON.parse(await sessionStoreA.loadSession('628222.0'))
	const dir = await makeLegacyDir({
		'session-123.evil.json': sessionRecord,
		'session-!!!_1.json': sessionRecord,
		'session-peer:456:_1.json': sessionRecord,
		'session-628222-5@s_whatsapp_net.json': sessionRecord,
		[`sender-key-evil@newsletter__${PEER}.json`]: senderKeyFile(signing),
		[`sender-key-${GROUP}__${PEER}.json`]: senderKeyFile(signing, {
			senderSigningKey: { public: b64(signing.publicKey), private: b64(new Uint8Array(4).fill(1)) }
		})
	})
	try {
		const result = await convertLegacyAuthState(dir)
		assert.deepEqual(
			result.sessions.map((entry) => entry.address),
			['628222.5']
		)
		assert.equal(result.senderKeys.length, 0)
		const rejectedSessions = result.report.filter((entry) => entry.component.startsWith('session/') && entry.status === 'rejected')
		assert.equal(rejectedSessions.length, 3)
		const rejectedSenderKeys = result.report.filter((entry) => entry.component.startsWith('sender-key/') && entry.status === 'rejected')
		assert.equal(rejectedSenderKeys.length, 2)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})

// ---- creds + stores (HB-975 addenda 15/21/27/32) -----------------------------

test('HB-975 add. 15: falsy-but-present credential fields survive both creds stores', async () => {
	// Batch 3.0.32 integration (HB-974 addendum 85): the
	// falsy stamp now rides a complete answered provisional
	// set — a generatedAt beside the `me` with no ref (and
	// no code/ephemeral) is an incomplete marker set and
	// refuses at coherence. The falsy-but-present verdicts
	// under test (stamp 0, empty name) are unchanged.
	const creds = validCreds({
		pairingCode: 'ABCD1234',
		pairingEphemeralKeyPair: genuineRawPair(9),
		pairingCodeRef: new Uint8Array([1, 2, 3]),
		pairingCodeGeneratedAt: 0,
		me: { id: SELF, name: '' }
	})

	const memory = new MemoryCredsStore()
	await memory.save(creds)
	const memoryLoaded = await memory.load()
	assert.equal(memoryLoaded.pairingCodeGeneratedAt, 0)
	assert.equal(memoryLoaded.me.name, '')

	const adapter = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await adapter.credsStore.save(creds)
	const adapterLoaded = await adapter.credsStore.load()
	assert.equal(adapterLoaded.pairingCodeGeneratedAt, 0)
	assert.equal(adapterLoaded.me.name, '')
	adapter.dispose()
})

test('HB-975 add. 21: invalid store options refuse instead of defaulting', () => {
	assert.throws(() => makeStatusStore({ maxEntries: 0 }), hasCode('runtime/status-invalid-options'))
	assert.throws(() => makeStatusStore({ maxEntries: -1 }), hasCode('runtime/status-invalid-options'))
	assert.throws(() => makeStatusStore({ maxEntries: 1.5 }), hasCode('runtime/status-invalid-options'))
	assert.throws(() => makeStatusStore({ maxEntries: '2' }), hasCode('runtime/status-invalid-options'))
	assert.throws(() => makeStatusStore('x'), hasCode('runtime/status-invalid-options'))
	assert.throws(() => makeStatusStore(arrWith({ maxEntries: 2 })), hasCode('runtime/status-invalid-options'))
	assert.ok(makeStatusStore({ maxEntries: 2 }))

	assert.throws(() => new InMemorySignalStore(arrWith({})), hasCode('config/invalid-options'))
	assert.ok(new InMemorySignalStore({}))

	assert.throws(() => makeAuthStateFromStore(new MemoryAuthKeyValueStore(), arrWith({})), hasCode('config/invalid-options'))
})

test('HB-975 add. 27: explicit null/non-function auth-state options refuse; only absence defaults', async () => {
	assert.throws(
		() => makeAuthStateFromStore(new MemoryAuthKeyValueStore(), { namespace: null }),
		hasCode('config/invalid-namespace')
	)
	const storeWithBadDispose = new MemoryAuthKeyValueStore()
	storeWithBadDispose.dispose = 'x'
	assert.throws(() => makeAuthStateFromStore(storeWithBadDispose), hasCode('config/invalid-auth-store'))

	const dir = await mkdtemp(join(tmpdir(), 'g8-auth-'))
	try {
		assert.throws(
			() => new SingleFileKeyValueStore(join(dir, 'auth.json'), { fileLockTimeoutMs: null }),
			hasCode('config/invalid-file-lock-timeout')
		)
		assert.throws(
			() => new SingleFileKeyValueStore(join(dir, 'auth.json'), arrWith({})),
			hasCode('config/invalid-options')
		)
		assert.ok(new SingleFileKeyValueStore(join(dir, 'auth.json'), { fileLockTimeoutMs: 1000 }))
	} finally {
		await rm(dir, { recursive: true, force: true })
	}

	const sqlClient = { query: async () => [], execute: async () => {} }
	assert.throws(() => useSqliteAuthState(sqlClient, { table: null }), hasCode('config/invalid-table'))
	const redisClient = { get: async () => null, set: async () => 'OK', del: async () => 1, keys: async () => [] }
	assert.throws(() => useRedisAuthState(redisClient, { keyPrefix: null }), hasCode('config/invalid-redis-prefix'))
})

test('HB-975 add. 32: arrays are refused as credential/store input records', async () => {
	const meArray = arrWith({ id: SELF })
	assert.throws(() => validCreds({ me: meArray }), hasCode('session/bad-credentials'))
	assert.throws(() => normalizeCredentials(arrWith({})), hasCode('session/bad-credentials'))

	const creds = validCreds()
	const pairArray = arrWith({ publicKey: creds.identityKey.publicKey, privateKey: creds.identityKey.privateKey })
	assert.throws(() => snapshotCredentials({ ...creds, identityKey: pairArray }), hasCode('session/bad-credentials'))
	assert.throws(() => snapshotCredentials(arrWith({ ...creds })), hasCode('session/bad-credentials'))

	const memory = new MemoryCredsStore()
	await assert.rejects(memory.save(arrWith({ ...creds })), hasCode('session/bad-credentials'))

	const adapter = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const preKeyArray = arrWith({ keyId: 3, keyPair: { publicKey: new Uint8Array(32).fill(1), privateKey: new Uint8Array(32).fill(2) } })
	await assert.rejects(adapter.signalStore.savePreKey(preKeyArray), hasCode('auth-state/invalid-record'))
	await assert.rejects(
		adapter.credsStore.savePairingWindow(arrWith({ attempts: 1, windowStartedAt: 0 })),
		(err) => err && typeof err.code === 'string' && err.code.startsWith('auth-state/')
	)
	adapter.dispose()

	assert.throws(() => new BoundedMap(arrWith({ maxEntries: 2 })), hasCode('config/invalid-options'))
	assert.ok(new BoundedMap({ maxEntries: 2 }))
})

// ---- watchdog + signal provider (HB-975 addenda 17/18/24) -------------------

test('HB-975 add. 17: non-function watchdog probes/clock refuse at construction', () => {
	const bus = makeBus()
	assert.throws(() => new SessionWatchdogService({ bus, isConnected: 'x' }), hasCode('service/invalid-request'))
	assert.throws(() => new SessionWatchdogService({ bus, isHealthy: 42 }), hasCode('service/invalid-request'))
	assert.throws(() => new SessionWatchdogService({ bus, now: null }), hasCode('service/invalid-request'))
	assert.throws(() => new SessionWatchdogService(arrWith({ bus })), hasCode('service/invalid-request'))
	const watchdog = new SessionWatchdogService({ bus, isConnected: () => true, isHealthy: () => true, now: () => 0 })
	watchdog.dispose()
})

test('HB-975 add. 18: present-but-non-function optional signal store slots refuse at construction', () => {
	for (const slot of ['loadPreKeyHighWater', 'savePreKeyHighWater', 'signedPreKeyIds', 'removeSession']) {
		const store = new InMemorySignalStore()
		store[slot] = 'x'
		assert.throws(() => new EngineSignalProvider(store), hasCode('signal/invalid-argument'), slot)
	}

	const store = new InMemorySignalStore()
	store.loadPreKeyHighWater = null
	assert.throws(() => new EngineSignalProvider(store), hasCode('signal/invalid-argument'))
	assert.ok(new EngineSignalProvider(new InMemorySignalStore()))
})

test('HB-975 add. 24: EngineSignalProvider refuses array/null store and array options', () => {
	assert.throws(() => new EngineSignalProvider(arrWith({})), hasCode('signal/invalid-argument'))
	assert.throws(() => new EngineSignalProvider(null), hasCode('signal/invalid-argument'))
	assert.throws(() => new EngineSignalProvider(new InMemorySignalStore(), arrWith({})), hasCode('signal/invalid-argument'))
	assert.ok(new EngineSignalProvider(new InMemorySignalStore(), {}))
})

// ---- focus-4 services (HB-975 addenda 19/25/30) ------------------------------

test('HB-975 add. 19: invalid groups/newsletter options refuse instead of defaulting', async () => {
	const port = makePort()
	assert.throws(() => new GroupsService(port, undefined, { metadataCacheSize: '0' }), hasCode('service/invalid-request'))
	assert.throws(() => new GroupsService(port, undefined, { metadataCacheSize: -1 }), hasCode('service/invalid-request'))
	assert.throws(() => new GroupsService(port, undefined, { metadataCacheSize: 1.5 }), hasCode('service/invalid-request'))
	assert.throws(() => new GroupsService(port, undefined, { metadataCacheSize: 1e12 }), hasCode('service/invalid-request'))
	assert.throws(() => new GroupsService(port, undefined, 'x'), hasCode('service/invalid-request'))
	const groups = new GroupsService(port, undefined, { metadataCacheSize: 16 })
	await assert.rejects(groups.getGroupMetadata(GROUP, { fresh: 'false' }), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
	groups.dispose()

	const newsletter = new NewsletterService(makePort())
	await assert.rejects(
		newsletter.newsletterBatchAction('follow', [CHANNEL], { delayMs: 'x', sleep: async () => {} }),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		newsletter.newsletterBatchAction('follow', [CHANNEL], { delayMs: Number.NaN, sleep: async () => {} }),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		newsletter.newsletterBatchAction('follow', [CHANNEL], { delayMs: -5, sleep: async () => {} }),
		hasCode('service/invalid-request')
	)
	const outcomes = await newsletter.newsletterBatchAction('follow', [CHANNEL], { delayMs: 0, sleep: async () => {} })
	assert.equal(outcomes.length, 1)
})

test('HB-975 add. 25: array ports/buses/options refuse in focus-4 constructors', () => {
	const port = makePort()
	const bus = makeBus()
	const arrayPort = arrWith({ query: async () => iqResult([]), onNode: () => () => {}, sendNode() {}, creds: () => ({}) })
	const arrayBus = arrWith({ on: () => () => {}, emit() {} })

	assert.throws(() => new GroupsService(arrayPort), hasCode('service/invalid-request'))
	assert.throws(() => new GroupsService(port, arrayBus), hasCode('service/invalid-request'))
	assert.throws(() => new GroupsService(port, undefined, arrWith({})), hasCode('service/invalid-request'))
	assert.throws(() => new NotificationsService(arrayPort), hasCode('service/invalid-request'))
	assert.throws(() => new NotificationsService(port, arrayBus), hasCode('service/invalid-request'))
	assert.throws(() => new NotificationsService(port, undefined, arrWith({})), hasCode('service/invalid-request'))
	assert.throws(() => new CommunitiesService(arrayPort), hasCode('service/invalid-request'))
	assert.throws(() => new CommunitiesService(port, arrayBus), hasCode('service/invalid-request'))
	assert.throws(() => new IqClient(arrayPort), hasCode('service/invalid-request'))
	assert.throws(() => new AppStatePatcher(arrayPort), hasCode('service/invalid-request'))
	assert.throws(() => new ChatsService(arrayPort), hasCode('service/invalid-request'))
	assert.throws(() => new ChatsService(port, arrayBus), hasCode('service/invalid-request'))
	assert.throws(() => new ChatsService(port, bus, arrWith({ applyPatch: async () => {} })), hasCode('service/invalid-request'))
	assert.throws(() => new NewsletterService(port, arrayBus), hasCode('service/invalid-request'))

	// Controls: the same services construct over record ports/buses.
	assert.ok(new GroupsService(port, bus))
	assert.ok(new NotificationsService(port, bus))
	assert.ok(new CommunitiesService(port, bus))
	assert.ok(new ChatsService(port, bus))
})

test('HB-975 add. 30: array input records refuse in focus-4 methods', async () => {
	const port = makePort()
	const groups = new GroupsService(port)
	await assert.rejects(groups.settingUpdate(GROUP, arrWith({ announce: true })), hasCode('service/invalid-request'))
	await assert.rejects(groups.getGroupMetadata(GROUP, arrWith({ fresh: true })), hasCode('service/invalid-request'))
	groups.dispose()

	const chats = new ChatsService(port, makeBus())
	await assert.rejects(chats.chatModify(PEER, arrWith({ archive: true })), hasCode('service/invalid-request'))
	await assert.rejects(
		chats.chatModify(PEER, { star: arrWith({ messageId: 'M1', starred: true }) }),
		hasCode('service/invalid-request')
	)
	assert.throws(
		() => chats.buildDirectChatThemeContent(arrWith({ wallpaper: { kind: 'default', isDoodleEnabled: true } })),
		hasCode('service/invalid-request')
	)
	assert.ok(chats.buildDirectChatThemeContent({ wallpaper: { kind: 'default', isDoodleEnabled: true } }))

	const communities = new CommunitiesService(port)
	const key = { id: 'M1', remoteJid: GROUP, fromMe: false }
	const invite = { inviteCode: 'CODE123', groupJid: GROUP }
	await assert.rejects(communities.communityAcceptInviteV4(arrWith({ ...key }), invite), hasCode('service/invalid-request'))
	await assert.rejects(communities.communityAcceptInviteV4(key, arrWith({ ...invite })), hasCode('service/invalid-request'))

	const newsletter = new NewsletterService(port)
	await assert.rejects(
		newsletter.newsletterBatchAction('follow', [CHANNEL], arrWith({ delayMs: 0 })),
		hasCode('service/invalid-request')
	)
})

// ---- media (HB-975 addenda 20/26/31) ------------------------------------------

const vp8lWebP = (width, height) => {
	const bits = (width - 1) | ((height - 1) << 14)
	const data = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	data[0] = 0x2f
	new DataView(data.buffer).setUint32(1, bits, true)
	const chunk = new Uint8Array(8 + data.length + (data.length % 2))
	chunk.set([0x56, 0x50, 0x38, 0x4c], 0)
	new DataView(chunk.buffer).setUint32(4, data.length, true)
	chunk.set(data, 8)
	const out = new Uint8Array(12 + chunk.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + chunk.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(chunk, 12)
	return out
}

const mediaPort = () => {
	const port = makePort(() =>
		iqResult([
			node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'up.example.test' })])
		])
	)
	return port
}

// HB-957 addendum 2 fixture amendment: the descriptor hash
// is the SHA-256 of the bytes handed to the port.
// Batch 3.0.25 amendment (item 76): the enc hash is the
// one this mediaKey produces over the uploaded bytes.
const uploadDescriptor = (bytes, mediaType = 'sticker') => ({
	url: 'https://mmg.whatsapp.net/v/x',
	mimetype: 'image/webp',
	fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()),
	fileEncSha256: computeMediaEncSha256(new Uint8Array(32).fill(9), mediaType, bytes),
	mediaKey: new Uint8Array(32).fill(9),
	fileLength: 100,
	directPath: '/v/x',
	width: 512,
	height: 512
})

test('HB-975 add. 20: invalid media options refuse instead of silently rerouting', async () => {
	assert.throws(() => new MediaService(mediaPort(), undefined, { customUploadHosts: 'up.example.test' }), hasCode('service/invalid-request'))
	assert.throws(() => new MediaService(mediaPort(), undefined, { customUploadHosts: [42] }), hasCode('service/invalid-request'))
	assert.throws(() => new MediaService(mediaPort(), undefined, { maxDownloadBytes: 1e18 }), hasCode('service/invalid-request'))
	assert.ok(new MediaService(mediaPort(), undefined, { customUploadHosts: ['up.example.test'], maxDownloadBytes: 1024 }))

	const media = new MediaService(mediaPort(), undefined, {
		fetch: async () => {
			throw new Error('fetch must not run for a refused call')
		}
	})
	await assert.rejects(media.refreshMediaConn('false'), hasCode('service/invalid-request'))
	await assert.rejects(
		media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', newsletter: 'true' }),
		hasCode('service/invalid-request')
	)
})

test('HB-975 add. 26: array ports/options refuse in media constructors', () => {
	const arrayPort = arrWith({ query: async () => iqResult([]) })
	assert.throws(() => new MediaService(arrayPort), hasCode('service/invalid-request'))
	assert.throws(() => new MediaService(mediaPort(), undefined, arrWith({})), hasCode('service/invalid-request'))
	assert.throws(() => new MediaService(mediaPort(), arrWith({ emit() {} })), hasCode('service/invalid-request'))

	assert.throws(() => new ViewOnceDownloader(async () => new Uint8Array(), arrWith({})), hasCode('runtime/view-once-invalid-options'))
	assert.throws(() => new RecentMessageStore(arrWith({})), hasCode('runtime/recent-store-invalid-options'))
	assert.ok(new RecentMessageStore({}))

	const photoOptions = arrWith({ upload: async (bytes) => uploadDescriptor(bytes), send: async () => {} })
	assert.throws(() => new PhotoReactions(photoOptions), hasCode('runtime/photo-reaction-invalid-options'))
	assert.ok(new PhotoReactions({ upload: async (bytes) => uploadDescriptor(bytes), send: async () => {} }))

	const source = { onReaction: () => () => {} }
	assert.throws(() => new ReactionTapWatcher(arrWith({ ...source }), () => {}), hasCode('runtime/reaction-tap-invalid-options'))
	assert.throws(() => new ReactionTapWatcher(source, () => {}, arrWith({})), hasCode('runtime/reaction-tap-invalid-options'))
})

test('HB-975 add. 31: array media input records refuse; upload options are validated and snapshotted', async () => {
	const media = new MediaService(mediaPort(), undefined, {
		fetch: async () => {
			throw new Error('fetch must not run for a refused call')
		}
	})
	await assert.rejects(media.downloadMedia(arrWith({ mediaType: 'image' })), hasCode('service/invalid-request'))
	await assert.rejects(
		media.uploadMedia(new Uint8Array([1]), arrWith({ mediaType: 'image' })),
		hasCode('service/invalid-request')
	)

	const downloader = new ViewOnceDownloader(async () => new Uint8Array([1]))
	const stored = {
		id: 'M1',
		chatId: PEER,
		from: PEER,
		fromMe: false,
		content: { text: 'halo' },
		timestamp: 1700000000000
	}
	await assert.rejects(downloader.downloadViewOnce(arrWith({ ...stored })), hasCode('runtime/view-once-invalid-input'))
	await assert.rejects(downloader.downloadViewOnce(stored), hasCode('runtime/view-once-no-media'))

	const seenUploadOptions = []
	const upload = async (bytes, mediaType, options) => {
		seenUploadOptions.push(options)
		return uploadDescriptor(bytes)
	}
	await assert.rejects(buildSticker(upload, vp8lWebP(64, 64), undefined, arrWith({})), hasCode('service/invalid-request'))
	await assert.rejects(buildSticker(upload, vp8lWebP(64, 64), undefined, { newsletter: 'true' }), hasCode('service/invalid-request'))
	const callerOptions = { newsletter: true }
	const built = await buildSticker(upload, vp8lWebP(64, 64), undefined, callerOptions)
	assert.ok(built.protoBytes.length > 0)
	assert.deepEqual(seenUploadOptions.at(-1), { newsletter: true })
	assert.notEqual(seenUploadOptions.at(-1), callerOptions)

	await assert.rejects(
		buildSoundSticker(upload, vp8lWebP(64, 64), new Uint8Array(100), undefined, arrWith({})),
		hasCode('service/invalid-request')
	)
	await assert.rejects(
		buildSoundSticker(upload, vp8lWebP(64, 64), new Uint8Array(100), undefined, { newsletter: 1 }),
		hasCode('service/invalid-request')
	)
})

// ---- messages + send path (HB-975 addenda 22/28/33/47) ------------------------

const makeMessagesParts = (patch = {}) => {
	const bus = new TypedBus()
	const handlers = new Map()
	const sent = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => new Uint8Array([1]),
		decryptFromGroup: async () => new Uint8Array([1]),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined,
		...(patch.signal ?? {})
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode(sentNode) {
			sent.push(sentNode)
		},
		onNode(tag, handler) {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		...(patch.port ?? {})
	}
	return { bus, port, signal, sent }
}

const makeMessages = (patch = {}, options = {}) => {
	const parts = makeMessagesParts(patch)
	const svc = new MessagesService(parts.port, parts.bus, { sleep: async () => {}, now: () => 1700000000000, ...options })
	return { svc, ...parts }
}

test('HB-975 add. 22: invalid MessagesService options refuse instead of defaulting', () => {
	assert.throws(() => makeMessages({}, { lockTimeoutMs: '5000' }), hasCode('messages/invalid-input'))
	assert.throws(() => makeMessages({}, { lockTimeoutMs: Number.NaN }), hasCode('messages/invalid-input'))
	assert.throws(() => makeMessages({}, { readReceiptsPrivacy: 42 }), hasCode('messages/invalid-input'))
	assert.throws(() => makeMessages({}, { readReceiptsPrivacy: '' }), hasCode('messages/invalid-input'))
	assert.throws(() => makeMessages({}, { viewOnceResend: 'true' }), hasCode('messages/invalid-input'))
	assert.throws(() => makeMessages({ port: { sendNodeTracked: 'x' } }), hasCode('messages/invalid-input'))
	assert.throws(() => makeMessages({ signal: { peerSessionInfo: 'x' } }), hasCode('messages/invalid-input'))
	assert.throws(
		() => makeMessages({}, { store: { upsert: async () => {}, get: async () => undefined, getInbound: 42 } }),
		hasCode('messages/invalid-input')
	)
	assert.throws(() => makeMessages({}, { store: null }), hasCode('messages/invalid-input'))

	const { svc } = makeMessages({}, { lockTimeoutMs: 5000, readReceiptsPrivacy: 'none', viewOnceResend: true })
	svc.dispose()
})

test('HB-975 add. 28: array send guards refuse across messages, queue, and relay', async () => {
	const { svc, sent } = makeMessages()
	try {
		await assert.rejects(svc.send(PEER, { text: 'halo' }, arrWith({})), hasCode('messages/invalid-input'))
		assert.equal(sent.length, 0)
		const stored = await svc.send(PEER, { text: 'halo' })
		assert.ok(stored.id)
		assert.equal(sent.length, 1)
	} finally {
		svc.dispose()
	}

	assert.throws(() => new SendQueue(async () => {}, arrWith({})), hasCode('runtime/send-queue-invalid-options'))
	const queue = new SendQueue(async () => 'ok', {})
	await assert.rejects(queue.send(PEER, arrWith({ text: 'halo' })), hasCode('runtime/send-queue-invalid-entry'))
	assert.equal(await queue.send(PEER, { text: 'halo' }), 'ok')
	queue.dispose()

	const relay = new BroadcastRelay(arrWith({ send: async () => {} }))
	await assert.rejects(relay.relay([PEER], { text: 'halo' }), hasCode('service/broadcast-no-sender'))

	const keepKey = { chat: PEER, id: 'M1', fromMe: false }
	const arrayPort = arrWith({ setKept: async () => {} })
	await assert.rejects(new KeepInChat(arrayPort).keepMessage(keepKey), hasCode('service/keep-in-chat-no-port'))
	await assert.rejects(new KeepInChat({}).keepMessage(keepKey), hasCode('service/keep-in-chat-no-port'))
	let kept = 0
	const keptResult = await new KeepInChat({
		setKept: async () => {
			kept += 1
		}
	}).keepMessage(keepKey)
	assert.equal(keptResult.keep, true)
	assert.equal(kept, 1)
})

test('HB-975 add. 33: array MessagesService constructor inputs refuse', () => {
	const parts = makeMessagesParts()
	assert.throws(() => new MessagesService(arrWith({ ...parts.port }), parts.bus), hasCode('messages/invalid-input'))
	assert.throws(() => new MessagesService(parts.port, arrWith({ on: () => {}, emit() {} })), hasCode('messages/invalid-input'))
	assert.throws(() => new MessagesService(parts.port, parts.bus, arrWith({})), hasCode('messages/invalid-input'))

	const arraySignal = makeMessagesParts()
	arraySignal.port.signal = arrWith({ ...arraySignal.signal })
	assert.throws(() => new MessagesService(arraySignal.port, arraySignal.bus), hasCode('messages/invalid-input'))

	assert.throws(
		() => makeMessages({}, { store: arrWith({ upsert: async () => {}, get: async () => undefined }) }),
		hasCode('messages/invalid-input')
	)
	assert.throws(
		() => makeMessages({}, { historySyncProcessor: arrWith({ handleNotification: async () => {} }) }),
		hasCode('messages/invalid-input')
	)
})

test('HB-975 add. 47: arrays refuse as send opts, ciphertext results, and queue content', async () => {
	const { svc } = makeMessages({
		signal: {
			encryptForPeer: async () => arrWith({ kind: 'msg', body: new Uint8Array([1]) })
		}
	})
	try {
		await assert.rejects(svc.send(PEER, { text: 'halo' }, arrWith({})), hasCode('messages/invalid-input'))
		await assert.rejects(svc.send(PEER, { text: 'halo' }), hasCode('signal/encrypt-failed'))
	} finally {
		svc.dispose()
	}

	assert.throws(() => new SendQueue(async () => 'ok', arrWith({})), hasCode('runtime/send-queue-invalid-options'))
	const queue = new SendQueue(async () => 'ok', {})
	await assert.rejects(queue.send(PEER, arrWith({ text: 'halo' })), hasCode('runtime/send-queue-invalid-entry'))
	queue.dispose()
})

// ---- transport + pairing + client (HB-975 addenda 23/29) ---------------------

test('HB-975 add. 23: ReconnectTimer validates its callback and reports the armed delay', async () => {
	assert.throws(() => new ReconnectTimer({ baseMs: 5 }, 'x'), hasCode('transport/bad-options'))
	assert.throws(() => new ReconnectTimer({ baseMs: 5 }, null), hasCode('transport/bad-options'))

	let fired = 0
	const timer = new ReconnectTimer({ baseMs: 5, factor: 2, maxMs: 50 }, () => {
		fired += 1
	})
	try {
		assert.equal(timer.schedule(), 5)
		// A second schedule while pending reports the armed 5 ms,
		// not the next attempt's 10 ms.
		assert.equal(timer.schedule(), 5)
		assert.equal(timer.attempts, 1)
		await new Promise((resolve) => setTimeout(resolve, 30))
		assert.equal(fired, 1)
		assert.equal(timer.pending, false)
	} finally {
		timer.stop()
	}
})

test('HB-975 add. 29: array/null/non-function socket and pairing options refuse', async () => {
	assert.throws(() => backoffDelay(0, null), hasCode('transport/bad-options'))
	assert.throws(() => backoffDelay(0, []), hasCode('transport/bad-options'))
	assert.throws(() => backoffDelay(0, 'x'), hasCode('transport/bad-options'))
	assert.equal(backoffDelay(1, { baseMs: 100, factor: 2, maxMs: 1000 }), 200)
	assert.throws(() => new ReconnectTimer([], () => {}), hasCode('transport/bad-options'))

	assert.throws(() => new WsTransport(arrWith({ url: 'wss://example.test' })), hasCode('transport/bad-options'))
	assert.throws(() => new WsTransport({ url: 'wss://example.test', headers: 'abc' }), hasCode('transport/bad-options'))
	assert.throws(() => new WsTransport({ url: 'wss://example.test', reconnect: [] }), hasCode('transport/bad-options'))
	assert.ok(new WsTransport({ url: 'wss://example.test' }))

	assert.throws(() => new PairingMachine(arrWith({})), hasCode('session/bad-pairing-config'))
	assert.throws(() => new PairingMachine({ maxAttempts: null }), hasCode('session/bad-pairing-config'))
	assert.throws(() => new PairingMachine({ attemptWindowMs: null }), hasCode('session/bad-pairing-config'))
	assert.ok(new PairingMachine({ maxAttempts: 3 }))

	assert.throws(() => snapshotClientPayloadOptions(null), hasCode('session/bad-client-payload-options'))
	assert.throws(() => snapshotClientPayloadOptions([]), hasCode('session/bad-client-payload-options'))
	assert.throws(
		() => snapshotClientPayloadOptions({ appVersion: arrWith({ primary: 2, secondary: 3000, tertiary: 1 }) }),
		hasCode('session/bad-client-payload-options')
	)
	assert.throws(() => composeClientPayload(validCreds(), null), hasCode('session/bad-client-payload-options'))

	await assert.rejects(fetchLatestWaWebVersion([]), hasCode('session/bad-version-options'))
	await assert.rejects(fetchLatestBaileysVersion(null), hasCode('session/bad-version-options'))

	const reconnectConnect = async () => ({ events: { on: () => () => {} }, connect: async () => {}, end: async () => {} })
	assert.throws(
		() => createReconnectManager({ connect: reconnectConnect, antiBan: [] }),
		hasCode('runtime/reconnect-invalid-options')
	)
	assert.throws(
		() => createReconnectManager(arrWith({ connect: reconnectConnect })),
		hasCode('runtime/reconnect-invalid-options')
	)

	const url = 'wss://example.test'
	assert.throws(() => createClient(arrWith({ url })), hasCode('config/bad-client-options'))
	assert.throws(() => createClient({ url, signalProvider: 42 }), hasCode('config/bad-client-options'))
	assert.throws(() => createClient({ url, signalProvider: null }), hasCode('config/bad-client-options'))
	assert.throws(() => createClient({ url, transportFactory: null }), hasCode('config/bad-client-options'))
	assert.throws(() => createClient({ url, transportFactory: 42 }), hasCode('config/bad-client-options'))
	assert.throws(() => createClient({ url, headers: 'abc' }), hasCode('config/bad-client-options'))
	assert.throws(() => createClient({ url, routingInfo: 'abc' }), hasCode('config/bad-client-options'))
	assert.throws(() => createClient({ url, payloadOptions: null }), hasCode('session/bad-client-payload-options'))
	assert.throws(() => createClient({ url, certRootPublicKey: 'x' }), hasCode('config/bad-client-options'))
	assert.throws(() => createClient({ url, certRootSerial: '0' }), hasCode('config/bad-client-options'))
	assert.throws(() => createClient({ url, certNowSeconds: '1' }), hasCode('config/bad-client-options'))
	assert.throws(() => createClient({ url, reconnect: [] }), hasCode('config/bad-client-options'))
	assert.throws(() => createClient({ url, reconnect: { backoff: [] } }), hasCode('config/bad-client-options'))
	assert.throws(() => createClient({ url, credsStore: [] }), hasCode('config/invalid-creds-store'))

	const client = createClient({ url })
	await client.end()
})
