// fix324-client-session.test.mjs — batch 3.0.24 items 48, 49,
// 78, 79, 86, 143 (HB-898 addendum 3, HB-1035 addenda 23/24,
// HB-525 addendum 3, HB-891 addendum 6, HB-1053 addendum 1).
//
// Session-lifecycle verdicts: the open gate waits for handshake
// validation, ack timers die with their session and respect a
// known decline, failed attempts settle pending queries, a
// query's send failure outranks the poison close, and a 515
// restart-required close spends no attempt budget.

import assert from 'node:assert/strict'
import test, { after } from 'node:test'

import { createClient } from '../dist/esm/client/index.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	NoiseResponder,
	STREAM_HEADER,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
	xeddsaSign
} from '../dist/esm/kernel/session/index.js'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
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

// In-process transport rig (the client.test.mjs pattern): the
// server side is the real NoiseResponder; scripted hooks drive
// the lifecycle edges these tests pin.
const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({ serial: 1, notAfter: 4_102_444_800, key: intermediatePair.publicKey, issuerSerial: 0 })
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({ serial: 2, notAfter: 4_102_444_800, key: serverIdentity.publicKey })
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
}

const makeRig = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	return {
		rootPair,
		serverIdentity,
		certChain: buildChain(rootPair, serverIdentity),
		transports: [],
		onFinish: undefined,
		script: (node) => {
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
	}
}

class FakeTransport {
	constructor(rig) {
		this.rig = rig
		this._state = 'idle'
		this.dataHandlers = new Set()
		this.closeHandlers = new Set()
		this.errorHandlers = new Set()
		this.responder = new NoiseResponder({ identity: rig.serverIdentity, prologue: STREAM_HEADER, certChain: rig.certChain })
		this.reassembler = new FrameReassembler()
		this.cipher = undefined
		this.introChecked = false
		this.helloDone = false
		this.receivedPlain = []
		this.failSendSyncClose = false
		rig.transports.push(this)
	}

	get state() {
		return this._state
	}

	async connect() {
		this._state = 'open'
	}

	send(data) {
		if (this.failSendSyncClose) {
			throw new Error('write boom')
		}

		if (this._state !== 'open') {
			throw new Error(`fake transport cannot send while ${this._state}`)
		}

		let chunk = data
		if (!this.introChecked) {
			this.introChecked = true
			chunk = chunk.subarray(STREAM_HEADER.length)
		}

		for (const frame of this.reassembler.push(chunk)) {
			if (!this.cipher) {
				if (!this.helloDone) {
					this.helloDone = true
					this.deliver(frameMessage(this.responder.acceptClientHello(frame)))
					continue
				}

				const finish = this.responder.acceptClientFinish(frame)
				this.cipher = this.responder.transport()
				if (payloadIsLogin(finish.clientPayload)) {
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(SUCCESS_STANZA))))
				}

				this.rig.onFinish?.(this)
				continue
			}

			const node = decodeNode(this.cipher.decrypt(frame))
			this.receivedPlain.push(node)
			const reply = this.rig.script(node)
			if (reply) {
				this.deliver(frameMessage(this.cipher.encrypt(encodeNode(reply))))
			}
		}
	}

	deliver(bytes) {
		queueMicrotask(() => {
			for (const handler of [...this.dataHandlers]) {
				handler(bytes)
			}
		})
	}

	sendNode(node) {
		this.deliver(frameMessage(this.cipher.encrypt(encodeNode(node))))
	}

	async close() {
		if (this._state === 'closed') {
			return
		}

		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler({ code: 1000, reason: 'closed', unexpected: false })
		}
	}

	drop() {
		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler({ code: 1006, reason: 'gone', unexpected: true })
		}
	}

	dispose() {
		this._state = 'closed'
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

const makeStore = () => {
	const store = {
		saved: undefined,
		failSaves: false,
		gate: undefined,
		saveCount: 0,
		load: async () => store.saved,
		save: async (creds) => {
			store.saveCount += 1
			if (store.gate) {
				await store.gate
			}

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
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		credsStore: store,
		transportFactory: () => new FakeTransport(rig),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { backoff: { baseMs: 10, factor: 1, maxMs: 10 } },
		...extra
	})

test('HB-898 add. 3 + HB-525 add. 3: the session gate stays shut during the recovered-registration save, and its failure settles work promptly', async () => {
	const rig = makeRig()
	const store = makeStore()
	const client = makeClient(rig, store, { initialCreds: unregisteredRaw() })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'awaiting-scan')
		store.failSaves = true
		await assert.rejects(
			() => client.completePairing(registeredRaw()),
			(err) => err.code === 'session/creds-save-failed'
		)
		// Reconnect: the promotion save is gated; while it is
		// in flight the session must not accept work.
		let releaseGate
		store.gate = new Promise((resolve) => {
			releaseGate = resolve
		})
		store.failSaves = false
		const savesBefore = store.saveCount
		rig.transports.at(-1).drop()
		await waitFor(() => store.saveCount > savesBefore, 'the promotion save is in flight')
		assert.equal(client.session.state(), 'handshake')
		assert.throws(
			() => client.session.sendNode({ tag: 'iq', attrs: { id: 'probe', type: 'get', to: '@s.whatsapp.net' } }),
			(err) => err.code === 'session/not-open'
		)
		const queryStarted = Date.now()
		await assert.rejects(
			() => client.session.query({ tag: 'iq', attrs: { type: 'get', to: '@s.whatsapp.net' } }),
			(err) => err.code === 'session/not-open'
		)
		assert.ok(Date.now() - queryStarted < 1000, 'the query settles at once, never at its own timeout')
		releaseGate()
		store.gate = undefined
		await waitFor(() => client.session.state() === 'registered', 'the session registers after the save lands')
		assert.ok(store.saved?.me, 'the recovered registration is persisted')
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-1035 add. 23: an ack bound timer armed by a failed attempt never acks into the successor session', async () => {
	const rig = makeRig()
	const store = makeStore()
	const client = makeClient(rig, store, { initialCreds: unregisteredRaw() })
	let routedAt = 0
	try {
		await client.connect()
		store.failSaves = true
		await assert.rejects(() => client.completePairing(registeredRaw()), (err) => err.code === 'session/creds-save-failed')
		client.session.onNode('message', (node) => {
			if (node.attrs?.id === 'M-CROSS') {
				routedAt = Date.now()
				return new Promise(() => {})
			}
		})
		// Attempt B: the stanza routes during the handshake
		// (arming the ack bound), then the promotion save
		// fails and the attempt is cleaned up.
		rig.onFinish = (transport) => {
			if (rig.transports.length === 2) {
				transport.sendNode({ tag: 'message', attrs: { id: 'M-CROSS', from: '6212345@s.whatsapp.net', type: 'chat' }, content: [] })
			}
		}
		rig.transports.at(-1).drop()
		await waitFor(() => routedAt > 0, 'the stanza routed on attempt B')
		await waitFor(() => rig.transports.length >= 3, 'attempt C starts')
		store.failSaves = false
		await waitFor(() => client.session.state() === 'registered', 'attempt C registers')
		// Wait past the 5 s ack settle bound armed on attempt B.
		const remaining = routedAt + 5600 - Date.now()
		if (remaining > 0) {
			await sleep(remaining)
		}

		const ackOnSuccessor = rig.transports
			.slice(2)
			.some((transport) => transport.receivedPlain.some((node) => node.tag === 'ack' && node.attrs?.id === 'M-CROSS'))
		assert.equal(ackOnSuccessor, false, 'no ack for the dead session stanza lands on the successor session')
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-891 add. 6: a query whose send fails settles send-failed even when the poison close lands synchronously', async () => {
	const rig = makeRig()
	const store = makeStore()
	const client = makeClient(rig, store, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// This transport style answers close() synchronously:
		// the poison's failure close runs the close path (and
		// its pending-query rejection) inside sendNode's throw.
		rig.transports.at(-1).failSendSyncClose = true
		await assert.rejects(
			() => client.session.query({ tag: 'iq', attrs: { type: 'get', to: '@s.whatsapp.net', xmlns: 'probe' } }),
			(err) => err.code === 'session/send-failed'
		)
	} finally {
		await client.end().catch(() => {})
	}
})

test('HB-1035 add. 24: the ack settle bound respects a decline already known synchronously', async () => {
	const rig = await startFakeServer({
		script: (node) => {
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
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredRaw(),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		client.session.onNode('message', (node) => {
			if (node.attrs?.id === 'M-DECLINED') {
				throw new Error('handler boom')
			}
		})
		client.session.onNode('message', (node) => {
			if (node.attrs?.id === 'M-DECLINED' || node.attrs?.id === 'M-HANG') {
				return new Promise(() => {})
			}
		})
		const push = async (id) => {
			const deadline = Date.now() + 5000
			for (;;) {
				try {
					rig.connections.at(-1).sendNode({ tag: 'message', attrs: { id, from: '6212345@s.whatsapp.net', type: 'chat' }, content: [] })
					return
				} catch (err) {
					if (Date.now() > deadline) {
						throw err
					}

					await sleep(20)
				}
			}
		}
		await push('M-DECLINED')
		await push('M-HANG')
		// Past the 5 s settle bound: the hanging-only stanza
		// acks as a transport receipt; the declined one must not.
		await sleep(5800)
		assert.equal(
			rig.receivedNodes.some((node) => node.tag === 'ack' && node.attrs?.id === 'M-HANG'),
			true,
			'the bound still acks a stanza no handler declined'
		)
		assert.equal(
			rig.receivedNodes.some((node) => node.tag === 'ack' && node.attrs?.id === 'M-DECLINED'),
			false,
			'the bound does not ack a stanza a handler already declined'
		)
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})

test('HB-1053 add. 1: stream:error 515 restarts reconnect without spending the attempt budget', async () => {
	const rig = await startFakeServer({
		script: (node) => {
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
	})
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: registeredRaw(),
		fetchLatestVersion: async () => [2, 3000, 1056665813],
		reconnect: { backoff: { baseMs: 10, factor: 1, maxMs: 10 } }
	})
	try {
		await client.connect()
		assert.equal(client.session.state(), 'registered')
		// Six restart cycles: a charged transport-lost would
		// spend the 5-attempt budget and land in failed.
		for (let cycle = 0; cycle < 6; cycle++) {
			const connectionsBefore = rig.connections.length
			const deadline = Date.now() + 5000
			for (;;) {
				try {
					rig.connections.at(-1).sendNode({
						tag: 'stream:error',
						attrs: { code: '515' },
						content: [{ tag: 'restart-required', attrs: {} }]
					})
					break
				} catch (err) {
					if (Date.now() > deadline) {
						throw err
					}

					await sleep(20)
				}
			}
			await waitFor(
				() => rig.connections.length > connectionsBefore && client.session.state() === 'registered',
				`restart cycle ${cycle + 1} re-registers`
			)
		}

		assert.equal(client.session.state(), 'registered')
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
