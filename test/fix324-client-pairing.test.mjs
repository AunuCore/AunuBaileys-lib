// fix324-client-pairing.test.mjs — batch 3.0.24 items 76, 77,
// 81, 117, 142, 144 (HB-750 addendum 4, HB-1026 addenda 3/4,
// HB-1050 addenda 1/2, HB-609 addendum 81).
//
// Pairing lifecycle verdicts: a failed identity reseed keeps
// the registration recoverable instead of wedging the machine,
// an early pair-device frame still answers its iq, the ADV
// mint rolls back when its save fails, session-cred updates
// never leave the live set ahead of the store, and the QR
// chain exhausts observably instead of wedging on switch-back.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const waitFor = async (predicate, label, timeoutMs = 10000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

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

const pairDeviceStanza = (id, refs) => ({
	tag: 'iq',
	attrs: { from: '@s.whatsapp.net', type: 'set', id, xmlns: 'md' },
	content: [{ tag: 'pair-device', attrs: {}, content: refs.map((ref) => ({ tag: 'ref', attrs: {}, content: Buffer.from(ref, 'utf-8') })) }]
})

const pushNode = async (rig, node) => {
	const deadline = Date.now() + 5000
	for (;;) {
		try {
			rig.connections.at(-1).sendNode(node)
			return
		} catch (err) {
			if (Date.now() > deadline) {
				throw err
			}

			await sleep(20)
		}
	}
}

const makeStore = () => {
	const store = {
		saved: undefined,
		failSaves: false,
		saveCount: 0,
		load: async () => store.saved,
		save: async (creds) => {
			store.saveCount += 1
			if (store.failSaves) {
				throw new Error('store unavailable')
			}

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
		reconnect: { backoff: { baseMs: 10, factor: 1, maxMs: 10 } },
		...extra
	})

test('HB-750 add. 4: a failed identity reseed keeps the pairing recoverable and the reconnect completes it', async () => {
	const rig = await startFakeServer({ script: replyIq })
	const store = makeStore()
	const original = EngineSignalProvider.prototype.reseedIdentity
	let reseedCalls = 0
	EngineSignalProvider.prototype.reseedIdentity = function (...args) {
		reseedCalls += 1
		if (reseedCalls === 1) {
			throw new Error('reseed boom')
		}

		return original.apply(this, args)
	}
	const client = makeClient(rig, store, { initialCreds: unregisteredRaw() })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		await assert.rejects(
			() => client.completePairing(registeredRaw()),
			(err) => err.code === 'session/creds-save-failed'
		)
		assert.equal(store.saved?.me, undefined, 'no registration reached the store on the failed reseed')
		// The reconnect retries the reseed before promoting.
		rig.connections.at(-1).close()
		await waitFor(() => client.session.state() === 'registered', 'the reconnect registers')
		assert.ok(reseedCalls >= 2, 'the promotion retried the reseed')
		assert.ok(store.saved?.me, 'the recovered registration is persisted')
	} finally {
		EngineSignalProvider.prototype.reseedIdentity = original
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1026 add. 3: a pair-device frame arriving before the open gate still answers its iq and starts the QR chain', async () => {
	const rig = await startFakeServer({
		script: replyIq,
		onHandshake: (connection) => {
			connection.sendNode(pairDeviceStanza('PD-EARLY', ['ref-early']))
		}
	})
	const store = makeStore()
	const client = makeClient(rig, store, { initialCreds: unregisteredRaw(), reconnect: { enabled: false } })
	const qrs = []
	client.events.on('qr', (payload) => qrs.push(payload.value))
	try {
		await client.connect()
		await waitFor(() => qrs.length >= 1, 'the QR issues from the early pair-device')
		await waitFor(
			() => rig.receivedNodes.some((node) => node.tag === 'iq' && node.attrs?.id === 'PD-EARLY' && node.attrs?.type === 'result'),
			'the early pair-device iq is answered'
		)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1050 add. 1: a failed ADV mint save rolls back, so the next attempt re-mints and persists before issuing', async () => {
	const rig = await startFakeServer({ script: replyIq })
	const store = makeStore()
	const closes = []
	const client = makeClient(rig, store, { initialCreds: unregisteredRaw() })
	const qrs = []
	client.events.on('qr', (payload) => qrs.push(payload.value))
	client.events.on('close', (payload) => closes.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		store.failSaves = true
		await pushNode(rig, pairDeviceStanza('PD-ADV', ['ref-adv']))
		await waitFor(() => closes.some((payload) => payload.code === 500), 'the unpersisted ADV ends the attempt')
		assert.equal(qrs.length, 0, 'no QR issued under an unpersisted ADV secret')
		store.failSaves = false
		await waitFor(() => client.session.state() === 'awaiting-scan', 'the reconnect awaits scan again')
		await pushNode(rig, pairDeviceStanza('PD-ADV-2', ['ref-adv-2']))
		await waitFor(() => qrs.length >= 1, 'the retry issues a QR')
		const advOf = (qr) => qr.split('#')[1].split(',')[3]
		assert.ok(store.saved?.advSecretKey, 'the retry persisted its ADV mint')
		assert.equal(
			Buffer.from(store.saved.advSecretKey).toString('base64'),
			advOf(qrs[0]),
			'the issued QR carries the persisted ADV secret'
		)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1050 add. 2: an account_sync mark whose save fails re-reads the persisted mark on the next mark', async () => {
	const rig = await startFakeServer({ script: replyIq })
	const store = makeStore()
	const client = makeClient(rig, store, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
	const cleans = () =>
		rig.receivedNodes
			.filter((node) => node.tag === 'iq' && Array.isArray(node.content) && node.content.some((child) => child.tag === 'clean'))
			.map((node) => node.content.find((child) => child.tag === 'clean').attrs?.timestamp)
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// Seed a persisted mark of 111 through the normal path.
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: '111' } }]
		})
		await waitFor(() => store.saved?.lastAccountSyncTimestamp === 111, 'the first mark persists')
		// Mark 222: its save fails once. The live set must roll
		// back to 111 so the next mark cleans with 111 again
		// instead of vouching for 222 the store never took.
		store.failSaves = true
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: '222' } }]
		})
		await waitFor(() => cleans().includes('111'), 'the 222 mark cleans with the previous mark')
		await sleep(300)
		store.failSaves = false
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: '222' } }]
		})
		await waitFor(() => store.saved?.lastAccountSyncTimestamp === 222, 'the retried mark persists')
		const clean222 = cleans().filter((timestamp) => timestamp === '222')
		assert.equal(clean222.length, 0, 'no clean ever vouched for the unpersisted 222 mark')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-609 add. 81: switching back to scan with the refs spent exhausts observably instead of wedging', async () => {
	const rig = await startFakeServer({ script: replyIq })
	const store = makeStore()
	const client = makeClient(rig, store, { initialCreds: unregisteredRaw(), reconnect: { enabled: false } })
	const qrs = []
	const closes = []
	client.events.on('qr', (payload) => qrs.push(payload.value))
	client.events.on('close', (payload) => closes.push(payload))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		await pushNode(rig, pairDeviceStanza('PD-ONE', ['ref-only']))
		await waitFor(() => qrs.length >= 1, 'the single ref issues its QR')
		client.switchPairingChannel('code')
		assert.equal(client.session.state(), 'awaiting-code')
		client.switchPairingChannel('scan')
		await waitFor(() => closes.some((payload) => payload.code === 408), 'the spent chain exhausts with a 408 close')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1026 add. 4: a resumed QR chain uses the ordinary ref lifetime, not the first-emission lifetime', async () => {
	const rig = await startFakeServer({ script: replyIq })
	const store = makeStore()
	const client = makeClient(rig, store, { initialCreds: unregisteredRaw(), reconnect: { enabled: false } })
	const qrAt = []
	client.events.on('qr', () => qrAt.push(Date.now()))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		await pushNode(rig, pairDeviceStanza('PD-TWO', ['ref-a', 'ref-b', 'ref-c']))
		await waitFor(() => qrAt.length >= 1, 'the first QR issues')
		client.switchPairingChannel('code')
		await sleep(200)
		client.switchPairingChannel('scan')
		await waitFor(() => qrAt.length >= 2, 'the resumed chain re-issues at once')
		// The resumed emission holds the ordinary 20 s
		// lifetime: the next ref cycles within 30 s, never
		// the 60 s first-emission lifetime.
		await waitFor(() => qrAt.length >= 3, 'the resumed ref cycles on the ordinary lifetime', 30000)
		assert.ok(qrAt[2] - qrAt[1] < 30000, `resumed lifetime ${qrAt[2] - qrAt[1]}ms stays ordinary`)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
