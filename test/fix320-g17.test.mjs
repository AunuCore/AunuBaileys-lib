// fix320-g17.test.mjs — batch 3.0.20 cluster G17 (misc part 4)
// regression tests: HB-636 add. 24-28, HB-899 add. 8/9,
// HB-729 add. 11, HB-507 add. 2/3, HB-1015 add. 11-16,
// HB-878 add. 14/15, HB-950 add. 4, HB-698 add. 29,
// HB-1012 add. 4, HB-877 add. 12, HB-1038, HB-736 add. 1,
// HB-696 add. 3, HB-609 add. 56, HB-627 add. 6,
// HB-1019 add. 4, HB-1034 add. 1, HB-614 add. 17.
// Fully offline against in-memory stores and fake ports.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { fetchLatestWaWebVersion } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { AppStatePatcher } from '../dist/esm/services/appstate.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { snapshotPlainValue } from '../dist/esm/services/content.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { isValidMediaDownloadUrl, MediaService } from '../dist/esm/services/media.js'
import { ButtonBuilder } from '../dist/esm/services/message-builder.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PresenceService } from '../dist/esm/services/presence.js'
import { ReactionTapWatcher } from '../dist/esm/services/photo-reactions.js'
import { buildQuizPoll, QuizPollTracker } from '../dist/esm/services/quiz-poll.js'
import { SessionWatchdogService } from '../dist/esm/services/session-watchdog.js'
import { makeStatusStore } from '../dist/esm/services/status-store.js'
import {
	makeAuthStateFromStore,
	MemoryAuthKeyValueStore,
	MongoKeyValueStore,
	SqlKeyValueStore
} from '../dist/esm/store/auth-state.js'

const hasCode = (code) => (error) => error && error.code === code
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const ATK = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'
const GROUP2 = '120363999@g.us'

// ---- signal pair harness (HB-636) -------------------------------------------

async function signalPair() {
	const sa = new InMemorySignalStore()
	const sb = new InMemorySignalStore()
	const a = new EngineSignalProvider(sa)
	const b = new EngineSignalProvider(sb)
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('628222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: bundle.signedPreKey.keyId,
			publicKey: bundle.signedPreKey.keyPair.publicKey,
			signature: bundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	return { a, b, sa, sb }
}

const encPeer = (provider, peer, text) => provider.encryptForPeer(peer, new TextEncoder().encode(text))
const decPeer = async (provider, peer, message) => new TextDecoder().decode(await provider.decryptFromPeer(peer, message.kind, message.body))

const mutateSession = async (store, address, mutate) => {
	const record = JSON.parse(await store.loadSession(address))
	mutate(record)
	await store.saveSession(address, JSON.stringify(record))
	return record
}

// HB-625 addendum 19: mutations the save guard refuses
// inject through a loadSession override on a fresh provider.
const providerWithMutated = async (store, address, mutate) => {
	const record = JSON.parse(await store.loadSession(address))
	mutate(record)
	const text = JSON.stringify(record)
	const wrapped = Object.create(store)
	wrapped.loadSession = async (addr) => (addr === address ? text : store.loadSession(addr))
	return new EngineSignalProvider(wrapped)
}

test('HB-636 add. 24: closed-only record is no-session for encrypt, unknown to peerSessionInfo, still decrypts', async () => {
	const { a, b, sa } = await signalPair()
	const first = await encPeer(a, '628222', 'm0')
	await mutateSession(sa, '628222.0', (record) => {
		for (const entry of Object.values(record._sessions)) {
			entry.indexInfo.closed = 1700000000000
		}
	})
	assert.equal(await a.peerSessionInfo('628222'), undefined)
	await assert.rejects(() => encPeer(a, '628222', 'x'), hasCode('signal/no-session'))
	assert.equal(await decPeer(b, '628111', first), 'm0')

	const control = await signalPair()
	assert.ok((await control.a.peerSessionInfo('628222')) !== undefined)
	assert.ok((await encPeer(control.a, '628222', 'x')).kind !== undefined)
})

test('HB-636 add. 25: non-canonical base64 in a group distribution is refused', async () => {
	const sa = new InMemorySignalStore()
	const sb = new InMemorySignalStore()
	const a = new EngineSignalProvider(sa)
	const b = new EngineSignalProvider(sb)
	const { distributionMessage } = await a.createGroupSession('120363000000000000@g.us')
	const payload = JSON.parse(new TextDecoder().decode(distributionMessage))
	const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
	const chainKey = payload.chainKey
	const idx = alphabet.indexOf(chainKey[chainKey.length - 2])
	const nonCanon = chainKey.slice(0, -2) + alphabet[(idx & ~3) | ((idx + 1) & 3)] + '='
	assert.ok(Buffer.from(chainKey, 'base64').equals(Buffer.from(nonCanon, 'base64')))
	await assert.rejects(
		() => b.processGroupDistribution('120363000000000000@g.us', '628111', new TextEncoder().encode(JSON.stringify({ ...payload, chainKey: nonCanon }))),
		hasCode('signal/invalid-distribution')
	)

	const control = new EngineSignalProvider(new InMemorySignalStore())
	await control.processGroupDistribution('120363000000000000@g.us', '628111', distributionMessage)
	const groupMessage = await a.encryptForGroup('120363000000000000@g.us', new TextEncoder().encode('hello'))
	assert.equal(new TextDecoder().decode(await control.decryptFromGroup('120363000000000000@g.us', '628111', groupMessage)), 'hello')
})

test('HB-636 add. 26: peerSessionInfo binds indexInfo.baseKey; fractional closed is corrupt', async () => {
	const mismatched = await signalPair()
	const mismatchedA = await providerWithMutated(mismatched.sa, '628222.0', (record) => {
		const entry = Object.values(record._sessions)[0]
		entry.indexInfo.baseKey = Buffer.from(new Uint8Array(33).fill(9)).toString('base64')
	})
	assert.equal(await mismatchedA.peerSessionInfo('628222'), undefined)

	const fractional = await signalPair()
	const fractionalA = await providerWithMutated(fractional.sa, '628222.0', (record) => {
		for (const entry of Object.values(record._sessions)) {
			entry.indexInfo.closed = 1.5
		}
	})
	assert.equal(await fractionalA.peerSessionInfo('628222'), undefined)
	await assert.rejects(() => encPeer(fractionalA, '628222', 'x'), hasCode('signal/corrupt-session'))

	const control = await signalPair()
	assert.ok((await control.a.peerSessionInfo('628222')) !== undefined)
})

test('HB-636 add. 27: non-canonical base64 in a group envelope is refused', async () => {
	const a = new EngineSignalProvider(new InMemorySignalStore())
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage } = await a.createGroupSession('120363000000000000@g.us')
	await b.processGroupDistribution('120363000000000000@g.us', '628111', distributionMessage)
	const groupMessage = await a.encryptForGroup('120363000000000000@g.us', new TextEncoder().encode('hello'))
	const envelope = JSON.parse(new TextDecoder().decode(groupMessage))
	const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
	const flipPaddingBits = (value) => {
		const pad = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
		const pos = value.length - pad - 1
		const idx = alphabet.indexOf(value[pos])
		const mask = pad === 2 ? ~15 : ~3
		return value.slice(0, pos) + alphabet[(idx & mask) | ((idx + 1) & ~mask)] + value.slice(pos + 1)
	}
	const badCiphertext = flipPaddingBits(envelope.ciphertext)
	assert.ok(Buffer.from(envelope.ciphertext, 'base64').equals(Buffer.from(badCiphertext, 'base64')))
	await assert.rejects(
		() => b.decryptFromGroup('120363000000000000@g.us', '628111', new TextEncoder().encode(JSON.stringify({ ...envelope, ciphertext: badCiphertext }))),
		hasCode('signal/invalid-ciphertext')
	)
	const badSignature = flipPaddingBits(envelope.signature)
	assert.ok(Buffer.from(envelope.signature, 'base64').equals(Buffer.from(badSignature, 'base64')))
	await assert.rejects(
		() => b.decryptFromGroup('120363000000000000@g.us', '628111', new TextEncoder().encode(JSON.stringify({ ...envelope, signature: badSignature }))),
		hasCode('signal/invalid-ciphertext')
	)
	assert.equal(new TextDecoder().decode(await b.decryptFromGroup('120363000000000000@g.us', '628111', groupMessage)), 'hello')
})

test('HB-636 add. 28: non-canonical session map keys and distribution snapshots are refused', async () => {
	const { sa } = await signalPair()
	const a = await providerWithMutated(sa, '628222.0', (record) => {
		const [key, entry] = Object.entries(record._sessions)[0]
		record._sessions = { [key + '=']: entry }
	})
	assert.equal(await a.peerSessionInfo('628222'), undefined)
	await assert.rejects(() => encPeer(a, '628222', 'x'), hasCode('signal/corrupt-session'))

	const store = new InMemorySignalStore()
	const provider = new EngineSignalProvider(store)
	const { distributionMessage } = await provider.createGroupSession('120363000000000000@g.us')
	const payload = JSON.parse(new TextDecoder().decode(distributionMessage))
	const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
	const chainKey = payload.chainKey
	const idx = alphabet.indexOf(chainKey[chainKey.length - 2])
	const nonCanon = chainKey.slice(0, -2) + alphabet[(idx & ~3) | ((idx + 1) & 3)] + '='
	const state = {
		keyId: payload.keyId,
		iteration: payload.iteration,
		chainKey: new Uint8Array(Buffer.from(chainKey, 'base64')),
		signingPublicKey: new Uint8Array(Buffer.from(payload.signingPublicKey, 'base64')),
		skippedMessageKeys: [],
		distributionMessage: new TextEncoder().encode(JSON.stringify({ ...payload, chainKey: nonCanon }))
	}
	await assert.rejects(() => store.saveSenderKeyState('120363000000000000@g.us:628111', state), hasCode('signal/invalid-record'))
	await store.saveSenderKeyState('120363000000000000@g.us:628111', { ...state, distributionMessage })
})

// ---- HB-1015 memory-store / adapter validation ------------------------------

test('HB-1015 add. 11: memory-store load/remove mirror the save identifier guards', async () => {
	const store = new InMemorySignalStore()
	await assert.rejects(() => store.loadSession(' '), hasCode('signal/invalid-record'))
	await assert.rejects(() => store.loadPreKey('1'), hasCode('signal/invalid-record'))
	const { sa } = await signalPair()
	await store.saveSession('628222.0', await sa.loadSession('628222.0'))
	await assert.rejects(() => store.removeSession({}), hasCode('signal/invalid-record'))
	assert.ok((await store.loadSession('628222.0')) !== undefined)
	await assert.rejects(() => store.loadPeerIdentity(''), hasCode('signal/invalid-record'))
	await store.removeSession('628222.0')
	assert.equal(await store.loadSession('628222.0'), undefined)
})

test('HB-1015 add. 14: memory-store signed/sender load-remove residue mirrors save guards', async () => {
	const store = new InMemorySignalStore()
	await assert.rejects(() => store.loadSignedPreKey('x'), hasCode('signal/invalid-record'))
	// HB-1015 add. 19 supersedes the 0 facet: 0 is the
	// no-one-time-pre-key sentinel, so removal is a no-op;
	// genuinely bogus ids keep the add. 14 refusal.
	await store.removePreKey(0)
	await assert.rejects(() => store.removePreKey(-1), hasCode('signal/invalid-record'))
	await assert.rejects(() => store.removePeerIdentity(' '), hasCode('signal/invalid-record'))
	await assert.rejects(() => store.loadSenderKeyState(''), hasCode('signal/invalid-record'))
	await assert.rejects(() => store.loadRetiredSenderKeyIds(' '), hasCode('signal/invalid-record'))
	assert.equal(await store.loadSignedPreKey(3), undefined)
	assert.equal(await store.loadSenderKeyState('120363001@g.us:628222'), undefined)
})

const preKeyJson = (keyId) => {
	const pub = new Uint8Array(33)
	pub[0] = 5
	pub.fill(7, 1)
	return JSON.stringify({
		keyId,
		public: Buffer.from(pub).toString('base64'),
		private: Buffer.from(new Uint8Array(32).fill(8)).toString('base64')
	})
}
const signedJson = (keyId) => JSON.stringify({ ...JSON.parse(preKeyJson(keyId)), signature: Buffer.from(new Uint8Array(64).fill(9)).toString('base64') })

test('HB-1015 add. 13: backend rows/documents without a value are corrupt, not absent', async () => {
	const sqlClient = {
		execute: async () => {},
		query: async (sql, params) => (sql.startsWith('SELECT k AS k, v') ? [{ k: params[0], v: undefined }] : [])
	}
	const sqlStore = new SqlKeyValueStore(sqlClient, 'sqlite')
	await assert.rejects(() => sqlStore.get('default:identity'), hasCode('auth-state/corrupt-record'))
	const sqlAbsent = new SqlKeyValueStore({ execute: async () => {}, query: async () => [] }, 'sqlite')
	assert.equal(await sqlAbsent.get('default:identity'), undefined)

	const mongoStore = new MongoKeyValueStore({
		findOne: async (filter) => ({ _id: filter._id, value: undefined }),
		updateOne: async () => {},
		deleteOne: async () => {},
		find: () => ({ toArray: async () => [] })
	})
	await assert.rejects(() => mongoStore.get('default:identity'), hasCode('auth-state/corrupt-record'))
	const mongoAbsent = new MongoKeyValueStore({
		findOne: async () => null,
		updateOne: async () => {},
		deleteOne: async () => {},
		find: () => ({ toArray: async () => [] })
	})
	assert.equal(await mongoAbsent.get('default:identity'), undefined)
})

test('HB-1015 add. 15: adapter load/remove mirror the save identifier guards', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await assert.rejects(() => auth.signalStore.loadSession(' '), hasCode('auth-state/invalid-id'))
	const { sa } = await signalPair()
	await auth.signalStore.saveSession('628222.0', await sa.loadSession('628222.0'))
	await assert.rejects(() => auth.signalStore.removeSession(''), hasCode('auth-state/invalid-id'))
	assert.ok((await auth.signalStore.loadSession('628222.0')) !== undefined)
	await assert.rejects(() => auth.signalStore.loadPeerIdentity('x'.repeat(2000)), hasCode('auth-state/invalid-id'))
	await assert.rejects(() => auth.signalStore.loadSenderKeyState(' '), hasCode('auth-state/invalid-id'))
	await assert.rejects(() => auth.signalStore.loadRetiredSenderKeyIds(''), hasCode('auth-state/invalid-id'))
	// HB-1015 add. 19: the 0 sentinel removal is a no-op;
	// bogus ids keep the add. 15 refusal.
	await auth.signalStore.removePreKey(0)
	await assert.rejects(() => auth.signalStore.removePreKey(-1), hasCode('auth-state/invalid-id'))
	await auth.signalStore.removeSession('628222.0')
	assert.equal(await auth.signalStore.loadSession('628222.0'), undefined)
})

test('HB-1015 add. 16: stored pre-key records outside the save id domain never load', async () => {
	const backend = new MemoryAuthKeyValueStore()
	await backend.set('default:pre-key:0', preKeyJson(0))
	await backend.set('default:pre-key:1099511627776', preKeyJson(1099511627776))
	await backend.set('default:signed-pre-key:0', signedJson(0))
	const auth = makeAuthStateFromStore(backend)
	// HB-1015 add. 19: loadPreKey(0) answers the sentinel
	// undefined — the stored pre-key:0 record still never
	// loads (add. 16 intent), it is simply unreachable.
	assert.equal(await auth.signalStore.loadPreKey(0), undefined)
	await assert.rejects(() => auth.signalStore.loadPreKey(1099511627776), hasCode('auth-state/invalid-id'))
	assert.deepEqual(await auth.signalStore.preKeyIds(), [])
	assert.equal(await auth.signalStore.loadSignedPreKey(), undefined)
	await assert.rejects(() => auth.signalStore.loadSignedPreKey(0), hasCode('auth-state/invalid-id'))

	const control = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	await control.signalStore.savePreKey(bundle.preKeys[0])
	assert.equal((await control.signalStore.loadPreKey(bundle.preKeys[0].keyId)).keyId, bundle.preKeys[0].keyId)
})

// ---- HB-899 unsubscribe validation ------------------------------------------

const badPort = (handle) => ({
	handlers: new Map(),
	onNode(tag, handler) {
		if (!this.handlers.has(tag)) this.handlers.set(tag, new Set())
		this.handlers.get(tag).add(handler)
		return handle
	},
	sendNode() {},
	async query() {
		return { tag: 'iq', attrs: { type: 'result' }, content: [] }
	},
	creds: () => ({ me: { id: SELF } })
})

test('HB-899 add. 8: start() refuses non-function unsubscribe handles (presence/notifications/groups)', async () => {
	const presence = new PresenceService(badPort(undefined))
	assert.throws(() => presence.start(), hasCode('service/invalid-request'))
	assert.throws(() => presence.start(), hasCode('service/invalid-request'))

	const notifications = new NotificationsService(badPort(42))
	assert.throws(() => notifications.start(), hasCode('service/invalid-request'))

	const badBus = {
		on: () => null,
		emit: () => {},
		off: () => {}
	}
	assert.throws(() => new GroupsService(badPort(() => {}), badBus), hasCode('service/invalid-request'))

	let released = 0
	const goodPort = badPort(undefined)
	goodPort.onNode = (tag, handler) => {
		if (!goodPort.handlers.has(tag)) goodPort.handlers.set(tag, new Set())
		goodPort.handlers.get(tag).add(handler)
		return () => {
			released += 1
			goodPort.handlers.get(tag).delete(handler)
		}
	}
	const goodPresence = new PresenceService(goodPort)
	goodPresence.start()
	goodPresence.dispose()
	assert.equal(released, 2)
})

test('HB-899 add. 9: ReactionTapWatcher refuses a non-function unsubscribe at construction', async () => {
	assert.throws(
		() => new ReactionTapWatcher({ onReaction: () => 42 }, () => {}),
		hasCode('runtime/reaction-tap-invalid-options')
	)
	assert.throws(
		() => new ReactionTapWatcher({ onReaction: () => undefined }, () => {}),
		hasCode('runtime/reaction-tap-invalid-options')
	)
	let subs = 0
	const watcher = new ReactionTapWatcher(
		{
			onReaction: () => {
				subs += 1
				return () => {
					subs -= 1
				}
			}
		},
		() => {}
	)
	watcher.stop()
	assert.equal(subs, 0)
})

// ---- HB-729 chatModify -------------------------------------------------------

test('HB-729 add. 11: chatModify delete/clear false are recognised no-ops; unknown keys refuse', async () => {
	const port = {
		queries: [],
		async query(node) {
			this.queries.push(node)
			return { tag: 'iq', attrs: { type: 'result' }, content: [] }
		},
		sendNode() {},
		onNode: () => () => {},
		creds: () => ({ me: { id: SELF } })
	}
	const seed = (label) => new Uint8Array(createHash('sha256').update(label).digest())
	const patcher = new AppStatePatcher(port, {
		keys: () => ({
			keyId: new Uint8Array(Buffer.from('a2V5LWlk', 'base64')),
			indexKey: seed('index'),
			valueEncryptionKey: seed('enc'),
			valueMacKey: seed('vmac'),
			snapshotMacKey: seed('smac'),
			patchMacKey: seed('pmac')
		})
	})
	const chats = new ChatsService(port, undefined, patcher)
	await chats.chatModify(PEER, { delete: false })
	await chats.chatModify(PEER, { clear: false })
	assert.equal(port.queries.length, 0)
	await assert.rejects(() => chats.chatModify(PEER, { archive: true, archve: true }), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
	await chats.chatModify(PEER, { archive: false })
	assert.equal(port.queries.length, 1)
})

// ---- HB-507 __proto__ keys ---------------------------------------------------

test('HB-507 add. 2: status-store content keeps an own __proto__ key', () => {
	const store = makeStatusStore()
	const content = JSON.parse('{"__proto__":{"polluted":1},"text":"hi"}')
	// Batch 3.0.26 amendment (item 114, HB-974 add. 63):
	// the author is a digit user address.
	store.saveStatus({ id: 'm1', author: '628111@s.whatsapp.net', timestamp: 1, content })
	const [entry] = store.getStatuses('628111@s.whatsapp.net')
	assert.ok(Object.prototype.hasOwnProperty.call(entry.content, '__proto__'))
	assert.deepEqual(Object.keys(entry.content).sort(), ['__proto__', 'text'])
	assert.equal({}.polluted, undefined)
})

test('HB-507 add. 3: store/snapshot copies keep __proto__; rmr attrs keep inherited names', async () => {
	const content = JSON.parse('{"__proto__":{"polluted":1},"text":"hi"}')
	const store = new MemoryMessageStore()
	store.upsert(PEER, { id: 'M1', chatId: PEER, from: PEER, fromMe: false, timestamp: 1, content })
	const got = store.get(PEER, 'M1')
	assert.ok(Object.prototype.hasOwnProperty.call(got.content, '__proto__'))
	const snap = snapshotPlainValue(content)
	assert.ok(Object.prototype.hasOwnProperty.call(snap, '__proto__'))
	assert.equal({}.polluted, undefined)

	const s = makeService()
	const media = []
	s.bus.on('messages.media-update', (payload) => media.push(payload))
	const attrs = JSON.parse('{"__proto__":"x","constructor":"y","reason":"gone"}')
	s.port.inject({ tag: 'receipt', attrs: { type: 'mediaretry', from: PEER, id: 'MR1' }, content: [{ tag: 'rmr', attrs }] })
	await settle()
	const update = media[0].updates[0]
	assert.ok(Object.prototype.hasOwnProperty.call(update, '__proto__'))
	assert.equal(update['__proto__'], 'x')
	assert.equal(update.constructor, 'y')
	assert.equal(update.reason, 'gone')
	s.service.dispose()
})

// ---- HB-1015 add. 12 MemoryMessageStore --------------------------------------

test('HB-1015 add. 12: MemoryMessageStore validates records and identifiers', () => {
	const store = new MemoryMessageStore()
	assert.throws(() => store.upsert(PEER, null), hasCode('messages/invalid-input'))
	assert.throws(
		() => store.upsert(PEER, { id: 42, chatId: PEER, from: PEER, fromMe: false, timestamp: 1, content: { text: 'x' } }),
		hasCode('messages/invalid-input')
	)
	assert.throws(
		() => store.upsert(' ', { id: 'M2', chatId: PEER, from: PEER, fromMe: false, timestamp: 1, content: { text: 'x' } }),
		hasCode('messages/invalid-input')
	)
	assert.throws(() => store.get(PEER, undefined), hasCode('messages/invalid-input'))
	assert.throws(() => store.getInbound(PEER, 42), hasCode('messages/invalid-input'))
	store.upsert(PEER, { id: 'M1', chatId: PEER, from: PEER, fromMe: false, timestamp: 1, content: { text: 'hi' } })
	assert.equal(store.get(PEER, 'M1').content.text, 'hi')
	assert.equal(store.get(PEER, 'absent'), undefined)
})

// ---- HB-878 builder userinfo / media port ------------------------------------

test('HB-878 add. 14: builder URLs refuse userinfo credentials', () => {
	const builder = new ButtonBuilder()
	builder.setBody('pay')
	assert.throws(() => builder.addUrl('Pay', 'https://user:s3cret@example.com/pay'), hasCode('content/builder-invalid-input'))
	builder.addUrl('Pay', 'https://example.com/pay')
	assert.ok(builder.build().protoBytes.length > 0)
})

test('HB-878 add. 15: media download refuses non-default ports', async () => {
	assert.equal(isValidMediaDownloadUrl('https://mmg.whatsapp.net:8443/v/x'), false)
	assert.equal(isValidMediaDownloadUrl('https://mmg.whatsapp.net:443/v/x'), true)
	let fetches = 0
	const media = new MediaService(mediaFakePort(), undefined, {
		fetch: async () => {
			fetches += 1
			throw new Error('must not fetch')
		}
	})
	await assert.rejects(
		() => media.downloadMedia({ url: 'https://mmg.whatsapp.net:8443/v/x', mediaType: 'image' }),
		hasCode('service/invalid-request')
	)
	assert.equal(fetches, 0)
})

// ---- HB-950 quiz descriptor ---------------------------------------------------

test('HB-950 add. 4: forged quiz descriptors are refused at register', () => {
	// Batch 3.0.25 amendment (HB-829 add. 1, item 134): the
	// tracker now refuses a manager without live
	// getResults/getPoll slots at construction, so the
	// register trials ride a minimal sound manager.
	const tracker = new QuizPollTracker({ getResults: () => undefined, getPoll: () => undefined })
	const good = buildQuizPoll({ name: 'Q', values: ['a', 'b'], correctAnswer: 'a' })
	tracker.register('p0', good)
	const forged = (patch) => ({ ...structuredClone(good), ...patch })
	assert.throws(() => tracker.register('p1', forged({ values: ['only'] })), hasCode('runtime/quiz-invalid-input'))
	assert.throws(
		() => tracker.register('p2', forged({ pollCreation: { name: 'Q', options: [42, null], selectableCount: 1 } })),
		hasCode('runtime/quiz-invalid-input')
	)
	assert.throws(
		() => tracker.register('p3', forged({ pollCreation: { name: '', options: ['a', 'b'], selectableCount: 1 } })),
		hasCode('runtime/quiz-invalid-input')
	)
	assert.throws(
		() => tracker.register('p4', forged({ pollCreation: { name: 'Q', options: ['a', 'b'], selectableCount: -5 } })),
		hasCode('runtime/quiz-invalid-input')
	)
	assert.throws(
		() => tracker.register('p5', forged({ pollCreation: { name: 'Q', options: ['a', 'b'], selectableCount: 'many' } })),
		hasCode('runtime/quiz-invalid-input')
	)
})

// ---- HB-698 watchdog reentrancy ------------------------------------------------

test('HB-698 add. 29: watchdog emit reentrancy cannot double-report an episode', () => {
	const events = []
	let watchdog
	const bus = {
		emit: (name, payload) => {
			events.push(payload.state)
			if (payload.state === 'deaf') {
				watchdog.checkNow()
			}
		}
	}
	let now = 100000
	watchdog = new SessionWatchdogService({ bus, quietAfterMs: 1000, now: () => now })
	now += 5000
	assert.equal(watchdog.checkNow(), true)
	assert.deepEqual(events, ['deaf'])
	watchdog.dispose()

	const events2 = []
	let watchdog2
	const bus2 = {
		emit: (name, payload) => {
			events2.push(payload.state)
			if (payload.state === 'deaf') {
				watchdog2.markInbound()
			}
		}
	}
	let now2 = 100000
	watchdog2 = new SessionWatchdogService({ bus: bus2, quietAfterMs: 1000, now: () => now2 })
	now2 += 5000
	watchdog2.checkNow()
	watchdog2.markInbound()
	assert.deepEqual(events2, ['deaf', 'recovered'])
	watchdog2.dispose()
})

// ---- HB-1012 wa-version deadline + decimal revision ----------------------------

test('HB-1012 add. 4: one deadline covers fetch+body; decimal revisions are refused', async () => {
	const stalledFetch = async () => {
		await new Promise((resolve) => setTimeout(resolve, 45))
		return {
			ok: true,
			status: 200,
			text: async () => '',
			body: {
				getReader: () => ({
					read: () => new Promise(() => {}),
					releaseLock: () => {},
					cancel: async () => {}
				}),
				cancel: async () => {}
			}
		}
	}
	const started = Date.now()
	const stalled = await fetchLatestWaWebVersion({ fetchImpl: stalledFetch, timeoutMs: 60 })
	const elapsed = Date.now() - started
	assert.equal(stalled.isLatest, false)
	assert.ok(elapsed < 95, `shared deadline: elapsed ${elapsed}ms`)

	const decimal = await fetchLatestWaWebVersion({
		fetchImpl: async () => ({ ok: true, status: 200, text: async () => '"client_revision":123.9', body: null }),
		timeoutMs: 1000
	})
	assert.equal(decimal.isLatest, false)

	const control = await fetchLatestWaWebVersion({
		fetchImpl: async () => ({ ok: true, status: 200, text: async () => '"client_revision":1056665813', body: null }),
		timeoutMs: 1000
	})
	assert.equal(control.isLatest, true)
	assert.deepEqual(control.version, [2, 3000, 1056665813])
})

// ---- HB-877 content-range domain ------------------------------------------------

const mediaFakePort = () => ({
	me: { id: SELF, name: 'Tester' },
	sendNode() {},
	async query() {
		return {
			tag: 'iq',
			attrs: { type: 'result' },
			content: [{ tag: 'media_conn', attrs: { auth: 'auth-token', ttl: '3600' }, content: [{ tag: 'host', attrs: { hostname: 'up.example.test' } }] }]
		}
	},
	onNode: () => () => {},
	state: () => 'registered',
	creds() {
		return { me: this.me, registrationId: 42 }
	}
})

test('HB-877 add. 12: out-of-domain content-range totals do not truncate a complete body', async () => {
	const blob = new Uint8Array([1, 2, 3, 4])
	const digest = new Uint8Array(createHash('sha256').update(blob).digest())
	for (const total of ['9'.repeat(400), '9007199254740993']) {
		let fetches = 0
		const media = new MediaService(mediaFakePort(), undefined, {
			fetch: async () => {
				fetches += 1
				return {
					ok: true,
					status: 206,
					json: async () => ({}),
					arrayBuffer: async () => blob.buffer.slice(0),
					headers: { get: (name) => (name === 'content-range' ? `bytes 0-3/${total}` : name === 'content-length' ? '4' : null) }
				}
			}
		})
		const out = await media.downloadMedia({ url: 'https://mmg.whatsapp.net/v/x', mediaType: 'image', fileSha256: digest, fileEncSha256: digest })
		assert.deepEqual([...out], [...blob])
		assert.equal(fetches, 1)
	}
})

// ---- MessagesService harness --------------------------------------------------

function makeService(opts = {}) {
	const calls = { dist: [], bundle: [], decryptPeer: 0, decryptGroup: 0, resets: [] }
	const plaintext = opts.plaintext ?? buildMessageProto({ text: 'hi' })
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => ({ kind: 'skmsg', body: new Uint8Array([1]) }),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async (peer, bundle) => {
			calls.bundle.push({ peer, reg: bundle.registrationId })
		},
		decryptFromPeer: async () => {
			calls.decryptPeer += 1
			return opts.decryptPeerImpl ? opts.decryptPeerImpl(calls.decryptPeer) : plaintext
		},
		decryptFromGroup: async () => {
			calls.decryptGroup += 1
			return opts.decryptGroupImpl ? opts.decryptGroupImpl(calls.decryptGroup) : plaintext
		},
		processGroupDistribution: async (groupId, senderId) => {
			calls.dist.push({ groupId, senderId })
		},
		resetPeer: async (peer) => {
			calls.resets.push(peer)
		},
		ownPreKeyBundle: async () => {
			throw new Error('no bundle')
		},
		identityKeyPair: async () => ({ publicKey: new Uint8Array(33).fill(5) }),
		registrationId: async () => 7,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) this.handlers.set(tag, new Set())
			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		inject(node) {
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) handler(node)
		}
	}
	const bus = new TypedBus()
	const ev = { upsert: [], fail: [], metaAi: [], reaction: [], del: [], update: [], retryNotFound: [] }
	bus.on('messages.upsert', (event) => ev.upsert.push(event.message))
	bus.on('messages.decrypt-failure', (event) => ev.fail.push(event))
	bus.on('messages.meta-ai', (event) => ev.metaAi.push(event))
	bus.on('messages.reaction', (event) => ev.reaction.push(event))
	bus.on('messages.delete', (event) => ev.del.push(event))
	bus.on('messages.update', (event) => ev.update.push(event))
	bus.on('messages.retry-not-found', (event) => ev.retryNotFound.push(event))
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		...(opts.store ? { store: opts.store } : {}),
		...(opts.serviceOptions ?? {})
	})
	service.start()
	return { calls, port, bus, ev, service }
}

const encNode = (attrs, type = 'msg', body = new Uint8Array([9, 9, 9])) => ({
	tag: 'message',
	attrs,
	content: [{ tag: 'enc', attrs: type === null ? { v: '2' } : { v: '2', type }, content: body }]
})
const receipts = (port) => port.sent.filter((node) => node.tag === 'receipt')

test('HB-736 add. 1: sender-key distributions are processed only from 1:1 stanzas', async () => {
	const distProto = buildMessageProto({ senderKeyDistribution: { groupId: GROUP2, distribution: new Uint8Array([7, 7, 7]) } })
	const group = makeService({ plaintext: distProto })
	group.port.inject(encNode({ from: GROUP, participant: PEER, id: 'A1' }, 'skmsg'))
	await settle()
	assert.equal(group.calls.dist.length, 0)
	group.service.dispose()

	const broadcast = makeService({ plaintext: distProto })
	broadcast.port.inject(encNode({ from: 'status@broadcast', participant: PEER, id: 'A2' }, 'msg'))
	await settle()
	assert.equal(broadcast.calls.dist.length, 0)
	broadcast.service.dispose()

	const direct = makeService({ plaintext: distProto })
	direct.port.inject(encNode({ from: PEER, id: 'A3' }, 'msg'))
	await settle()
	assert.equal(direct.calls.dist.length, 1)
	assert.equal(direct.calls.dist[0].groupId, GROUP2)
	direct.service.dispose()
})

test('HB-1038: a bot payload beside enc retries on redelivery after a transient secret failure', async () => {
	const secret = new Uint8Array(32).fill(7)
	const botChild = (id) => ({
		tag: 'msmsg',
		attrs: {},
		content: encryptMsmsgBotMessage({ plaintext: buildMessageProto({ text: 'bot hi' }), secret, iv: new Uint8Array(12).fill(3), messageId: id, targetJid: SELF })
	})
	for (const firstSecret of [undefined, new Uint8Array(32).fill(9)]) {
		let secretCalls = 0
		const s = makeService({
			serviceOptions: {
				botMessageSecret: () => {
					secretCalls += 1
					return secretCalls === 1 ? firstSecret : secret
				}
			}
		})
		const node = {
			tag: 'message',
			attrs: { from: PEER, id: 'B1' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9]) }, botChild('B1')]
		}
		s.port.inject(node)
		await settle()
		assert.equal(s.ev.metaAi.length, 0)
		assert.equal(s.ev.upsert.length, 1)
		assert.equal(receipts(s.port).length, 0)
		s.port.inject(node)
		await settle()
		assert.equal(s.ev.metaAi.length, 1)
		assert.equal(receipts(s.port).length, 1)
		assert.equal(secretCalls, 2)
		s.service.dispose()
	}
})

test('HB-696 add. 3: readMessages receipts only inbound records, with the group author stamped', async () => {
	const store = new MemoryMessageStore()
	store.upsert(PEER, { id: 'OUT1', chatId: PEER, from: SELF, fromMe: true, content: { text: 'mine' }, timestamp: 1 })
	store.upsert(PEER, { id: 'IN1', chatId: PEER, from: PEER, fromMe: false, content: { text: 'theirs' }, timestamp: 1 })
	const s = makeService({ store })
	assert.equal(await s.service.readMessages(PEER, ['OUT1']), 0)
	assert.equal(await s.service.readMessages(PEER, ['IN1']), 1)
	assert.equal(receipts(s.port).length, 1)
	assert.equal(receipts(s.port)[0].attrs.id, 'IN1')
	s.service.dispose()

	const groupStore = new MemoryMessageStore()
	groupStore.upsert(GROUP, { id: 'COLLIDE1', chatId: GROUP, from: PEER, fromMe: false, content: { text: 'theirs' }, timestamp: 1 })
	groupStore.upsert(GROUP, { id: 'COLLIDE1', chatId: GROUP, from: SELF, fromMe: true, content: { text: 'mine' }, timestamp: 1 })
	const group = makeService({ store: groupStore })
	assert.equal(await group.service.readMessages(GROUP, ['COLLIDE1']), 1)
	assert.equal(receipts(group.port)[0].attrs.participant, PEER)
	group.service.dispose()
})

test('HB-609 add. 56: group enc stanzas must carry type skmsg', async () => {
	for (const [id, type] of [['E1', 'bogus'], ['E2', null], ['E3', 'pkmsg']]) {
		const s = makeService()
		s.port.inject(encNode({ from: GROUP, participant: PEER, id }, type))
		await settle()
		assert.equal(s.calls.decryptGroup, 0)
		assert.equal(s.ev.upsert.length, 0)
		assert.ok(s.ev.fail.some((failure) => failure.code === 'signal/unsupported-kind'))
		s.service.dispose()
	}
	const control = makeService()
	control.port.inject(encNode({ from: GROUP, participant: PEER, id: 'E4' }, 'skmsg'))
	await settle()
	assert.equal(control.calls.decryptGroup, 1)
	assert.equal(control.ev.upsert.length, 1)
	control.service.dispose()
})

test('HB-627 add. 6: dedup keys carry the device-stripped sender form', async () => {
	const blindStore = { upsert() {}, get: () => undefined, getInbound: () => undefined }
	let first = true
	const s = makeService({
		store: blindStore,
		decryptGroupImpl: () => {
			if (first) {
				first = false
				return buildMessageProto({ text: 'hi' })
			}
			throw new SignalError('signal/decrypt-failed', 'consumed')
		}
	})
	// Batch 3.0.26 items 164/165: the device suffix names a
	// keyable device (0..255); :628005 is refused at the
	// participant binding before dedup can key on it.
	s.port.inject(encNode({ from: GROUP, participant: '628222:5@s.whatsapp.net', id: 'F1' }, 'skmsg'))
	await settle()
	s.port.inject(encNode({ from: GROUP, participant: PEER, id: 'F1' }, 'skmsg'))
	await settle()
	assert.equal(s.calls.decryptGroup, 1)
	assert.equal(s.ev.upsert.length, 1)
	assert.equal(s.ev.fail.length, 0)
	s.service.dispose()
})

test('HB-1019 add. 4: the signal-path commit stamps the stanza t, not receive time', async () => {
	const direct = makeService()
	direct.port.inject(encNode({ from: PEER, id: 'E1', t: '1700000000' }, 'msg'))
	await settle()
	assert.equal(direct.ev.upsert[0].timestamp, 1700000000000)
	direct.service.dispose()

	const group = makeService()
	group.port.inject(encNode({ from: GROUP, participant: PEER, id: 'E3', t: '1700000000' }, 'skmsg'))
	await settle()
	assert.equal(group.ev.upsert[0].timestamp, 1700000000000)
	group.service.dispose()

	const control = makeService()
	const before = Date.now()
	control.port.inject(encNode({ from: PEER, id: 'E2' }, 'msg'))
	await settle()
	assert.ok(control.ev.upsert[0].timestamp >= before)
	control.service.dispose()
})

test('HB-1034 add. 1: messages.delete/reaction are bound to the stanza author and chat', async () => {
	const deleteProto = (key) => buildMessageProto({ delete: { key } })
	const reactionProto = (key) => buildMessageProto({ reaction: { key, text: 'ok' } })

	const nonAuthor = makeService({
		decryptGroupImpl: (call) => (call === 1 ? buildMessageProto({ text: 'peer text' }) : deleteProto({ chat: GROUP, id: 'M1', participant: PEER }))
	})
	nonAuthor.port.inject(encNode({ from: GROUP, participant: PEER, id: 'M1' }, 'skmsg', new Uint8Array([1])))
	await settle()
	nonAuthor.port.inject(encNode({ from: GROUP, participant: ATK, id: 'D1' }, 'skmsg', new Uint8Array([2])))
	await settle()
	assert.equal(nonAuthor.ev.del.length, 0)
	nonAuthor.service.dispose()

	const author = makeService({
		decryptGroupImpl: (call) => (call === 1 ? buildMessageProto({ text: 'peer text' }) : deleteProto({ chat: GROUP, id: 'M1', participant: PEER }))
	})
	author.port.inject(encNode({ from: GROUP, participant: PEER, id: 'M1' }, 'skmsg', new Uint8Array([1])))
	await settle()
	author.port.inject(encNode({ from: GROUP, participant: PEER, id: 'D2' }, 'skmsg', new Uint8Array([2])))
	await settle()
	assert.equal(author.ev.del.length, 1)
	author.service.dispose()

	const crossChat = makeService({ decryptGroupImpl: () => deleteProto({ chat: GROUP2, id: 'X9', participant: PEER }) })
	crossChat.port.inject(encNode({ from: GROUP, participant: PEER, id: 'D3' }, 'skmsg', new Uint8Array([2])))
	await settle()
	assert.equal(crossChat.ev.del.length, 0)
	crossChat.service.dispose()

	const crossReaction = makeService({ decryptGroupImpl: () => reactionProto({ chat: GROUP2, id: 'X9', participant: PEER }) })
	crossReaction.port.inject(encNode({ from: GROUP, participant: PEER, id: 'R4' }, 'skmsg', new Uint8Array([2])))
	await settle()
	assert.equal(crossReaction.ev.reaction.length, 0)
	crossReaction.service.dispose()

	const sameReaction = makeService({ decryptGroupImpl: () => reactionProto({ chat: GROUP, id: 'M1', participant: PEER }) })
	sameReaction.port.inject(encNode({ from: GROUP, participant: ATK, id: 'R5' }, 'skmsg', new Uint8Array([2])))
	await settle()
	assert.equal(sameReaction.ev.reaction.length, 1)
	sameReaction.service.dispose()

	const ownByPeer = makeService({ decryptPeerImpl: () => deleteProto({ chat: PEER, id: 'OWN1', fromMe: true }) })
	ownByPeer.port.inject(encNode({ from: PEER, id: 'D6' }, 'msg'))
	await settle()
	assert.equal(ownByPeer.ev.del.length, 0)
	ownByPeer.service.dispose()
})

test('HB-614 add. 17: retry bundle parser refuses zero points, zero signatures, unstated types', async () => {
	const u32 = (value, length) => {
		const out = new Uint8Array(length)
		for (let i = length - 1; i >= 0; i--) {
			out[i] = value & 255
			value >>= 8
		}
		return out
	}
	const bundleNode = ({ typeContent = new Uint8Array([5]), identity = new Uint8Array(32).fill(3), sig = new Uint8Array(64).fill(4) } = {}) => ({
		tag: 'receipt',
		attrs: { from: PEER, id: 'H-UNKNOWN', type: 'retry' },
		content: [
			{ tag: 'registration', attrs: {}, content: u32(42, 4) },
			{
				tag: 'keys',
				attrs: {},
				content: [
					{ tag: 'type', attrs: {}, content: typeContent },
					{ tag: 'identity', attrs: {}, content: identity },
					{
						tag: 'skey',
						attrs: {},
						content: [
							{ tag: 'id', attrs: {}, content: u32(1, 3) },
							{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(6) },
							{ tag: 'signature', attrs: {}, content: sig }
						]
					}
				]
			}
		]
	})
	for (const node of [
		bundleNode({ typeContent: new Uint8Array(0) }),
		bundleNode({ typeContent: 'x' }),
		bundleNode({ identity: new Uint8Array(32) }),
		bundleNode({ sig: new Uint8Array(64) })
	]) {
		const s = makeService()
		s.port.inject(node)
		await settle()
		assert.equal(s.calls.bundle.length, 0)
		s.service.dispose()
	}
	const control = makeService()
	control.port.inject(bundleNode())
	await settle()
	assert.equal(control.calls.bundle.length, 1)
	control.service.dispose()
})
