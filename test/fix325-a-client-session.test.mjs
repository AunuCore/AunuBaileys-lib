// fix325-a-client-session.test.mjs — batch 3.0.25 group A
// items 30, 62, 97 (client face), 127 (liveness face), 128,
// 213, 216, 218 (HB-989 addendum 2, HB-1004 addendum 285,
// HB-729 addendum 23, HB-1023 addendum 1, HB-542 addendum 4,
// HB-609 addendum 92, HB-1035 addenda 29/30).
//
// Session-boundary discipline: subscription gates match
// onNode, bundle identity bytes are judged on an intrinsic
// copy, typo'd client options refuse, zero-length frames
// earn no liveness, the QR lifetime has a floor, a stored
// registrationId 0 heals instead of wedging, a future-dated
// app-state key cannot outrank the genuine share, and a
// peer-origin key share never enters the key store.

import assert from 'node:assert/strict'
import { createHmac, hkdfSync } from 'node:crypto'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { WsTransport } from '../dist/esm/kernel/transport/index.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const waitFor = async (predicate, label, timeoutMs = 15000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const registeredRaw = (registrationId = 4242) => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId,
		me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
	}
}

const unregisteredRaw = () => {
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	return {
		identityKey: { public: identity.publicKey, private: identity.privateKey },
		noiseKey: { public: noise.publicKey, private: noise.privateKey },
		registrationId: 4242
	}
}

const replyIq = (node) => {
	if (node.tag !== 'iq' || !node.attrs?.id) {
		return undefined
	}

	const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
	if (child === 'digest') {
		return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }] }
	}

	if (child === 'count') {
		return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [{ tag: 'count', attrs: { value: '50' } }] }
	}

	return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
}

const makeStore = (initial) => {
	const store = {
		saved: initial,
		load: async () => store.saved,
		save: async (creds) => {
			store.saved = creds
		},
		clear: async () => {
			store.saved = undefined
		}
	}
	return store
}

const makeClient = (rig, store, extra = {}) =>
	createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		credsStore: store,
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false },
		...extra
	})

const isCode = (code) => (err) => err instanceof KernelError && err.code === code

test('item 30 / HB-989 add. 2: onAppStateKeyRequest takes the onNode gate', async () => {
	const rig = await startFakeServer({ script: replyIq })
	const client = makeClient(rig, makeStore(), { initialCreds: registeredRaw() })
	try {
		await client.connect()
		const { proxy, revoke } = Proxy.revocable(() => {}, {})
		revoke()
		assert.throws(() => client.session.onAppStateKeyRequest(proxy), isCode('session/bad-node-handler'))
		assert.throws(() => client.session.onAppStateKeyRequest('handler'), isCode('session/bad-node-handler'))
		const off = client.session.onAppStateKeyRequest(() => {})
		off()
		await client.end()
		assert.throws(() => client.session.onAppStateKeyRequest(() => {}), isCode('session/client-closed'))
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 97 (client face) / HB-729 add. 23: typo\'d client option keys refuse structured', async () => {
	assert.throws(() => createClient({ url: 'ws://rig.invalid', qrTimeoutMS: 5 }), isCode('config/bad-client-options'))
	assert.throws(() => createClient({ url: 'ws://rig.invalid', reconnect: { enable: false } }), isCode('config/bad-client-options'))
	assert.throws(() => createClient({ url: 'ws://rig.invalid', reconnect: { backoff: { baseMS: 60000 } } }), isCode('config/bad-client-options'))
	const client = createClient({ url: 'ws://rig.invalid', qrTimeoutMs: 5000, reconnect: { enabled: false } })
	await client.end()
})

test('item 213 / HB-609 add. 92: a stored registrationId 0 heals instead of wedging the identity seed', async () => {
	const rig = await startFakeServer({ script: replyIq })
	const store = makeStore()
	const client = makeClient(rig, store, { initialCreds: registeredRaw(0) })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		assert.ok(store.saved?.registrationId >= 1 && store.saved.registrationId <= 16383, `healed registrationId persisted, got ${store.saved?.registrationId}`)
		assert.equal(client.creds()?.registrationId, store.saved.registrationId)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 218 / HB-1035 add. 30: a peer-origin key share never enters the key store', async () => {
	const rig = await startFakeServer({ script: replyIq })
	const store = makeStore()
	const client = makeClient(rig, store, { initialCreds: registeredRaw() })
	const share = [{ keyId: Buffer.from('peer-key', 'utf8'), keyData: Uint8Array.from({ length: 32 }, (_, i) => (9 + i * 7) & 0xff), timestamp: 1765000000 }]
	try {
		await client.connect()
		await client.noteAppStateSyncKeyShare(share, { fromSelf: false })
		const storedAfterPeer = client.creds()?.appStateSyncKeys ?? []
		assert.equal(storedAfterPeer.length, 0, 'the peer share stored nothing')
		await client.noteAppStateSyncKeyShare(share, { fromSelf: true })
		const storedAfterSelf = client.creds()?.appStateSyncKeys ?? []
		assert.equal(storedAfterSelf.length, 1, 'the self share stored')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 216 / HB-1035 add. 29: a future-dated key record cannot outrank the genuine share', async () => {
	const rig = await startFakeServer({ script: replyIq })
	const store = makeStore()
	const client = makeClient(rig, store, { initialCreds: registeredRaw() })
	const futureId = Buffer.from('future-key', 'utf8')
	const genuineId = Buffer.from('genuine-key', 'utf8')
	const futureData = Uint8Array.from({ length: 32 }, (_, i) => (0xaa + i * 13) & 0xff)
	const genuineData = Uint8Array.from({ length: 32 }, (_, i) => (0xbb + i * 13) & 0xff)
	try {
		await client.connect()
		await client.noteAppStateSyncKeyShare([{ keyId: futureId, keyData: futureData, timestamp: 4102444800 }], { fromSelf: true })
		await client.noteAppStateSyncKeyShare([{ keyId: genuineId, keyData: genuineData, timestamp: Math.floor(Date.now() / 1000) }], { fromSelf: true })

		// The outgoing patch is sealed under keys(): drive
		// the core patcher the resync built and judge the
		// captured patch iq against the genuine material.
		const patcher = client.session.appStatePatcher
		assert.ok(patcher, 'the resync built the core patcher')
		const { ProtoWriter } = await import('../dist/esm/kernel/session/index.js')
		await patcher.applyPatch({
			collection: 'regular_low',
			index: ['mute', '628111@s.whatsapp.net'],
			apiVersion: 2,
			operation: 'SET',
			actionField: 5,
			actionInner: new ProtoWriter().boolField(1, true).finish()
		})

		const patchNode = rig.receivedNodes.find(
			(node) =>
				node.tag === 'iq' &&
				node.attrs?.xmlns === 'w:sync:app:state' &&
				Array.isArray(node.content?.[0]?.content?.[0]?.content) &&
				node.content[0].content[0].content.some((child) => child.tag === 'patch')
		)
		assert.ok(patchNode, 'the patch left the client')
		const collection = patchNode.content[0].content[0]
		const patchBytes = collection.content.find((child) => child.tag === 'patch').content

		// Minimal field walk: SyncdPatch field 2 mutations,
		// mutation field 2 record, record field 2 value
		// message field 1 = encValue || valueMac, record
		// field 3 = keyId message.
		const fieldsOf = (bytes) => {
			const fields = []
			let offset = 0
			const varint = () => {
				let value = 0
				let shift = 0
				for (;;) {
					const byte = bytes[offset]
					offset += 1
					value += (byte & 0x7f) * 2 ** shift
					if ((byte & 0x80) === 0) {
						return value
					}

					shift += 7
				}
			}

			while (offset < bytes.length) {
				const tag = varint()
				const field = Math.floor(tag / 8)
				const wire = tag % 8
				if (wire === 0) {
					fields.push({ field, varint: varint() })
				} else if (wire === 2) {
					const length = varint()
					fields.push({ field, bytes: bytes.subarray(offset, offset + length) })
					offset += length
				} else {
					throw new Error(`unsupported wire ${wire}`)
				}
			}

			return fields
		}

		const mutation = fieldsOf(patchBytes).find((field) => field.field === 2)
		const record = fieldsOf(mutation.bytes).find((field) => field.field === 2)
		const recordFields = fieldsOf(record.bytes)
		const sealed = fieldsOf(recordFields.find((field) => field.field === 2).bytes).find((field) => field.field === 1).bytes
		const sealedKeyId = fieldsOf(recordFields.find((field) => field.field === 3).bytes).find((field) => field.field === 1).bytes
		const encValue = sealed.subarray(0, sealed.length - 32)
		const valueMac = sealed.subarray(sealed.length - 32)

		const macWith = (keyData, keyId) => {
			const derived = Buffer.from(hkdfSync('sha256', keyData, Buffer.alloc(32), Buffer.from('WhatsApp Mutation Keys', 'utf8'), 160))
			const keyDataMac = Buffer.concat([Buffer.from([0x01]), keyId])
			const trailer = Buffer.alloc(8)
			trailer.writeBigUInt64BE(BigInt(keyDataMac.length))
			return createHmac('sha512', derived.subarray(64, 96)).update(Buffer.concat([keyDataMac, encValue, trailer])).digest().subarray(0, 32)
		}

		assert.deepEqual(Buffer.from(sealedKeyId), genuineId, 'the patch names the genuine key')
		assert.ok(Buffer.from(valueMac).equals(macWith(genuineData, genuineId)), 'the patch sealed under the genuine key material')
		assert.ok(!Buffer.from(valueMac).equals(macWith(futureData, futureId)), 'the future-dated record did not win')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 62 / HB-1004 add. 285: a host-poisoned subarray cannot rewrite the uploaded identity', async () => {
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag !== 'iq' || !node.attrs?.id) {
				return undefined
			}

			const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
			if (child === 'count') {
				return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [{ tag: 'count', attrs: { value: '0' } }] }
			}

			return replyIq(node)
		}
	})
	class PoisonedProvider extends EngineSignalProvider {
		async identityKeyPair() {
			const pair = await super.identityKeyPair()
			const publicKey = new Uint8Array(pair.publicKey)
			Object.defineProperty(publicKey, 'subarray', { value: () => new Uint8Array(32).fill(0xee) })
			return { publicKey, privateKey: pair.privateKey }
		}
	}

	const raw = registeredRaw()
	const provider = new PoisonedProvider()
	const client = makeClient(rig, makeStore(), { initialCreds: raw, signalProvider: provider })
	try {
		await client.connect()
		await waitFor(
			() => rig.receivedNodes.some((node) => node.tag === 'iq' && node.attrs?.xmlns === 'encrypt' && node.attrs?.type === 'set'),
			'the bundle publish iq'
		)
		const publish = rig.receivedNodes.find((node) => node.tag === 'iq' && node.attrs?.xmlns === 'encrypt' && node.attrs?.type === 'set')
		const identityNode = publish.content.find((child) => child.tag === 'identity')
		assert.ok(identityNode, 'the publish carries an identity node')
		const truePair = await provider.identityKeyPair()
		const trueRaw = Buffer.from(Uint8Array.prototype.subarray.call(truePair.publicKey, 1))
		assert.deepEqual(Buffer.from(identityNode.content), trueRaw, 'the uploaded identity is the true raw key')
		assert.ok(!Buffer.from(identityNode.content).equals(Buffer.alloc(32, 0xee)), 'the poisoned subarray output never left')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 128 / HB-542 add. 4: the QR lifetime floor keeps a 1 ms pin from burning the chain', async () => {
	const rig = await startFakeServer({ script: replyIq })
	const client = makeClient(rig, makeStore(), { initialCreds: unregisteredRaw(), qrTimeoutMs: 1 })
	const qrAt = []
	client.events.on('qr', () => qrAt.push(Date.now()))
	try {
		await client.connect()
		const deadline = Date.now() + 5000
		for (;;) {
			try {
				rig.connections.at(-1).sendNode({
			tag: 'iq',
			attrs: { from: '@s.whatsapp.net', type: 'set', id: 'PD-128', xmlns: 'md' },
			content: [{ tag: 'pair-device', attrs: {}, content: ['ref-a', 'ref-b', 'ref-c'].map((ref) => ({ tag: 'ref', attrs: {}, content: Buffer.from(ref, 'utf-8') })) }]
				})
				break
			} catch (err) {
				if (Date.now() > deadline) {
					throw err
				}

				await sleep(20)
			}
		}
		await waitFor(() => qrAt.length >= 1, 'the first QR issues')
		client.switchPairingChannel('code')
		client.switchPairingChannel('scan')
		await waitFor(() => qrAt.length >= 2, 'the resumed chain re-issues')
		await waitFor(() => qrAt.length >= 3, 'the resumed ref cycles', 10000)
		assert.ok(qrAt[2] - qrAt[1] >= 900, `resumed lifetime ${qrAt[2] - qrAt[1]}ms honours the 1000ms floor`)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 127 (liveness) / HB-1023 add. 1: partial-frame drips earn no liveness', async () => {
	const rig = await startFakeServer({ script: () => undefined })
	let inject
	const transportFactory = (url) => {
		const inner = new WsTransport({ url })
		const wrapped = {
			connect: () => inner.connect(),
			send: (data) => inner.send(data),
			sendTracked: (data) => inner.sendTracked(data),
			close: () => inner.close(),
			dispose: () => inner.dispose(),
			onData: (handler) => {
				inject = (chunk) => handler(chunk)
				return inner.onData(handler)
			},
			onClose: (handler) => inner.onClose(handler),
			onError: (handler) => inner.onError(handler),
			onOpen: (handler) => inner.onOpen(handler)
		}
		return wrapped
	}
	const client = makeClient(rig, makeStore(), {
		initialCreds: registeredRaw(),
		transportFactory,
		keepAliveIntervalMs: 300,
		partialFrameTimeoutMs: 0
	})
	const closes = []
	client.events.on('close', (payload) => closes.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// The peer now drips a partial frame forever: a
		// header declaring 4096 bytes, then one payload byte
		// every 100 ms. No complete frame ever lands, so the
		// liveness clock must run out despite the traffic.
		inject?.(new Uint8Array([0, 0x10, 0x00]))
		const timer = setInterval(() => inject?.(new Uint8Array([65])), 100)
		try {
			await waitFor(() => closes.length >= 1, 'the dripping peer is declared lost', 15000)
		} finally {
			clearInterval(timer)
		}
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 275 / HB-1035 add. 33: one out-of-domain share entry cannot kill the valid keys beside it', async () => {
	const rig = await startFakeServer({ script: replyIq })
	const store = makeStore()
	const client = makeClient(rig, store, { initialCreds: registeredRaw() })
	const intakes = []
	client.events.on('appstate-key-share', (payload) => intakes.push(payload))
	try {
		await client.connect()
		const good = { keyId: Buffer.from('good-key', 'utf8'), keyData: Uint8Array.from({ length: 32 }, (_, i) => (7 + i * 7) & 0xff), timestamp: 1765000000 }
		await client.noteAppStateSyncKeyShare([good, { keyId: Buffer.from('future-key', 'utf8'), keyData: Uint8Array.from({ length: 32 }, (_, i) => (8 + i * 7) & 0xff), timestamp: 4102444801 }], { fromSelf: true })
		assert.equal(store.saved?.appStateSyncKeys?.length, 1, 'the valid key lands beside the out-of-domain entry')
		assert.equal(store.saved?.appStateSyncKeys?.[0]?.keyId, good.keyId.toString('base64'))
		assert.deepEqual(intakes.at(-1), { accepted: 1, skipped: 1 })
		await client.noteAppStateSyncKeyShare(
			[
				{ keyId: Buffer.from('good-key-2', 'utf8'), keyData: Uint8Array.from({ length: 32 }, (_, i) => (9 + i * 11) & 0xff), timestamp: 1765000001 },
				{ keyId: Buffer.from('short-key', 'utf8'), keyData: new Uint8Array(16).fill(9), timestamp: 1765000001 }
			],
			{ fromSelf: true }
		)
		assert.equal(store.saved?.appStateSyncKeys?.length, 2, 'a short keyData entry is skipped, not fatal')
		assert.deepEqual(intakes.at(-1), { accepted: 1, skipped: 1 })
		// A share with no usable entry refuses whole.
		await assert.rejects(
			() => client.noteAppStateSyncKeyShare([{ keyId: Buffer.from('bad-key', 'utf8'), keyData: new Uint8Array(16).fill(1) }], { fromSelf: true }),
			(err) => err.code === 'session/bad-credentials'
		)
		assert.equal(store.saved?.appStateSyncKeys?.length, 2, 'the refused share changed nothing')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 276 / HB-1035 add. 34: cap eviction follows selection rank, not arrival order', async () => {
	const rig = await startFakeServer({ script: replyIq })
	const store = makeStore()
	const client = makeClient(rig, store, { initialCreds: registeredRaw() })
	try {
		await client.connect()
		const active = { keyId: Buffer.from('active-key', 'utf8'), keyData: Uint8Array.from({ length: 32 }, (_, i) => (3 + i * 7) & 0xff), timestamp: 1765001000 }
		await client.noteAppStateSyncKeyShare([active], { fromSelf: true })
		const historical = []
		for (let index = 0; index < 16; index += 1) {
			// Batch 3.0.25 amendment (HB-974 add. 58): fill(index)
		// made hist-0's keyData all-zero, which the creds
		// boundary now refuses as public-constant material.
		historical.push({ keyId: Buffer.from(`hist-${index}`, 'utf8'), keyData: Uint8Array.from({ length: 32 }, (_, i) => (index + 1 + i * 7) & 0xff), timestamp: 1765000000 - index })
		}

		await client.noteAppStateSyncKeyShare(historical, { fromSelf: true })
		const keys = store.saved?.appStateSyncKeys ?? []
		assert.equal(keys.length, 16)
		assert.ok(
			keys.some((entry) => entry.keyId === active.keyId.toString('base64')),
			'the active key survives a historical share that overflows the cap'
		)
		const maxTimestamp = Math.max(...keys.map((entry) => entry.timestamp ?? 0))
		assert.equal(maxTimestamp, 1765001000, 'the newest key is still the selection winner')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
