// fix325-a-client-lifecycle.test.mjs — batch 3.0.25 group A
// items 99, 129, 195, 226, 227, 228, 229 (client face), 230
// (HB-1053 addenda 2/3, HB-690 addenda 4/5, HB-609 addendum
// 93, HB-1050 addendum 3, HB-1004 addendum 288, HB-1033
// addendum 3).
//
// Lifecycle verdicts: a 515 restart loop spends the attempt
// budget after a bounded burst, a terminal server close
// during an attempt exhausts instead of looping, end()
// during pairing completion refuses instead of announcing
// registered on a closed client, a spurious success leaves
// the QR chain alive, session-cred updates serialize,
// pairing-code server failures charge the attempt budget,
// and requestPairingCode drives the channel state machine.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { startFakeServer } from './helpers/fake-server.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const waitFor = async (predicate, label, timeoutMs = 20000) => {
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

const pairDeviceStanza = (id, refs) => ({
	tag: 'iq',
	attrs: { from: '@s.whatsapp.net', type: 'set', id, xmlns: 'md' },
	content: [{ tag: 'pair-device', attrs: {}, content: refs.map((ref) => ({ tag: 'ref', attrs: {}, content: Buffer.from(ref, 'utf-8') })) }]
})

const makeStore = () => {
	const store = {
		saved: undefined,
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
		reconnect: { backoff: { baseMs: 10, factor: 1, maxMs: 10 } },
		...extra
	})

const isCode = (code) => (err) => err instanceof KernelError && err.code === code

test('item 99 / HB-1053 add. 2: a 515 restart loop spends the attempt budget after the exempt burst', async () => {
	const rig = await startFakeServer({ script: replyIq })
	const client = makeClient(rig, makeStore(), { initialCreds: registeredRaw() })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// Three restarts are exempt; each further restart in
		// the burst charges one attempt. Five charges exhaust
		// the budget: the client must land in failed instead
		// of restarting forever.
		for (let cycle = 0; cycle < 9 && client.session.state() !== 'failed'; cycle++) {
			const connectionsBefore = rig.connections.length
			await pushNode(rig, { tag: 'stream:error', attrs: { code: '515' }, content: [{ tag: 'restart-required', attrs: {} }] })
			await waitFor(
				() => client.session.state() === 'failed' || (rig.connections.length > connectionsBefore && client.session.state() === 'registered'),
				`restart cycle ${cycle + 1} settles`
			)
		}

		assert.equal(client.session.state(), 'failed', 'the restart loop exhausted the attempt budget')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 129 / HB-1053 add. 3: a terminal 401 during the attempt exhausts instead of looping', async () => {
	// The terminal verdict must land while doConnect owns
	// the attempt: a recovered registration persists inside
	// the validation window, and the 401 arrives during
	// that gated save, before the session opens.
	let handshakes = 0
	const rig = await startFakeServer({
		script: replyIq,
		onHandshake: (connection) => {
			handshakes += 1
			if (handshakes >= 2) {
				connection.sendNode({ tag: 'stream:error', attrs: { code: '401' }, content: [] })
				connection.close()
			}
		}
	})
	const store = makeStore()
	const baseSave = store.save
	let saveMode = 'fail'
	store.save = async (creds) => {
		if (saveMode === 'fail') {
			throw new Error('disk full')
		}

		if (saveMode === 'gate') {
			await sleep(600)
		}

		await baseSave(creds)
	}
	const { WsTransport } = await import('../dist/esm/kernel/transport/index.js')
	const transportFactory = (url) => {
		const inner = new WsTransport({ url })
		return {
			connect: () => inner.connect(),
			send: (data) => inner.send(data),
			sendTracked: (data) => inner.sendTracked(data),
			close: () => inner.close(),
			dispose: () => inner.dispose(),
			onData: (handler) => inner.onData(handler),
			onClose: (handler) => inner.onClose((info) => setTimeout(() => handler(info), 300)),
			onError: (handler) => inner.onError(handler),
			onOpen: (handler) => inner.onOpen(handler)
		}
	}
	const client = makeClient(rig, store, { initialCreds: unregisteredRaw(), transportFactory })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		// The pairing completion's save fails: the issued
		// registration now lives only in memory.
		await assert.rejects(() => client.completePairing(registeredRaw()), isCode('session/creds-save-failed'))
		saveMode = 'gate'
		// Drop the transport: the reconnect attempt must
		// persist the recovered registration before it may
		// promote, and the 401 lands inside that window.
		rig.connections.at(-1).close()
		await waitFor(() => client.session.state() === 'failed', 'the terminal close exhausts the attempts')
		await sleep(800)
		assert.equal(rig.connections.length, 2, 'no reconnect loop follows a terminal close')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 226 / HB-690 add. 5: end() during pairing completion refuses instead of announcing registered', async () => {
	const rig = await startFakeServer({ script: replyIq })
	const client = makeClient(rig, makeStore(), { initialCreds: unregisteredRaw(), reconnect: { enabled: false } })
	let endDuringPairing = false
	const registeredEvents = []
	client.events.on('creds', () => {
		if (endDuringPairing) {
			void client.end().catch(() => {})
		}
	})
	client.events.on('connection', (payload) => {
		if (payload.state === 'registered') {
			registeredEvents.push(payload)
		}
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		endDuringPairing = true
		await assert.rejects(() => client.completePairing(registeredRaw()), isCode('session/client-closed'))
		await waitFor(() => client.session.state() === 'closed', 'the ended client settles closed')
		assert.equal(registeredEvents.length, 0, 'no registered announcement on the closed client')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 195 / HB-690 add. 4: end() during the connect recovery refuses the open', async () => {
	const rig = await startFakeServer({ script: replyIq })
	const client = makeClient(rig, makeStore(), { initialCreds: registeredRaw(), reconnect: { enabled: false } })
	const opens = []
	client.events.on('connection', (payload) => {
		if (payload.state === 'open') {
			opens.push(payload)
		}
	})
	client.events.on('pairingState', (payload) => {
		if (payload.to === 'registered') {
			void client.end().catch(() => {})
		}
	})
	try {
		await assert.rejects(() => client.connect(), isCode('session/client-closed'))
		await waitFor(() => client.session.state() === 'closed', 'the ended client settles closed')
		assert.equal(opens.length, 0, 'the closed client never announced open')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 227 / HB-609 add. 93: a spurious success during scan leaves the QR chain alive', async () => {
	const rig = await startFakeServer({ script: replyIq })
	const client = makeClient(rig, makeStore(), { initialCreds: unregisteredRaw(), reconnect: { enabled: false }, qrTimeoutMs: 1000 })
	const qrs = []
	client.events.on('qr', (payload) => qrs.push(payload.value))
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		await pushNode(rig, pairDeviceStanza('PD-227', ['ref-one', 'ref-two']))
		await waitFor(() => qrs.length >= 1, 'the first QR issues')
		await pushNode(rig, { tag: 'success', attrs: { t: '1700000000' }, content: [] })
		await waitFor(() => qrs.length >= 2, 'the chain cycles to the next ref after the spurious success', 10000)
		assert.equal(client.session.state(), 'awaiting-scan')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 228 / HB-1050 add. 3: overlapping session-cred updates serialize', async () => {
	// Two session-cred patches overlap and BOTH saves fail.
	// Without serialization the second patch reads the first
	// patch's unpersisted set as its rollback base, so the
	// double failure lands memory on a set the store never
	// held — memory runs ahead of the persist verdict.
	let propsIqId
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag === 'iq' && node.attrs?.xmlns === 'abt') {
				propsIqId = node.attrs.id
				return undefined
			}

			return replyIq(node)
		}
	})
	const store = makeStore()
	const baseSave = store.save
	let failSaves = false
	let pendingSaves = 0
	let releaseSaves
	const saveGate = new Promise((resolve) => {
		releaseSaves = resolve
	})
	store.save = async (creds) => {
		if (failSaves) {
			pendingSaves += 1
			await saveGate
			throw new Error('disk full')
		}

		await baseSave(creds)
	}
	const client = makeClient(rig, store, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		await waitFor(() => propsIqId !== undefined, 'the init props query is in flight')
		failSaves = true
		// Patch A: the account-sync mark; its save is gated.
		await pushNode(rig, {
			tag: 'ib',
			attrs: { from: '@s.whatsapp.net' },
			content: [{ tag: 'dirty', attrs: { type: 'account_sync', timestamp: '111' } }]
		})
		await waitFor(() => pendingSaves >= 1, 'the mark save is in flight')
		// Patch B: the props hash, built while A's save is
		// still gated, so B reads A's unpersisted set.
		await pushNode(rig, {
			tag: 'iq',
			attrs: { id: propsIqId, type: 'result', from: '@s.whatsapp.net' },
			content: [{ tag: 'props', attrs: { hash: 'hashX' } }]
		})
		await sleep(300)
		releaseSaves()
		await sleep(600)
		failSaves = false
		// Both saves failed: memory must sit on the last
		// persisted set, carrying neither patch.
		assert.equal(client.creds()?.lastAccountSyncTimestamp, undefined, 'the failed mark does not linger in memory')
		assert.equal(client.creds()?.lastPropHash, undefined, 'the failed hash does not linger in memory')
		assert.equal(store.saved?.lastAccountSyncTimestamp, undefined)
		assert.equal(store.saved?.lastPropHash, undefined)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 229 (client) / HB-1004 add. 288: pairing-code server failures charge the attempt budget', async () => {
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag !== 'iq' || !node.attrs?.id) {
				return undefined
			}

			const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
			if (child === 'link_code_companion_reg') {
				return {
					tag: 'iq',
					attrs: { id: node.attrs.id, type: 'error', from: '@s.whatsapp.net' },
					content: [{ tag: 'error', attrs: { code: '429', retry_after: '120' } }]
				}
			}

			return replyIq(node)
		}
	})
	const client = makeClient(rig, makeStore(), { initialCreds: unregisteredRaw(), pairingMode: 'code' })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-code')
		for (let attempt = 0; attempt < 6 && client.session.state() !== 'failed'; attempt++) {
			await assert.rejects(() => client.requestPairingCode('628123456789'), isCode('session/rate-limited'))
		}

		assert.equal(client.session.state(), 'failed', 'repeated pairing-code failures exhausted the budget')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('item 230 / HB-1033 add. 3: requestPairingCode drives the channel state machine', async () => {
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag !== 'iq' || !node.attrs?.id) {
				return undefined
			}

			const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
			if (child === 'link_code_companion_reg') {
				return {
					tag: 'iq',
					attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' },
					content: [{ tag: 'link_code_companion_reg', attrs: { stage: 'companion_hello' }, content: [{ tag: 'ref', attrs: {}, content: Buffer.from('ref-test-01', 'utf8') }] }]
				}
			}

			return replyIq(node)
		}
	})
	const client = makeClient(rig, makeStore(), { initialCreds: unregisteredRaw(), reconnect: { enabled: false } })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		const code = await client.requestPairingCode('628123456789', 'ABCD1234')
		assert.equal(code, 'ABCD1234')
		assert.equal(client.session.state(), 'awaiting-code', 'the request switched the channel to code')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}

	const rig2 = await startFakeServer({ script: replyIq })
	const registered = makeClient(rig2, makeStore(), { initialCreds: registeredRaw(), reconnect: { enabled: false } })
	try {
		await registered.connect()
		assert.equal(registered.session.state(), 'registered')
		await assert.rejects(() => registered.requestPairingCode('628123456789'), isCode('session/pairing-not-awaiting'))
	} finally {
		await registered.end().catch(() => {})
		await rig2.close()
	}
})
