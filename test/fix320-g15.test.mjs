// fix320-g15.test.mjs — batch 3.0.20 group G15 (misc part 2)
// regressions: store list/cap contracts, status timestamps,
// version-store temp safety, poll vote identity and dedupe,
// first-match shadowing in recv/bundle paths, ghost send
// targets, public-key prefix, rotation cadence, QR refs,
// wa-version pin parsing, archived-session veto, session
// record map keys, group merge blanks, media URL port/userinfo,
// and media wrapper shadowing. Fully offline.

import assert from 'node:assert/strict'
import { lstat, mkdtemp, readFile, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { stubSignalProvider } from './helpers/signal-provider.mjs'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { composeClientPayload } from '../dist/esm/client/payload.js'
import { fetchLatestBaileysVersion, fetchLatestWaWebVersion } from '../dist/esm/client/wa-version.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { generateX25519KeyPair, normalizeCredentials } from '../dist/esm/kernel/session/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { MediaService, isValidMediaDownloadUrl } from '../dist/esm/services/media.js'
import { getMediaType, inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { ButtonBuilder } from '../dist/esm/services/message-builder.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { sendReviewAndPay } from '../dist/esm/services/native-flow.js'
import { PollManager, sha256HexOf } from '../dist/esm/services/poll.js'
import { buildRichEdit } from '../dist/esm/services/rich-message.js'
import { extractStatusEntry, makeStatusStore } from '../dist/esm/services/status-store.js'
import { createVersionStore } from '../dist/esm/services/version-store.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import {
	makeAuthStateFromStore,
	MemoryAuthKeyValueStore,
	MongoKeyValueStore,
	RedisKeyValueStore,
	SingleFileKeyValueStore,
	SqlKeyValueStore
} from '../dist/esm/store/auth-state.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363333@g.us'
const tick = () => new Promise((resolve) => setTimeout(resolve, 40))
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const b64 = (length, fill, prefixed = false) => {
	const bytes = Buffer.alloc(length, fill)
	if (prefixed) {
		bytes[0] = 0x05
	}

	return bytes.toString('base64')
}
// HB-625 addendum 19: saveSession refuses deep-shape garbage
// at save, so fixtures seed a genuine record from a live pair.
const genuineSessionText = async () => {
	const storeA = new InMemorySignalStore()
	const storeB = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(storeB)
	const bundleB = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundleB.signedPreKey.keyId, publicKey: bundleB.signedPreKey.keyPair.publicKey, signature: bundleB.signedPreKey.signature },
		oneTimePreKey: { keyId: bundleB.preKeys[0].keyId, publicKey: bundleB.preKeys[0].keyPair.publicKey }
	})
	await a.encryptForPeer('222', new TextEncoder().encode('hello'))
	return storeA.loadSession('222.0')
}
const SESSION_JSON = await genuineSessionText()

const makeMessages = ({ signalOver = {}, options = {} } = {}) => {
	const bus = new TypedBus()
	const handlers = {}
	const sent = []
	const calls = { bundle: [], reset: [] }
	const plain = buildOutgoing({ text: 'hello' }).protoBytes
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 1 }),
		processPeerBundle: async (peerId, bundle) => {
			calls.bundle.push({ peerId, bundle })
		},
		decryptFromPeer: async () => plain,
		decryptFromGroup: async () => plain,
		processGroupDistribution: async () => {},
		resetPeer: async (peerId) => {
			calls.reset.push(peerId)
		},
		ownPreKeyBundle: async () => undefined,
		identityKeyPair: async () => undefined,
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined,
		...signalOver
	}
	const store = { upsert: async () => {}, get: async () => undefined, getInbound: async () => undefined }
	const port = {
		onNode: (tag, fn) => {
			handlers[tag] = fn
			return () => {}
		},
		creds: () => ({ me: { id: SELF } }),
		sendNode: async (node) => {
			sent.push(node)
		},
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		signal
	}
	const svc = new MessagesService(port, bus, { sleep: () => Promise.resolve(), store, ...options })
	svc.start()
	return { svc, bus, handlers, sent, calls }
}

// ---- HB-1015 add. 9: list(prefix) non-string -----------------------------------

test('HB-1015 add. 9: every backend list() refuses a non-string prefix with auth-state/invalid-key', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'g15-list-'))
	const mem = new MemoryAuthKeyValueStore()
	await mem.set('undefinedX', 'v1')
	await mem.set('real', 'v2')
	for (const bad of [undefined, null, 42, Symbol('p')]) {
		await assert.rejects(mem.list(bad), hasCode('auth-state/invalid-key'))
	}

	assert.deepEqual(await mem.list('real'), ['real'])
	assert.deepEqual((await mem.list('')).sort(), ['real', 'undefinedX'])

	const single = new SingleFileKeyValueStore(join(dir, 'a.json'))
	await assert.rejects(single.list(undefined), hasCode('auth-state/invalid-key'))
	await assert.rejects(single.list(Symbol('p')), hasCode('auth-state/invalid-key'))

	const sql = new SqlKeyValueStore({ execute: async () => {}, query: async () => [{ k: 'real', v: 'v' }] }, 'sqlite')
	await assert.rejects(sql.list(undefined), hasCode('auth-state/invalid-key'))
	await assert.rejects(sql.list(Symbol('p')), hasCode('auth-state/invalid-key'))

	const mongo = new MongoKeyValueStore({
		findOne: async () => null,
		updateOne: async () => ({}),
		deleteOne: async () => ({}),
		find: () => ({ toArray: async () => [{ _id: 'real', value: 'v' }] })
	})
	await assert.rejects(mongo.list(undefined), hasCode('auth-state/invalid-key'))
	await assert.rejects(mongo.list(Symbol('p')), hasCode('auth-state/invalid-key'))

	const redis = new RedisKeyValueStore({
		get: async () => null,
		set: async () => 'OK',
		del: async () => 1,
		keys: async () => []
	})
	await assert.rejects(redis.list(undefined), hasCode('auth-state/invalid-key'))
	await assert.rejects(redis.list(42), hasCode('auth-state/invalid-key'))
	assert.deepEqual(await redis.list('real'), [])
})

// ---- HB-725 add. 4: one corrupt key must not disable the cap trim --------------

test('HB-725 add. 4: a corrupt sibling key no longer disables enforceCap; valid sessions trim to the cap', async () => {
	const inner = new Map()
	const wrap = {
		get: async (k) => inner.get(k),
		set: async (k, v) => {
			inner.set(k, v)
		},
		delete: async (k) => {
			inner.delete(k)
		},
		list: async (p) => [...inner.keys()].filter((k) => k.startsWith(p))
	}
	inner.set('default:session:bad\u0001key', 'x')
	// Seed just under the 2000 cap directly; the adapter saves
	// below are the ones that must trim past it.
	for (let i = 0; i < 1995; i += 1) {
		inner.set(`default:session:seed${i}.1`, SESSION_JSON)
	}

	const auth = makeAuthStateFromStore(wrap)
	for (let i = 0; i < 10; i += 1) {
		await auth.signalStore.saveSession(`peer${i}.1`, SESSION_JSON)
	}

	const retained = [...inner.keys()].filter((k) => k.startsWith('default:session:'))
	const validRetained = retained.filter((k) => !k.includes('\u0001'))
	assert.equal(validRetained.length, 2000)
	assert.ok(auth.evictionCounts().session > 0)
})

// ---- HB-625 add. 18: one effective entry cap, named in the refusal -------------

test('HB-625 add. 18: adapter entry parts are judged against the effective namespace cap, named in the error', async () => {
	const auth = makeAuthStateFromStore(new MemoryAuthKeyValueStore())
	await auth.signalStore.saveSession('d'.repeat(1008), SESSION_JSON)
	await assert.rejects(auth.signalStore.saveSession('c'.repeat(1009), SESSION_JSON), (err) => {
		assert.ok(hasCode('auth-state/invalid-id')(err))
		assert.match(err.message, /1008/)
		return true
	})
	await assert.rejects(auth.signalStore.saveSession('a'.repeat(1024), SESSION_JSON), hasCode('auth-state/invalid-id'))

	const pub = new Uint8Array(33)
	pub[0] = 5
	await assert.rejects(auth.signalStore.savePeerIdentity('a'.repeat(1024), pub), (err) => {
		assert.ok(hasCode('auth-state/invalid-id')(err))
		assert.match(err.message, /1002/)
		return true
	})

	const wide = makeAuthStateFromStore(new MemoryAuthKeyValueStore(), { namespace: 'n'.repeat(64) })
	await wide.signalStore.saveSession('e'.repeat(951), SESSION_JSON)
	await assert.rejects(wide.signalStore.saveSession('f'.repeat(952), SESSION_JSON), (err) => {
		assert.match(err.message, /951/)
		return true
	})
})

// ---- HB-1019 add. 3: status timestamps take the epoch-ms domain ----------------

test('HB-1019 add. 3: out-of-domain status timestamps sanitize to 0 and never win the sort', () => {
	const store = makeStatusStore()
	store.saveStatus({ id: 'huge', author: PEER, timestamp: 1e308, content: { text: 'x' } })
	store.saveStatus({ id: 'frac', author: PEER, timestamp: 1.5, content: { text: 'x' } })
	store.saveStatus({ id: 'neg', author: PEER, timestamp: -999999999999, content: { text: 'x' } })
	store.saveStatus({ id: 'real', author: PEER, timestamp: 1700000000000, content: { text: 'x' } })
	const listed = store.getStatuses()
	assert.equal(listed[0].id, 'real')
	assert.deepEqual(
		listed.filter((entry) => entry.id !== 'real').map((entry) => entry.timestamp),
		[0, 0, 0]
	)
	assert.equal(
		extractStatusEntry({ chatId: 'status@broadcast', id: 'x', from: PEER, timestamp: -5, content: { text: 'y' } }).timestamp,
		0
	)
})

// ---- HB-1036: version-store temp must not follow a planted symlink -------------

test('HB-1036: a symlink planted at the predictable temp path cannot redirect the version write', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'g15-version-'))
	const file = join(dir, 'version.json')
	const victim = join(dir, 'victim.txt')
	await writeFile(victim, 'ORIGINAL')
	await symlink(victim, `${file}.tmp-${process.pid}`)
	const store = createVersionStore({ file, fetchLatest: async () => [2, 3000, 999] })
	assert.deepEqual(await store.resolve(), [2, 3000, 999])
	assert.equal(await readFile(victim, 'utf8'), 'ORIGINAL')
	assert.equal((await lstat(file)).isSymbolicLink(), false)
	assert.deepEqual(await store.remembered(), [2, 3000, 999])
})

// ---- HB-950 add. 2: duplicate vote hashes + uppercase option hashes ------------

test('HB-950 add. 2: duplicate vote hashes count once and uppercase option hashes match', () => {
	const secret = new Uint8Array(32).fill(7)
	const pm = new PollManager({ onContent: undefined })
	pm.registerPoll({ id: 'P1', chatId: GROUP, name: 'Lunch?', options: ['Yes', 'No'], secret, creatorJid: SELF })
	const yes = sha256HexOf('Yes')
	const enc = pm.encryptVote([yes, yes, yes], 'P1', PEER, SELF, secret)
	const hashes = pm.decryptVote(enc, 'P1', PEER, SELF)
	assert.deepEqual(hashes, [yes])
	pm.ingestDecodedVote({ pollId: 'P1', voter: PEER, selectedHashes: [yes, yes, yes] })
	assert.deepEqual(pm.getResults('P1'), { pollId: 'P1', counts: { Yes: 1, No: 0 }, totalVoters: 1, unknown: 0 })

	const pm2 = new PollManager({ onContent: undefined })
	pm2.registerPoll({
		id: 'P2',
		chatId: GROUP,
		name: 'Lunch?',
		options: ['Yes', 'No'],
		optionHashes: [sha256HexOf('Yes').toUpperCase(), sha256HexOf('No').toUpperCase()],
		secret,
		creatorJid: SELF
	})
	pm2.ingestDecodedVote({ pollId: 'P2', voter: PEER, selectedHashes: [yes] })
	assert.deepEqual(pm2.getResults('P2').counts, { Yes: 1, No: 0 })
})

// ---- HB-609 add. 50: bundle inner first-match + optional prekey ----------------

test('HB-609 add. 50: malformed first id/value/signature inside skey and prekey do not shadow valid seconds; a malformed optional prekey does not kill the bundle', async () => {
	const key33 = () => new Uint8Array([5, ...new Array(32).fill(9)])
	const reg = { tag: 'registration', attrs: {}, content: new Uint8Array([0, 0, 0, 7]) }
	const ident = { tag: 'identity', attrs: {}, content: key33() }
	const skeyInnerShadow = {
		tag: 'skey',
		attrs: {},
		content: [
			{ tag: 'id', attrs: {}, content: new Uint8Array(0) },
			{ tag: 'id', attrs: {}, content: new Uint8Array([0, 0, 9]) },
			{ tag: 'value', attrs: {}, content: new Uint8Array([1]) },
			{ tag: 'value', attrs: {}, content: key33() },
			{ tag: 'signature', attrs: {}, content: new Uint8Array(3) },
			{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(3) }
		]
	}
	const prekeyInnerShadow = {
		tag: 'prekey',
		attrs: {},
		content: [
			{ tag: 'id', attrs: {}, content: new Uint8Array(0) },
			{ tag: 'id', attrs: {}, content: new Uint8Array([0, 0, 10]) },
			{ tag: 'value', attrs: {}, content: new Uint8Array([1]) },
			{ tag: 'value', attrs: {}, content: key33() }
		]
	}
	const badPrekey = {
		tag: 'prekey',
		attrs: {},
		content: [
			{ tag: 'id', attrs: {}, content: new Uint8Array([0, 0, 10]) },
			{ tag: 'value', attrs: {}, content: new Uint8Array([1]) }
		]
	}
	const keys = (children) => ({ tag: 'keys', attrs: {}, content: [{ tag: 'type', attrs: {}, content: new Uint8Array([5]) }, ...children] })

	const env = makeMessages()
	env.handlers['receipt']({ tag: 'receipt', attrs: { type: 'retry', from: PEER, id: 'B-T-inner' }, content: [reg, keys([ident, skeyInnerShadow, prekeyInnerShadow])] })
	await tick()
	assert.equal(env.calls.bundle.length, 1)
	assert.equal(env.calls.bundle[0].bundle.signedPreKey.keyId, 9)
	assert.equal(env.calls.bundle[0].bundle.oneTimePreKey.keyId, 10)
	env.svc.dispose()

	const env2 = makeMessages()
	env2.handlers['receipt']({ tag: 'receipt', attrs: { type: 'retry', from: PEER, id: 'B-T-prekey' }, content: [reg, keys([ident, skeyInnerShadow, badPrekey])] })
	await tick()
	assert.equal(env2.calls.bundle.length, 1)
	assert.equal(env2.calls.bundle[0].bundle.oneTimePreKey, undefined)
	env2.svc.dispose()
})

// ---- HB-614 add. 16: broken preKeys[0] must not shadow preKeys[1] --------------

test('HB-614 add. 16: recovery receipt uses the first valid pre-key, not a broken preKeys[0]', async () => {
	const key33 = () => new Uint8Array([5, ...new Array(32).fill(9)])
	const goodPre = { keyId: 10, keyPair: { publicKey: key33() } }
	const badPre = { keyId: 0, keyPair: { publicKey: new Uint8Array([1]) } }
	const env = makeMessages({
		signalOver: {
			decryptFromPeer: async () => {
				throw new KernelError('signal/no-session', 'no session')
			},
			ownPreKeyBundle: async () => ({
				signedPreKey: { keyId: 9, keyPair: { publicKey: key33() }, signature: new Uint8Array(64).fill(3) },
				preKeys: [badPre, goodPre]
			}),
			identityKeyPair: async () => ({ publicKey: key33() }),
			registrationId: async () => 7
		}
	})
	const failed = []
	env.bus.on('messages.session-reset-failed', (e) => failed.push(e.code))
	env.handlers['message']({
		tag: 'message',
		attrs: { from: PEER, id: 'C-T1', type: 'text' },
		content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9]) }]
	})
	await tick()
	assert.deepEqual(failed, [])
	const receipts = env.sent.filter((node) => node.tag === 'receipt')
	assert.equal(receipts.length, 1)
	const keysNode = receipts[0].content.find((child) => child.tag === 'keys')
	const prekeyNode = keysNode.content.find((child) => child.tag === 'prekey')
	const idNode = prekeyNode.content.find((child) => child.tag === 'id')
	assert.deepEqual([...idNode.content], [0, 0, 10])
	env.svc.dispose()
})

// ---- HB-723 add. 3: participants entries must be <participant>, deduped --------

test('HB-723 add. 3: non-participant children of <participants> emit no receipt and duplicates collapse', async () => {
	const env = makeMessages()
	const updates = []
	env.bus.on('message-receipt.update', (e) => updates.push(e.receipts))
	env.handlers['receipt']({
		tag: 'receipt',
		attrs: { type: 'read', from: GROUP, id: 'E-T1' },
		content: [
			{
				tag: 'participants',
				attrs: {},
				content: [
					{ tag: 'enc', attrs: { key: PEER, message_id: 'M1' }, content: [] },
					{ tag: 'participant', attrs: { key: PEER, message_id: 'M1' }, content: [] },
					{ tag: 'participant', attrs: { key: PEER, message_id: 'M1' }, content: [] }
				]
			}
		]
	})
	await tick()
	assert.equal(updates.length, 1)
	assert.deepEqual(updates[0], [{ chatId: GROUP, messageId: 'M1', participant: PEER, type: 'read' }])
	env.svc.dispose()
})

// ---- HB-953 add. 3: ghost send targets ------------------------------------------

test('HB-953 add. 3: builder, review-and-pay and rich-edit refuse ghost-domain targets and keys', async () => {
	for (const jid of ['status@broadcast', '999@evil.example', 'abc@s.whatsapp.net', '@newsletter']) {
		const calls = []
		const sender = {
			send: async (j) => {
				calls.push(j)
				return { id: 'S' }
			}
		}
		await assert.rejects(new ButtonBuilder(sender).setBody('hi').send(jid), hasCode('content/builder-invalid-input'))
		assert.deepEqual(calls, [])
	}

	const calls = []
	const sender = {
		send: async (j) => {
			calls.push(j)
			return { id: 'S' }
		}
	}
	await new ButtonBuilder(sender).setBody('hi').send(SELF)
	assert.deepEqual(calls, [SELF])

	const golden = {
		currency: 'IDR',
		referenceId: 'ORDER-1',
		type: 'physical',
		items: [{ name: 'Kopi', amount: { value: 1000, offset: 100 } }],
		paymentSettings: [{ identifier: 'merchant-001' }]
	}
	for (const jid of ['status@broadcast', '999@evil.example']) {
		const payCalls = []
		await assert.rejects(
			sendReviewAndPay(
				{
					send: async (j) => {
						payCalls.push(j)
						return { id: 'S' }
					}
				},
				jid,
				golden
			),
			hasCode('content/native-flow-invalid-target')
		)
		assert.deepEqual(payCalls, [])
	}

	const prim = [{ kind: 'text', text: 'Halo' }]
	assert.throws(() => buildRichEdit({ chat: 'bukan-jid', id: 'M1', participant: '999@evil.example' }, prim), hasCode('content/rich-invalid-key'))
	assert.throws(() => buildRichEdit({ chat: 'status@broadcast', id: 'M1' }, prim), hasCode('content/rich-invalid-key'))
	assert.ok(buildRichEdit({ chat: SELF, id: 'M1', participant: PEER }, prim).protoBytes.length > 0)
})

// ---- HB-950 add. 3: poll ghost identities ---------------------------------------

test('HB-950 add. 3: poll chat/creator/voter identities must be digit addresses in known domains', async () => {
	const secret = new Uint8Array(32).fill(7)
	const fake = { onContent: null, send: async (chatId) => ({ id: `P-${chatId}` }) }
	const pm = new PollManager(fake)
	assert.throws(
		() => pm.registerPoll({ id: 'P1', chatId: '999@evil.example', name: 'Q?', options: ['Yes'], secret, creatorJid: SELF }),
		hasCode('messages/invalid-poll')
	)
	assert.throws(
		() => pm.registerPoll({ id: 'P1', chatId: GROUP, name: 'Q?', options: ['Yes'], secret, creatorJid: 'abc@evil.example' }),
		hasCode('messages/invalid-poll')
	)
	pm.registerPoll({ id: 'P2', chatId: GROUP, name: 'Q?', options: ['Yes'], secret, creatorJid: SELF })
	assert.throws(() => pm.encryptVoteForPoll('P2', 'status@broadcast', ['Yes']), hasCode('messages/invalid-vote'))
	assert.throws(
		() => pm.ingestDecodedVote({ pollId: 'P2', voter: '999@evil.example', selectedHashes: [] }),
		hasCode('messages/invalid-vote')
	)
	await assert.rejects(pm.createPoll('999@evil.example', 'Q?', ['Yes'], { creatorJid: SELF }), hasCode('messages/invalid-poll'))
	assert.ok(pm.encryptVoteForPoll('P2', PEER, ['Yes']).encPayload.length > 0)
})

// ---- HB-945 add. 1: 33-byte public keys need the 0x05 prefix -------------------

test('HB-945 add. 1: a 33-byte public key without the 0x05 prefix is refused at payload and bundle boundaries', async () => {
	const identityPair = generateX25519KeyPair()
	const noisePair = generateX25519KeyPair()
	const creds = normalizeCredentials({
		identityKey: { public: identityPair.publicKey, private: identityPair.privateKey },
		noiseKey: { public: noisePair.publicKey, private: noisePair.privateKey },
		registrationId: 42
	})
	const bad = Buffer.concat([Buffer.from([0xff]), Buffer.alloc(32, 9)])
	const good = Buffer.concat([Buffer.from([0x05]), Buffer.alloc(32, 9)])
	assert.throws(
		() => composeClientPayload(creds, {}, { signedPreKey: { keyId: 1, publicKey: bad, signature: Buffer.alloc(64, 2) } }),
		(err) => err.code === 'session/bad-credentials'
	)
	const composed = composeClientPayload(creds, {}, { signedPreKey: { keyId: 1, publicKey: good, signature: Buffer.alloc(64, 2) } })
	// HB-1035 add. 20: the composed eSkeyVal carries the
	// 0x05 prefix — the 33-byte form the server validates.
	assert.equal(composed.devicePairingData.eSkeyVal.length, 33)
	assert.deepEqual([...composed.devicePairingData.eSkeyVal], [5, ...Buffer.alloc(32, 9)])
	assert.ok(composeClientPayload(creds, {}, { signedPreKey: { keyId: 1, publicKey: Buffer.alloc(32, 9), signature: Buffer.alloc(64, 2) } }))

	for (const [key, expectBundleFailure] of [
		[bad, true],
		[good, false]
	]) {
		const client = createClient({
			url: 'wss://example.invalid',
			reconnect: { enabled: false },
			// HB-789 add. 4: full provider surface; the key under test rides the bundle.
			signalProvider: stubSignalProvider({
				ownPreKeyBundle: async () => ({
					signedPreKey: { keyId: 1, keyPair: { publicKey: key, privateKey: Buffer.alloc(32, 4) }, signature: Buffer.alloc(64, 2) },
					preKeys: []
				}),
				registrationId: async () => 42,
				identityKeyPair: async () => ({ publicKey: Buffer.alloc(32, 1), privateKey: Buffer.alloc(32, 2) })
			})
		})
		const events = []
		client.events.on('prekeys.upload', (p) => events.push(p))
		await client.rotateSignedPreKey()
		assert.equal(events.length, 1)
		assert.equal(events[0].status, 'failed')
		assert.equal(events[0].code === 'session/prekey-bundle-failed', expectBundleFailure)
		await client.end().catch(() => {})
	}
})

// ---- HB-542 add. 3: rotation cadence floor --------------------------------------

test('HB-542 add. 3: signedPreKeyRotationMs=1 no longer storms rotations on a registered client', async () => {
	const rig = await startFakeServer({
		script: (node) =>
			node.tag === 'iq' && node.attrs?.id
				? { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net', ...(node.attrs.xmlns ? { xmlns: node.attrs.xmlns } : {}) }, content: [] }
				: undefined
	})
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	let rotateCalls = 0
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		reconnect: { enabled: false },
		signedPreKeyRotationMs: 1,
		keepAliveIntervalMs: 60_000,
		initialCreds: {
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 42,
			me: { id: '628111:3@s.whatsapp.net', name: 'Rig' }
		},
		// HB-789 add. 4: full provider surface; the rotation counter is the rig's.
		signalProvider: stubSignalProvider({
			ownPreKeyBundle: async (opts) => {
				if (opts?.rotateSignedPreKey) {
					rotateCalls += 1
				}

				return {
					signedPreKey: { keyId: 1, keyPair: { publicKey: Buffer.alloc(32, 1), privateKey: Buffer.alloc(32, 5) }, signature: Buffer.alloc(64, 2) },
					preKeys: [{ keyId: 2, keyPair: { publicKey: Buffer.alloc(32, 3), privateKey: Buffer.alloc(32, 6) } }],
					signedPreKeyChanged: false
				}
			},
			registrationId: async () => 42,
			identityKeyPair: async () => ({ publicKey: Buffer.alloc(32, 1), privateKey: Buffer.alloc(32, 2) })
		})
	})
	await client.connect()
	await new Promise((resolve) => setTimeout(resolve, 300))
	assert.equal(rotateCalls, 0)
	await client.end().catch(() => {})
	await rig.close()
})

// ---- HB-1032 add. 2: QR refs must be valid UTF-8 tokens -------------------------

test('HB-1032 add. 2: invalid-UTF-8 and non-token QR refs never issue; a token ref does', async () => {
	const rig = await startFakeServer({
		script: (node) =>
			node.tag === 'iq' && node.attrs?.id
				? { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
				: undefined
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		qrTimeoutMs: 5000,
		reconnect: { enabled: false }
	})
	const qrs = []
	client.events.on('qr', (p) => qrs.push(p.value))
	await client.connect()
	assert.equal(client.session.state(), 'awaiting-scan')
	const deadline = Date.now() + 5000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode({
				tag: 'iq',
				attrs: { from: '@s.whatsapp.net', type: 'set', id: 'pd1', xmlns: 'md' },
				content: [
					{
						tag: 'pair-device',
						attrs: {},
						content: [
							{ tag: 'ref', attrs: {}, content: Buffer.from([0xff, 0xfe, 0x41]) },
							{ tag: 'ref', attrs: {}, content: Buffer.from('r#ok?x', 'utf8') },
							{ tag: 'ref', attrs: {}, content: Buffer.from('r-ok', 'utf8') }
						]
					}
				]
			})
			break
		} catch (err) {
			if (Date.now() > deadline) {
				throw err
			}

			await new Promise((resolve) => setTimeout(resolve, 20))
		}
	}

	await new Promise((resolve) => setTimeout(resolve, 150))
	assert.equal(qrs.length, 1)
	assert.ok(qrs[0].includes('r-ok,'))
	assert.ok(!qrs[0].includes('\ufffd'))
	await client.end().catch(() => {})
	await rig.close()
})

// ---- HB-609 add. 51: wa-version first-match shadowing ---------------------------

test('HB-609 add. 51: the largest client_revision wins and a commented pin example never beats the real pin', async () => {
	const mk = (body) => async () => ({ ok: true, status: 200, text: async () => body })
	const web = await fetchLatestWaWebVersion({ fetchImpl: mk('{"client_revision":1050000000,"x":{"client_revision":1059999999}}') })
	assert.deepEqual(web.version, [2, 3000, 1059999999])
	assert.equal(web.isLatest, true)

	const pin = await fetchLatestBaileysVersion({
		fetchImpl: mk('// example: const version = [2, 3000, 1069999999]\nconst version = [2, 3000, 1059999999]')
	})
	assert.deepEqual(pin.version, [2, 3000, 1059999999])
	const pinSingle = await fetchLatestBaileysVersion({ fetchImpl: mk('const version = [2, 3000, 1059999999]') })
	assert.deepEqual(pinSingle.version, [2, 3000, 1059999999])
})

// ---- HB-609 add. 52 + HB-636 add. 20: engine session record discipline ---------

const establishedPair = async () => {
	const sa = new InMemorySignalStore()
	const sb = new InMemorySignalStore()
	const a = new EngineSignalProvider(sa)
	const b = new EngineSignalProvider(sb)
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('628222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	const enc = async (p, peer, s) => p.encryptForPeer(peer, new TextEncoder().encode(s))
	const dec = async (p, peer, m) => new TextDecoder().decode(await p.decryptFromPeer(peer, m.kind, m.body))
	await dec(b, '628111', await enc(a, '628222', 'm0'))
	await dec(a, '628222', await enc(b, '628111', 'r0'))
	await dec(b, '628111', await enc(a, '628222', 'm1'))
	return { a, b, sb, enc, dec }
}

// HB-625 addendum 19: mutated records inject through a
// loadSession override on a fresh provider (the save guard
// refuses them at save).
const providerWithRecord = (sb, text) => {
	const wrapped = Object.create(sb)
	wrapped.loadSession = async (address) => (address === '628111.0' ? text : sb.loadSession(address))
	return new EngineSignalProvider(wrapped)
}

test('HB-609 add. 52: an archived same-chain clone placed after the open session does not veto a genuine message', async () => {
	const { a, b, sb, enc, dec } = await establishedPair()
	const m = await enc(a, '628222', 'm2')
	const orig = await sb.loadSession('628111.0')
	const rec = JSON.parse(orig)
	const entry = Object.values(rec._sessions)[0]
	const clone = structuredClone(entry)
	clone.indexInfo.closed = 1700000000000
	const fake = Buffer.concat([Buffer.from([5]), Buffer.alloc(32, 9)])
	clone.indexInfo.baseKey = fake.toString('base64')
	for (const c of Object.values(clone._chains)) {
		if (c.chainType === 2 && c.chainKey.key) {
			delete c.chainKey.key
		}
	}

	rec._sessions = { ...rec._sessions, [fake.toString('base64')]: clone }
	await sb.saveSession('628111.0', JSON.stringify(rec))
	assert.equal(await dec(b, '628111', m), 'm2')
})

test('HB-636 add. 20: non-canonical chain keys and garbage message-key slots take the corrupt-session diagnosis', async () => {
	const { a, b, sb, enc, dec } = await establishedPair()
	const m = await enc(a, '628222', 'm2')
	const orig = await sb.loadSession('628111.0')

	const recEq = JSON.parse(orig)
	for (const e of Object.values(recEq._sessions)) {
		e._chains = Object.fromEntries(Object.entries(e._chains).map(([k, c]) => [c.chainType === 2 ? `${k}=` : k, c]))
	}

	await assert.rejects(dec(providerWithRecord(sb, JSON.stringify(recEq)), '628111', m), hasCode('signal/corrupt-session'))

	const recGarbage = JSON.parse(orig)
	for (const e of Object.values(recGarbage._sessions)) {
		for (const c of Object.values(e._chains)) {
			if (c.chainType === 2) {
				c.messageKeys['bogus-key'] = Buffer.alloc(32, 3).toString('base64')
				c.messageKeys['999999999'] = Buffer.alloc(32, 4).toString('base64')
				c.messageKeys['-5'] = Buffer.alloc(32, 5).toString('base64')
			}
		}
	}

	const bGarbage = providerWithRecord(sb, JSON.stringify(recGarbage))
	await assert.rejects(dec(bGarbage, '628111', m), hasCode('signal/corrupt-session'))

	await sb.saveSession('628111.0', orig)
	assert.equal(await dec(b, '628111', m), 'm2')
})

// ---- HB-912 add. 4: mergeGroupUpdate blank fields --------------------------------

test('HB-912 add. 4: blank subject/descriptionId updates do not overwrite cached group metadata', async () => {
	const G = '120363000000000001@g.us'
	const bus = new TypedBus()
	const port = {
		query: async () => ({
			tag: 'iq',
			attrs: { type: 'result' },
			content: [
				{
					tag: 'group',
					attrs: { id: G, subject: 'Asli' },
					content: [{ tag: 'description', attrs: { id: 'desc-1' }, content: [{ tag: 'body', attrs: {}, content: 'Deskripsi' }] }]
				}
			]
		}),
		sendNode: () => {},
		onNode: () => () => {}
	}
	const svc = new GroupsService(port, bus)
	const before = await svc.getGroupMetadata(G)
	assert.equal(before.subject, 'Asli')
	assert.equal(before.descriptionId, 'desc-1')
	bus.emit('groups.update', { groups: [{ id: G, subject: '   ' }] })
	assert.equal((await svc.getGroupMetadata(G)).subject, 'Asli')
	bus.emit('groups.update', { groups: [{ id: G, subject: 'Baru', descriptionId: ' ' }] })
	const after = await svc.getGroupMetadata(G)
	assert.equal(after.subject, 'Baru')
	assert.equal(after.descriptionId, 'desc-1')
	svc.dispose()
})

// ---- HB-878 add. 12: media URL port/userinfo -------------------------------------

test('HB-878 add. 12: non-default ports and userinfo are refused at every media URL site', async () => {
	assert.equal(isValidMediaDownloadUrl('https://mmg.whatsapp.net:8443/v/a'), false)
	assert.equal(isValidMediaDownloadUrl('https://user:pass@mmg.whatsapp.net/v/a'), false)
	assert.equal(isValidMediaDownloadUrl('https://mmg.whatsapp.net/v/a'), true)

	const iqNode = (hosts) => ({ tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'media_conn', attrs: { auth: 'AUTH', ttl: '3600' }, content: hosts }] })
	const hostNode = (hostname) => ({ tag: 'host', attrs: { hostname }, content: [] })
	const portWith = (node) => ({ query: async () => node, sendNode: () => {}, onNode: () => () => {} })
	const jsonResp = (obj) => ({
		ok: true,
		status: 200,
		headers: { get: () => null },
		body: null,
		json: async () => obj,
		arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(obj)).buffer
	})
	const h = new Uint8Array(32).fill(1)

	let fetched = ''
	const svc = new MediaService(portWith(iqNode([hostNode('mmg.whatsapp.net')])), undefined, {
		fetch: async (url) => {
			fetched = url
			return jsonResp({})
		}
	})
	await assert.rejects(
		svc.downloadMedia({ url: 'https://user:pass@mmg.whatsapp.net:8443/v/a', mediaType: 'image', fileSha256: h, fileEncSha256: h }),
		hasCode('service/invalid-request')
	)
	assert.equal(fetched, '')

	const svc2 = new MediaService(portWith(iqNode([hostNode('mmg.whatsapp.net')])), undefined, {
		fetch: async () => jsonResp({ direct_path: '/v/a', url: 'https://user:pass@mmg.whatsapp.net/v/a' })
	})
	// Batch 3.0.27 (HB-878 add.27): the userinfo url is dropped
	// and rebuilt clean from host + directPath.
	const uploaded = await svc2.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image' })
	assert.equal(uploaded.url, 'https://mmg.whatsapp.net/v/a')
	assert.equal(uploaded.directPath, '/v/a')

	const hops = []
	const svc3 = new MediaService(portWith(iqNode([hostNode('mmg.whatsapp.net')])), undefined, {
		fetch: async (url) => {
			hops.push(url)
			return hops.length === 1
				? {
						ok: false,
						status: 302,
						headers: { get: (n) => (n === 'location' ? 'https://user:pass@mmg.whatsapp.net/v/b' : null) },
						body: null,
						json: async () => ({}),
						arrayBuffer: async () => new ArrayBuffer(0)
					}
				: jsonResp({})
		}
	})
	await assert.rejects(
		svc3.downloadMedia({ url: 'https://mmg.whatsapp.net/v/a', mediaType: 'image', fileSha256: h, fileEncSha256: h }),
		hasCode('service/download-failed')
	)
	assert.equal(hops.length, 1)
})

// ---- HB-633 add. 8: incomplete first media / empty first wrapper ----------------

test('HB-633 add. 8: an incomplete first media and an empty first wrapper do not shadow complete media behind them', () => {
	const KEY = new Uint8Array(32).fill(7)
	// The ready verdict requires the media hash beside the
	// key and locator (fix321 media-inspect envelope rules).
	const complete = { mediaKey: KEY, directPath: '/v/ok', fileSha256: new Uint8Array(32).fill(5) }
	const r1 = inspectMediaDownload({ imageMessage: { directPath: '/v/no-key' }, videoMessage: complete })
	assert.equal(r1.status, 'ready')
	assert.equal(r1.mediaType, 'video')
	const r2 = inspectMediaDownload({ instantImageMessage: {}, imageMessage: complete })
	assert.equal(r2.status, 'ready')
	assert.equal(r2.mediaType, 'image')
	const r3 = inspectMediaDownload({ ephemeralMessage: {}, viewOnceMessage: { message: { imageMessage: complete } } })
	assert.equal(r3.status, 'ready')
	assert.equal(r3.mediaType, 'image')
	assert.equal(getMediaType({ ephemeralMessage: {}, viewOnceMessage: { message: { imageMessage: complete } } }), 'image')
	assert.equal(getMediaType({ instantImageMessage: {}, videoMessage: complete }), 'video')
})

// ---- HB-1015 add. 10: decode-side sender-key consistency -------------------------

test('HB-1015 add. 10: loading an inconsistent stored sender-key state refuses with auth-state/corrupt-record', async () => {
	const backend = new MemoryAuthKeyValueStore()
	const auth = makeAuthStateFromStore(backend)
	const rec = {
		keyId: 7,
		iteration: 3,
		chainKey: b64(32, 3),
		signingPublicKey: b64(33, 5, true),
		skippedMessageKeys: [
			{ iteration: 3, messageKey: b64(32, 6) },
			{ iteration: 99, messageKey: b64(32, 6) }
		],
		distributionMessage: Buffer.from('{"v":2}').toString('base64')
	}
	await backend.set('default:sender-key:peer:120363000@g.us:6282000.1', JSON.stringify(rec))
	await assert.rejects(auth.signalStore.loadSenderKeyState('peer:120363000@g.us:6282000.1'), hasCode('auth-state/corrupt-record'))
})

// ---- HB-609 add. 53: recv first-match residue ------------------------------------

test('HB-609 add. 53: an empty first bare registration does not shadow the valid second; participants/rmr/msmsg seconds are reached', async () => {
	const env = makeMessages({
		signalOver: { peerSessionInfo: async () => ({ registrationId: 7, baseKey: 'BK' }) },
		options: {
			store: {
				upsert: async () => {},
				get: async () => ({ id: 'NB', chatId: PEER, from: SELF, fromMe: true, content: { text: 'hi' }, timestamp: 1 }),
				getInbound: async () => undefined
			}
		}
	})
	env.handlers['receipt']({
		tag: 'receipt',
		attrs: { type: 'retry', from: PEER, id: 'NB' },
		content: [
			{ tag: 'registration', attrs: {}, content: new Uint8Array(0) },
			{ tag: 'registration', attrs: {}, content: new Uint8Array([0, 0, 0, 42]) }
		]
	})
	await tick()
	// HB-1045: the stale-registration reset condemns the peer
	// across session candidates (per-device slot + legacy bare
	// name) — one reset event, two slot deletions.
	assert.equal(env.calls.reset.length, 2)
	env.svc.dispose()

	const part = (entries) => ({ tag: 'participants', attrs: {}, content: entries })
	const entry = { tag: 'participant', attrs: { key: PEER, message_id: 'M9' } }
	const env2 = makeMessages()
	const updates = []
	env2.bus.on('message-receipt.update', (p) => updates.push(p))
	env2.handlers['receipt']({ tag: 'receipt', attrs: { type: 'read', from: GROUP, id: 'RB' }, content: [part([]), part([entry])] })
	await tick()
	assert.deepEqual(updates[0].receipts, [{ chatId: GROUP, messageId: 'M9', participant: PEER, type: 'read' }])
	env2.svc.dispose()

	const env3 = makeMessages()
	const mediaUpdates = []
	env3.bus.on('messages.media-update', (p) => mediaUpdates.push(p))
	env3.handlers['receipt']({
		tag: 'receipt',
		attrs: { type: 'mediaretry', from: PEER, id: 'MB' },
		content: [
			{ tag: 'rmr', attrs: {} },
			{ tag: 'rmr', attrs: { reason: 'gone' }, content: new Uint8Array([7, 7]) }
		]
	})
	await tick()
	assert.equal(mediaUpdates[0].updates[0].reason, 'gone')
	assert.deepEqual([...mediaUpdates[0].updates[0].rmrData], [7, 7])
	env3.svc.dispose()

	let secretCalls = 0
	const env4 = makeMessages({
		options: {
			botMessageSecret: async () => {
				secretCalls += 1
				return new Uint8Array(32).fill(7)
			}
		}
	})
	env4.handlers['message']({
		tag: 'message',
		attrs: { from: PEER, id: 'PB' },
		content: [
			{ tag: 'msmsg', attrs: {}, content: 'bukan-bytes' },
			{ tag: 'msmsg', attrs: {}, content: new Uint8Array([1, 2, 3]) }
		]
	})
	await tick()
	assert.ok(secretCalls >= 1)
	env4.svc.dispose()
})
