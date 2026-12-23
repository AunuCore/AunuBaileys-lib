// fix320-a.test.mjs — batch 3.0.20 cluster A (items 1-10) regressions.
// Fully offline against stubs / the in-memory signal store.
//
// - HB-982 add. 22: pairing-code childrenOf filtered (and tag-read)
//   every sibling before the ref/error find.
// - HB-1004 add. 72: shadow `length` passed exact-key gates in the
//   payload composer, the pairing ephemeral, and the node encoder.
// - HB-676 add. 42: cleanupFailedAttempt discarded the promise its
//   transport.close().catch() returned.
// - HB-982 add. 23: fixed-size distribution envelopes were copied and
//   JSON-parsed without a byte cap; sweep enumerations were uncapped.
// - HB-1004 add. 73: engine-provider byteLengthOf read the accessor
//   off the wrong prototype (always the shadowable fallback); pins
//   had no shape guard; store methods were re-read after the check.
// - HB-676 add. 43: then() results returned by onStoreFailure /
//   onEvict thenables escaped isolation.
// - HB-982 add. 24: Mex JSON.parse had no length cap; approval-list
//   attrs were copied whole per entry.
// - HB-1004 add. 74: a Proxy length claiming 1 with a 5_000 iterator
//   bypassed the 1024 participant cap.
// - HB-676 add. 44: async unsubscribe rejections were discarded by
//   notifications/groups dispose().
// - HB-982 add. 25: duplicate sticker floods paid copy+SHA-256 per
//   item with no list-length cap.

import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import test from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { composeClientPayload } from '../dist/esm/client/payload.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	buildPairingCompanionHelloNode,
	classifyNodeError,
	extractPairingReference
} from '../dist/esm/kernel/session/pairing-code.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PhotoReactions } from '../dist/esm/services/photo-reactions.js'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const codeOf = (err) => (err && typeof err === 'object' && 'code' in err ? err.code : String(err))
const shadowLen = (actual, claimed, fill = 7) => {
	const bytes = new Uint8Array(actual).fill(fill)
	Object.defineProperty(bytes, 'length', { value: claimed })
	Object.defineProperty(bytes, 'byteLength', { value: claimed })
	return bytes
}

test('HB-982 add. 22: ref/error search stops at the first match instead of tag-reading every sibling', () => {
	const countedJunk = (count, counter) =>
		Array.from({ length: count }, () => {
			const entry = { attrs: {}, content: 'x' }
			Object.defineProperty(entry, 'tag', {
				get() {
					counter.reads += 1
					return 'junk'
				}
			})
			return entry
		})

	const refCounter = { reads: 0 }
	const node = {
		tag: 'iq',
		attrs: {},
		content: [
			{
				tag: 'link_code_companion_reg',
				attrs: {},
				content: [{ tag: 'ref', attrs: {}, content: Buffer.from('REF123') }, ...countedJunk(5000, refCounter)]
			}
		]
	}
	assert.equal(extractPairingReference(node)?.toString(), 'REF123')
	assert.ok(refCounter.reads < 10, `ref search read ${refCounter.reads} junk tags`)

	const errorCounter = { reads: 0 }
	const errorNode = {
		tag: 'iq',
		attrs: {},
		content: [{ tag: 'error', attrs: { code: '429' } }, ...countedJunk(5000, errorCounter)]
	}
	const classified = classifyNodeError(errorNode)
	assert.equal(classified?.isRateLimited, true)
	assert.ok(errorCounter.reads < 10, `error search read ${errorCounter.reads} junk tags`)
})

test('HB-1004 add. 72: shadow length is refused at the payload, ephemeral, and encoder gates', () => {
	// HB-795 add. 43 (3.0.22): genuine pairs; the hostile facet
	// is the shadow-length identity public key on top.
	const genuinePair = () => {
		const { publicKey, privateKey } = generateKeyPairSync('x25519')
		return {
			publicKey: new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
			privateKey: new Uint8Array(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32))
		}
	}
	const identityPair = genuinePair()
	const creds = (identity) => ({
		identityKey: { publicKey: identity, privateKey: identityPair.privateKey },
		noiseKey: genuinePair(),
		registrationId: 7
	})
	const registration = {
		signedPreKey: { keyId: 1, publicKey: new Uint8Array(32).fill(3), signature: new Uint8Array(64).fill(4) }
	}

	assert.throws(
		() => composeClientPayload(creds(shadowLen(1, 32)), {}, registration),
		(err) => codeOf(err) === 'session/bad-credentials'
	)
	const built = composeClientPayload(creds(identityPair.publicKey), {}, registration)
	// HB-1035 addendum 20 (3.0.23): eIdent rides the wire as the
	// 33-byte 0x05-prefixed form — the raw 32-byte normalization
	// made the server close the session before success.
	assert.equal(built.devicePairingData.eIdent.length, 33)
	assert.deepEqual([...built.devicePairingData.eIdent], [0x05, ...identityPair.publicKey])

	assert.throws(
		() =>
			buildPairingCompanionHelloNode({
				phone: '628123',
				code: 'ABCD1234',
				ephemeralPublicKey: shadowLen(1, 32)
			}),
		(err) => codeOf(err) === 'session/bad-pairing-ephemeral'
	)

	const encoded = encodeNode({ tag: 'iq', attrs: {}, content: shadowLen(100, 1) })
	const decoded = decodeNode(encoded)
	assert.equal(decoded.content?.length, 100)
})

test('HB-676 add. 42: a catch()-returning-rejected transport close is isolated in cleanupFailedAttempt', async () => {
	const client = createClient({
		url: 'ws://rig.invalid',
		reconnect: { enabled: false },
		payloadOptions: { appVersion: { primary: 2, secondary: 3000, tertiary: 1056665813 } },
		transportFactory: () => ({
			state: 'idle',
			connect: async () => {
				throw new Error('connect boom')
			},
			send: () => {},
			sendTracked: async () => {},
			close: () => ({ catch: () => Promise.reject(new Error('catch-return boom')), then: (onFulfilled) => onFulfilled() }),
			dispose: () => {},
			onData: () => () => {},
			onClose: () => () => {},
			onError: () => () => {}
		})
	})

	const before = unhandled
	await assert.rejects(client.connect())
	await sleep(50)
	assert.equal(unhandled - before, 0)
	await client.end()
})

test('HB-982 add. 23: oversize distribution envelopes are refused and the identity sweep is capped', async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage } = await alice.createGroupSession('g1')

	const bob = new EngineSignalProvider(new InMemorySignalStore())
	await bob.processGroupDistribution('g1', '628111', distributionMessage)

	const paddedObject = JSON.parse(new TextDecoder().decode(distributionMessage))
	paddedObject.pad = 'x'.repeat(100_000)
	const padded = new TextEncoder().encode(JSON.stringify(paddedObject))
	const bob2 = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(
		bob2.processGroupDistribution('g1', '628111', padded),
		(err) => codeOf(err) === 'signal/invalid-distribution'
	)

	class SweepStore extends InMemorySignalStore {
		async sessionAddresses() {
			return []
		}

		async peerIdentityIds() {
			// Record removals so far: the delta between two
			// enumerations is one pass's examined work.
			;(this.removedAtCall ??= []).push(this.removed ?? 0)
			return Array.from({ length: 20_000 }, (_, index) => `peer${index}.1`)
		}

		async removePeerIdentity() {
			this.removed = (this.removed ?? 0) + 1
		}
	}
	const store = new SweepStore()
	const provider = new EngineSignalProvider(store)
	await provider.identityKeyPair()
	const other = new EngineSignalProvider(new InMemorySignalStore())
	await provider.reseedIdentity({
		identity: await other.identityKeyPair(),
		registrationId: await other.registrationId()
	})
	// HB-982 addendum 23 caps the examined entries PER PASS at
	// 10_000 (later passes reach the rest, HB-913 addendum 4),
	// so no single enumeration may draw more than 10_000
	// removals, and every pin is swept at least once.
	const marks = [...store.removedAtCall, store.removed]
	for (let index = 1; index < marks.length; index += 1) {
		assert.ok(marks[index] - marks[index - 1] <= 10_000, `pass ${index} removed ${marks[index] - marks[index - 1]}`)
	}

	assert.ok(store.removed >= 20_000, `all pins swept, removed ${store.removed}`)
})

test('HB-1004 add. 73: intrinsic byte length, pin shape guard, and pinned store methods', async () => {
	const bundleOf = async (provider) => {
		const own = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
		return {
			registrationId: await provider.registrationId(),
			identityKey: (await provider.identityKeyPair()).publicKey,
			signedPreKey: {
				keyId: own.signedPreKey.keyId,
				publicKey: own.signedPreKey.keyPair.publicKey,
				signature: own.signedPreKey.signature
			},
			oneTimePreKey: { keyId: own.preKeys[0].keyId, publicKey: own.preKeys[0].keyPair.publicKey }
		}
	}

	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await bundleOf(alice)

	// A 100_000-byte identity key claiming length 33 must fail the
	// bundle gate itself, not slip through to a later signature check.
	const huge = new Uint8Array(100_000)
	huge.set(bundle.identityKey)
	Object.defineProperty(huge, 'length', { value: 33 })
	Object.defineProperty(huge, 'byteLength', { value: 33 })
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(
		bob.processPeerBundle('628111', { ...bundle, identityKey: huge }),
		(err) => codeOf(err) === 'signal/invalid-bundle'
	)

	// A stored pin that is not byte material is a corrupt pin
	// (HB-800 addendum 2), never a generic store failure.
	class StringPinStore extends InMemorySignalStore {
		async loadPeerIdentity() {
			return 'x'.repeat(33)
		}
	}
	const bobPin = new EngineSignalProvider(new StringPinStore())
	await assert.rejects(
		bobPin.processPeerBundle('628111', bundle),
		(err) => codeOf(err) === 'signal/corrupt-peer-identity'
	)

	// A store method getter flipping after the capability check must
	// not degrade a supported reset: the pinned method is called.
	const flipStore = new InMemorySignalStore()
	let reads = 0
	Object.defineProperty(flipStore, 'removePeerIdentity', {
		get() {
			reads += 1
			return reads === 1 ? async () => {} : 42
		}
	})
	const flipProvider = new EngineSignalProvider(flipStore)
	await flipProvider.resetPeer('628111')

	// A shadowed chainKey length in stored group state is corrupt.
	class CaptureStore extends InMemorySignalStore {
		async saveSenderKeyState(key, state) {
			this.captured = state
		}

		async loadSenderKeyState(key) {
			return this.captured ?? super.loadSenderKeyState(key)
		}
	}
	const captureStore = new CaptureStore()
	const groupProvider = new EngineSignalProvider(captureStore)
	await groupProvider.createGroupSession('g1')
	const hugeChainKey = new Uint8Array(100_000)
	hugeChainKey.set(captureStore.captured.chainKey)
	Object.defineProperty(hugeChainKey, 'length', { value: 32 })
	Object.defineProperty(hugeChainKey, 'byteLength', { value: 32 })
	captureStore.captured = { ...captureStore.captured, chainKey: hugeChainKey }
	await assert.rejects(
		groupProvider.encryptForGroup('g1', new TextEncoder().encode('hi')),
		(err) => codeOf(err) === 'signal/corrupt-sender-key-state'
	)
})

test('HB-676 add. 43: then() results from onStoreFailure and onEvict stay isolated', async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage } = await alice.createGroupSession('g1')
	const ciphertext = await alice.encryptForGroup('g1', new TextEncoder().encode('hello'))

	class FailSaveStore extends InMemorySignalStore {
		async saveSenderKeyState(key, state) {
			if (this.fail) {
				throw new Error('disk')
			}

			return super.saveSenderKeyState(key, state)
		}
	}
	const store = new FailSaveStore()
	const bob = new EngineSignalProvider(store, {
		onStoreFailure: () => ({
			then() {
				return Promise.reject(new Error('then-return boom'))
			}
		})
	})
	await bob.processGroupDistribution('g1', '628111', distributionMessage)
	store.fail = true
	const beforeStoreFailure = unhandled
	const plaintext = await bob.decryptFromGroup('g1', '628111', ciphertext)
	assert.equal(new TextDecoder().decode(plaintext), 'hello')
	await sleep(50)
	assert.equal(unhandled - beforeStoreFailure, 0)

	const beforeEvict = unhandled
	const evictStore = new InMemorySignalStore({
		onEvict: () => ({
			then() {
				return Promise.reject(new Error('evict then-return boom'))
			}
		})
	})
	// HB-625 addendum 19: saveSession refuses dummy records,
	// so the eviction flood saves one genuine serialized
	// session record under every address.
	const evictBobStore = new InMemorySignalStore()
	const evictBob = new EngineSignalProvider(evictBobStore)
	const evictBundle = await evictBob.ownPreKeyBundle({ oneTimeCount: 1 })
	const evictAlice = new EngineSignalProvider(new InMemorySignalStore())
	await evictAlice.processPeerBundle('bob', {
		registrationId: await evictBob.registrationId(),
		identityKey: (await evictBob.identityKeyPair()).publicKey,
		signedPreKey: {
			keyId: evictBundle.signedPreKey.keyId,
			publicKey: evictBundle.signedPreKey.keyPair.publicKey,
			signature: evictBundle.signedPreKey.signature
		},
		oneTimePreKey: { keyId: evictBundle.preKeys[0].keyId, publicKey: evictBundle.preKeys[0].keyPair.publicKey }
	})
	const evictPk = await evictAlice.encryptForPeer('bob', new TextEncoder().encode('hello'))
	await evictBob.decryptFromPeer('alice', evictPk.kind, evictPk.body)
	const genuine = await evictBobStore.loadSession('alice.0')
	for (let index = 0; index <= 2000; index += 1) {
		await evictStore.saveSession(`a${index}.1`, genuine)
	}

	await sleep(50)
	assert.equal(unhandled - beforeEvict, 0)
})

test('HB-982 add. 24: Mex payloads are length-capped and approval attrs are budgeted per entry', async () => {
	const groupResult = {
		tag: 'iq',
		attrs: { type: 'result' },
		content: [{ tag: 'group', attrs: { id: '120363000000000000@g.us', subject: 'S' }, content: [] }]
	}

	const emits = []
	let handler
	const notificationsPort = {
		onNode: (tag, nodeHandler) => {
			handler = nodeHandler
			return () => {}
		},
		query: async () => groupResult
	}
	const notifications = new NotificationsService(notificationsPort, {
		emit: (event, payload) => emits.push([event, payload]),
		on: () => () => {}
	})
	notifications.start()
	const mexNode = (pad) => ({
		tag: 'notification',
		attrs: { from: '@s.whatsapp.net', id: 'n1', type: 'mex' },
		content: [
			{
				tag: 'update',
				attrs: { op_name: 'MessageCappingInfoNotification' },
				content: JSON.stringify({
					data: { xwa2_notify_new_chat_messages_capping_info_update: { total_quota: 7, pad } }
				})
			}
		]
	})
	handler(mexNode('x'))
	await sleep(30)
	assert.equal(emits.length, 1)
	handler(mexNode('x'.repeat(100_000)))
	await sleep(30)
	assert.equal(emits.length, 1)
	notifications.dispose()

	// HB-849 add. 36: a jid-less approval record is omitted, so
	// the budgeted entry states its requester first.
	const attrs = { jid: '628111@s.whatsapp.net' }
	for (let index = 0; index < 5000; index += 1) {
		attrs[`k${index}`] = 'v'
	}

	attrs.oversize = 'y'.repeat(5000)
	const approvalResult = {
		tag: 'iq',
		attrs: { type: 'result' },
		content: [
			{
				tag: 'membership_approval_requests',
				attrs: {},
				content: [{ tag: 'membership_approval_request', attrs }]
			}
		]
	}
	const communities = new CommunitiesService({
		onNode: () => () => {},
		query: async () => approvalResult
	})
	const listed = await communities.communityRequestParticipantsList('120363000000000000@g.us')
	assert.equal(listed.length, 1)
	// Batch 3.1.1 amendment (fix1760): the jid is read ahead of
	// the budgeted enumeration, so the cap bounds the 64
	// optional attrs and the record carries jid + 64.
	assert.ok(Object.keys(listed[0]).length <= 65, `copied ${Object.keys(listed[0]).length} attrs`)
	assert.equal(listed[0].jid, '628111@s.whatsapp.net')
})

test('HB-1004 add. 74: a lying-length Proxy cannot bypass the 1024 participant cap', async () => {
	const groupResult = {
		tag: 'iq',
		attrs: { type: 'result' },
		content: [{ tag: 'group', attrs: { id: '120363000000000000@g.us', subject: 'S' }, content: [] }]
	}
	const lyingArray = (count) => {
		const real = Array.from(
			{ length: count },
			(_, index) => `6281000${String(index).padStart(6, '0')}@s.whatsapp.net`
		)
		return new Proxy(real, {
			get(target, property, receiver) {
				if (property === 'length') {
					return 1
				}

				if (property === Symbol.iterator) {
					return function* iterate() {
						yield* real
					}
				}

				return Reflect.get(target, property, receiver)
			}
		})
	}

	let wireQueries = 0
	const groups = new GroupsService({
		onNode: () => () => {},
		query: async () => {
			wireQueries += 1
			return groupResult
		}
	})
	await assert.rejects(
		groups.createGroup('S', lyingArray(5000)),
		(err) => codeOf(err) === 'service/invalid-request'
	)
	assert.equal(wireQueries, 0)

	const communities = new CommunitiesService({
		onNode: () => () => {},
		query: async () => {
			wireQueries += 1
			return groupResult
		}
	})
	await assert.rejects(
		communities.communityCreateGroup('S', lyingArray(5000), '120363000000000001@g.us'),
		(err) => codeOf(err) === 'service/invalid-request'
	)
	assert.equal(wireQueries, 0)
})

test('HB-676 add. 44: async unsubscribe rejections are isolated by notifications and groups dispose', async () => {
	const groupResult = {
		tag: 'iq',
		attrs: { type: 'result' },
		content: [{ tag: 'group', attrs: { id: '120363000000000000@g.us', subject: 'S' }, content: [] }]
	}

	const beforeNotifications = unhandled
	const notifications = new NotificationsService({
		onNode: () =>
			async () => {
				throw new Error('off-fail')
			},
		query: async () => groupResult
	})
	notifications.start()
	notifications.dispose()
	await sleep(30)
	assert.equal(unhandled - beforeNotifications, 0)

	const beforeGroups = unhandled
	const groups = new GroupsService(
		{ onNode: () => () => {}, query: async () => groupResult },
		{
			on: () =>
				async () => {
					throw new Error('unsub-fail')
				},
			emit: () => {}
		}
	)
	groups.dispose()
	await sleep(30)
	assert.equal(unhandled - beforeGroups, 0)
})

test('HB-982 add. 25: a duplicate sticker flood is refused at the list cap', async () => {
	// HB-1018 addendum 86 fixture amendment: the encoder
	// refuses media with neither a mediaKey nor the
	// plaintext hash pair, so the descriptor carries one.
	const descriptor = {
		url: 'https://mmg.whatsapp.net/v/x',
		mimetype: 'image/webp',
		fileSha256: new Uint8Array(32).fill(1),
		mediaKey: new Uint8Array(32).fill(7)
	}
	const service = new PhotoReactions({
		upload: async (bytes) => ({ ...descriptor, fileSha256: new Uint8Array(createHash('sha256').update(bytes).digest()) }),
		send: async () => {}
	})
	const key = { chat: '6281281@s.whatsapp.net', id: 'm1' }
	// HB-1037 addendum 2 fixture amendment: a real VP8L container.
	const webp = () => new Uint8Array(Buffer.from('524946461c000000574542505650384c0f0000002f09c002000000000000000000000000', 'hex'))

	assert.equal(await service.sendStickerReaction(key, [webp(), webp()]), 1)

	let reads = 0
	const flood = []
	for (let index = 0; index < 20_000; index += 1) {
		Object.defineProperty(flood, index, {
			enumerable: true,
			get() {
				reads += 1
				return webp()
			}
		})
	}

	flood.length = 20_000
	await assert.rejects(
		service.sendStickerReaction(key, flood),
		(err) => codeOf(err) === 'runtime/photo-reaction-too-many-stickers'
	)
	assert.ok(reads < 20_000, `flood examined ${reads} elements`)
	service.dispose()
})
