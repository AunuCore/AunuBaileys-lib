// fix320-g23.test.mjs — batch 3.0.20 group G23 (run-2728, focus
// messages-recv): receive/retry host-read residue (HB-1004
// addendum 154), one-level local thenable settlement plus
// orphaned host bus emits (HB-676 addendum 80), and receive /
// retry / ack cap residue (HB-982 addendum 76). Fully offline
// against in-process fakes and the fake-server rig.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { createClient } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { generateX25519KeyPair } from '../dist/esm/kernel/session/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { startFakeServer } from './helpers/fake-server.mjs'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'

const settle = (ms = 90) => new Promise((resolve) => setTimeout(resolve, ms))
const pub = (fill) => {
	const bytes = new Uint8Array(33)
	bytes[0] = 5
	bytes.fill(fill, 1)
	return bytes
}
const goodBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
})
const oneLevel = (value) => ({
	then(res) {
		if (typeof res === 'function') {
			res(value)
		}

		return Promise.reject(new Error('level1'))
	}
})
const twoLevel = (value) => ({
	then(res) {
		if (typeof res === 'function') {
			res(value)
		}

		return {
			then(res2) {
				if (typeof res2 === 'function') {
					res2()
				}

				return Promise.reject(new Error('level2'))
			}
		}
	}
})

function baseSignal(opts = {}) {
	const plaintext = buildMessageProto({ text: 'hi' })
	return {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => plaintext,
		decryptFromGroup: async () => plaintext,
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		...(opts.signal ?? {})
	}
}

function basePort(opts = {}) {
	return {
		signal: baseSignal(opts),
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		inject(node) {
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
				handler(node)
			}
		}
	}
}

function makeService(opts = {}) {
	const port = opts.port ?? basePort(opts)
	const bus = opts.bus ?? new TypedBus()
	const ev = { upsert: [], reaction: [], decryptFail: [], retryNotFound: [], receiptFailed: [], escalation: [] }
	if (bus instanceof TypedBus) {
		bus.on('messages.upsert', (event) => ev.upsert.push(event.message))
		bus.on('messages.reaction', (event) => ev.reaction.push(event))
		bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
		bus.on('messages.retry-not-found', (event) => ev.retryNotFound.push(event))
		bus.on('messages.receipt-failed', (event) => ev.receiptFailed.push(event))
		bus.on('messages.decrypt-failure-escalation', (event) => ev.escalation.push(event))
	}

	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		...(opts.store ? { store: opts.store } : {}),
		...(opts.serviceOptions ?? {})
	})
	service.start()
	return { port, bus, ev, service }
}

const encNode = (attrs, type = 'msg', body = new Uint8Array([9, 9, 9]), encAttrs = undefined) => ({
	tag: 'message',
	attrs,
	content: [{ tag: 'enc', attrs: encAttrs ?? { v: '2', type }, content: body }]
})
const beBytes = (value, length) => {
	const buffer = Buffer.alloc(length)
	buffer.writeUIntBE(value, 0, length)
	return new Uint8Array(buffer)
}
const bareRetry = (id, registration = 4242) => ({
	tag: 'receipt',
	attrs: { from: PEER, id, type: 'retry' },
	content: [{ tag: 'registration', attrs: {}, content: beBytes(registration, 4) }]
})
const receiptsSent = (port) => port.sent.filter((node) => node.tag === 'receipt').length

// ---- HB-1004 addendum 154: receive/retry host-read residue ----

test('HB-1004 addendum 154: a throwing pinned-child attrs getter no longer kills the stanza silently', async () => {
	let decrypts = 0
	const evil = makeService({
		signal: {
			decryptFromPeer: async () => {
				decrypts += 1
				return buildMessageProto({ text: 'hi' })
			}
		}
	})
	const evilAttrs = { type: 'msg' }
	Object.defineProperty(evilAttrs, 'v', {
		enumerable: true,
		get() {
			throw new Error('attrs getter boom')
		}
	})
	evil.port.inject(encNode({ from: PEER, id: 'T1' }, 'msg', new Uint8Array([9]), evilAttrs))
	await settle()
	assert.equal(decrypts, 1, 'the enc child survives one unreadable attrs key')
	assert.equal(evil.ev.upsert.length, 1)
	assert.equal(evil.ev.decryptFail.length, 0)
	assert.equal(receiptsSent(evil.port), 1)
	evil.service.dispose()

	let controlDecrypts = 0
	const control = makeService({
		signal: {
			decryptFromPeer: async () => {
				controlDecrypts += 1
				return buildMessageProto({ text: 'hi' })
			}
		}
	})
	control.port.inject(encNode({ from: PEER, id: 'C1' }))
	await settle()
	assert.equal(controlDecrypts, 1)
	assert.equal(control.ev.upsert.length, 1)
	assert.equal(receiptsSent(control.port), 1)
	control.service.dispose()
})

test('HB-1004 addendum 154: the pinned attrs snapshot stops at its examined budget', async () => {
	let getterReads = 0
	const attrs = { type: 'msg', v: '2' }
	for (let i = 0; i < 20000; i++) {
		Object.defineProperty(attrs, `k${i}`, {
			enumerable: true,
			get() {
				getterReads += 1
				return 'x'
			}
		})
	}

	let decrypts = 0
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				decrypts += 1
				return buildMessageProto({ text: 'hi' })
			}
		}
	})
	s.port.inject(encNode({ from: PEER, id: 'T1B' }, 'msg', new Uint8Array([9]), attrs))
	// The receive-queue byte estimator charges attrs
	// synchronously at inject; resetting here isolates the
	// pinned snapshot's own reads, which run on the queue
	// chain behind it.
	getterReads = 0
	await settle()
	assert.equal(decrypts, 1, 'the readable head keys still pin the enc child')
	assert.ok(getterReads <= 8192, `attrs examined budget bounds snapshot getter reads, got ${getterReads}`)
	s.service.dispose()
})

test('HB-1004 addendum 154: a throwing messageSecret getter answers not-in-store without burning the retry cap', async () => {
	const evilRecord = { id: 'M1', chatId: PEER, from: SELF, fromMe: true, content: { text: 'keluar' }, timestamp: 1 }
	Object.defineProperty(evilRecord, 'messageSecret', {
		enumerable: true,
		get() {
			throw new Error('secret getter boom')
		}
	})
	let current = evilRecord
	const store = { get: async () => current, getInbound: async () => undefined, upsert: async () => {} }
	const s = makeService({ store })
	for (let i = 0; i < 6; i++) {
		s.port.inject(bareRetry('M1'))
		await settle(60)
	}

	assert.equal(s.port.sent.length, 0, 'no frame leaves for an unreadable record')
	assert.deepEqual(
		s.ev.retryNotFound.map((event) => event.reason),
		['not-in-store', 'not-in-store', 'not-in-store', 'not-in-store', 'not-in-store', 'not-in-store'],
		'every receipt is answered before any cap charge, never retry-limit'
	)

	// The cap is intact: once the store answers a readable
	// record, the same id re-sends.
	current = { id: 'M1', chatId: PEER, from: SELF, fromMe: true, content: { text: 'keluar' }, timestamp: 1 }
	s.port.inject(bareRetry('M1'))
	await settle()
	assert.equal(s.port.sent.length, 1, 'the recovered record re-sends on the unburned cap')
	s.service.dispose()
})

test('HB-1004 addendum 154: a fromMe flip after validation cannot answer not-in-store over an outbound record', async () => {
	let reads = 0
	const record = { id: 'M1', chatId: PEER, from: SELF, content: { text: 'keluar' }, timestamp: 1 }
	Object.defineProperty(record, 'fromMe', {
		enumerable: true,
		get() {
			reads += 1
			return reads === 1
		}
	})
	const store = { get: async () => record, getInbound: async () => undefined, upsert: async () => {} }
	const s = makeService({ store })
	s.port.inject(bareRetry('M1'))
	await settle()
	// Each store lookup snapshots its own read; the flip
	// between validation and the re-send gate inside one
	// lookup is what the snapshot closes — the first lookup
	// pinned fromMe true, so the gate answers from the
	// outbound record instead of not-in-store.
	assert.ok(reads >= 1)
	assert.equal(s.port.sent.length, 1, 'the pinned outbound record re-sends')
	assert.deepEqual(s.ev.retryNotFound, [])
	s.service.dispose()
})

test('HB-1004 addendum 154: service-map emits use the bound snapshot, so a throwing emit getter cannot swallow reaction and hook', async () => {
	const reactionSignal = {
		decryptFromGroup: async () => buildMessageProto({ reaction: { key: { chat: GROUP, id: 'M1', participant: PEER }, text: 'ok' } })
	}
	const evil = makeService({ signal: reactionSignal })
	let evilHook = 0
	evil.service.onContent = () => {
		evilHook += 1
	}

	Object.defineProperty(evil.bus, 'emit', {
		configurable: true,
		get() {
			throw new Error('emit getter boom')
		}
	})
	evil.port.inject(encNode({ from: GROUP, participant: PEER, id: 'R1' }, 'skmsg', new Uint8Array([2])))
	await settle()
	assert.equal(evil.ev.upsert.length, 1)
	assert.equal(evil.ev.reaction.length, 1, 'the reaction announce survives the emit getter')
	assert.equal(evilHook, 1, 'the content hook still runs behind the announce')
	assert.equal(receiptsSent(evil.port), 1)
	evil.service.dispose()

	const control = makeService({ signal: reactionSignal })
	let controlHook = 0
	control.service.onContent = () => {
		controlHook += 1
	}

	control.port.inject(encNode({ from: GROUP, participant: PEER, id: 'R1' }, 'skmsg', new Uint8Array([2])))
	await settle()
	assert.equal(control.ev.reaction.length, 1)
	assert.equal(controlHook, 1)
	control.service.dispose()
})

// ---- HB-676 addendum 80: recursive settlement, settled emits ----

test('HB-676 addendum 80: a two-level thenable from onContent orphans nothing', async () => {
	const s = makeService()
	s.service.onContent = () => twoLevel(undefined)
	const before = unhandled
	s.port.inject(encNode({ from: PEER, id: 'T4' }))
	await settle(160)
	assert.equal(s.ev.upsert.length, 1)
	assert.equal(unhandled - before, 0, 'the innermost returned rejection is settled')
	s.service.dispose()

	const one = makeService()
	one.service.onContent = () => oneLevel(undefined)
	const beforeOne = unhandled
	one.port.inject(encNode({ from: PEER, id: 'C4' }))
	await settle(160)
	assert.equal(unhandled - beforeOne, 0)
	one.service.dispose()

	const native = makeService()
	native.service.onContent = async () => {
		throw new Error('native reject')
	}

	const beforeNative = unhandled
	native.port.inject(encNode({ from: PEER, id: 'C5' }))
	await settle(160)
	assert.equal(unhandled - beforeNative, 0)
	native.service.dispose()
})

test('HB-676 addendum 80: a two-level thenable from the receipt handoff orphans nothing', async () => {
	const port = basePort()
	port.sendNode = function (node) {
		this.sent.push(node)
		return twoLevel(undefined)
	}

	const s = makeService({ port })
	const before = unhandled
	s.port.inject(encNode({ from: PEER, id: 'T5' }))
	await settle(160)
	assert.equal(s.ev.upsert.length, 1)
	assert.equal(receiptsSent(port), 1)
	assert.equal(unhandled - before, 0)
	s.service.dispose()

	const onePort = basePort()
	onePort.sendNode = function (node) {
		this.sent.push(node)
		return oneLevel(undefined)
	}

	const one = makeService({ port: onePort })
	const beforeOne = unhandled
	one.port.inject(encNode({ from: PEER, id: 'C6' }))
	await settle(160)
	assert.equal(receiptsSent(onePort), 1)
	assert.equal(unhandled - beforeOne, 0)
	one.service.dispose()
})

test('HB-676 addendum 80: an async host bus emit orphans nothing on either event map', async () => {
	const hostBus = {
		on() {
			return () => {}
		},
		async emit() {
			throw new Error('async emit boom')
		}
	}
	const s = makeService({ bus: hostBus })
	const before = unhandled
	s.port.inject({ tag: 'message', attrs: { from: ' ', id: 'T6' }, content: [] })
	await settle(160)
	assert.equal(unhandled - before, 0, 'the messages-map emit result is settled')

	let hook = 0
	s.service.onContent = () => {
		hook += 1
	}

	s.port.inject(encNode({ from: PEER, id: 'T6B' }))
	await settle(160)
	assert.equal(hook, 1, 'the pipeline completes behind the failing host emit')
	assert.equal(unhandled - before, 0)
	s.service.dispose()

	const bus = new TypedBus()
	bus.on('messages.decrypt-failure', async () => {
		throw new Error('listener boom')
	})

	const control = makeService({ bus })
	const beforeControl = unhandled
	control.port.inject({ tag: 'message', attrs: { from: ' ', id: 'C7' }, content: [] })
	await settle(160)
	assert.equal(unhandled - beforeControl, 0)
	assert.equal(bus.listenerErrorCount, 1)
	control.service.dispose()
})

// ---- HB-982 addendum 76: base-key cap, pre-key budget, ack cap ----

async function baseKeyCase(baseKey) {
	let resets = 0
	const s = makeService({
		signal: {
			// HB-1045 fixture amendment: the session lives
			// in the canonical per-device slot only — the
			// candidate-aware snapshot also asks the legacy
			// bare slot, which holds no session here.
			peerSessionInfo: async (peerId) => (peerId === '628222.0' ? { registrationId: 99, baseKey } : undefined),
			resetPeer: async () => {
				resets += 1
			}
		}
	})
	await s.service.send(PEER, { text: 'keluar' }, { messageId: 'M1' })
	for (let i = 0; i < 6; i++) {
		s.port.inject(bareRetry('M1', 99))
		await settle(60)
	}

	const result = { resets, reasons: s.ev.retryNotFound.map((event) => event.reason) }
	s.service.dispose()
	return result
}

test('HB-982 addendum 76: an overlong peer base key is no session evidence and is never retained', async () => {
	const huge = await baseKeyCase('A'.repeat(2000000))
	assert.equal(huge.resets, 0, 'the capped-out base key arms no stale-session reset')
	assert.deepEqual(huge.reasons, ['retry-limit'], 'the retry loop itself still runs to its cap')

	const short = await baseKeyCase('A'.repeat(64))
	assert.equal(short.resets, 1, 'an honest-length base key still proves the stuck session')
	assert.deepEqual(short.reasons, ['retry-limit'])
})

async function preKeysCase(count) {
	let examined = 0
	const preKeys = []
	for (let i = 0; i < count; i++) {
		const candidate = { keyId: 0 }
		Object.defineProperty(candidate, 'keyPair', {
			enumerable: true,
			get() {
				examined += 1
				return { publicKey: pub(3) }
			}
		})
		preKeys.push(candidate)
	}

	preKeys.push({ keyId: 2, keyPair: { publicKey: pub(10) } })
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				throw new SignalError('decrypt-failed', 'nope')
			},
			ownPreKeyBundle: async () => ({
				signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
				preKeys
			})
		}
	})
	for (let i = 0; i < 3; i++) {
		s.port.inject(encNode({ from: PEER, id: `F${i}` }))
		await settle(60)
	}

	const retryReceipt = s.port.sent.find((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')
	const result = {
		examined,
		escalations: s.ev.escalation.length,
		retryReceipts: s.port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry').length,
		receiptTags: Array.isArray(retryReceipt?.content) ? retryReceipt.content.map((child) => child.tag) : []
	}
	s.service.dispose()
	return result
}

test('HB-982 addendum 76: the recovery pre-key walk stops at its examined budget', async () => {
	const huge = await preKeysCase(200000)
	// fix1758 amendment: three failures now build three bundles
	// (below-threshold receipts included), each walk still
	// bounded by the 256 examined budget — 768 total reads.
	assert.ok(huge.examined <= 768, `examined budget bounds candidate reads per build, got ${huge.examined}`)
	assert.equal(huge.escalations, 1)
	assert.equal(huge.retryReceipts, 0, 'no bundle is built from beyond the budget')

	const control = await preKeysCase(10)
	assert.ok(control.examined <= 256)
	assert.equal(control.escalations, 1)
	// fix1758 amendment: one receipt per lost message.
	assert.equal(control.retryReceipts, 3, 'a valid candidate inside the budget still builds the recovery receipts (fix1758)')
	assert.ok(control.receiptTags.includes('keys'), 'the recovery receipt carries the keys bundle')
})

test('HB-982 addendum 76: the core ack refuses overlong ids and addresses instead of echoing them', async () => {
	const replyIq = (node, content = []) => ({ tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content })
	const rig = await startFakeServer({
		script: (node) => {
			if (node.tag !== 'iq' || !node.attrs?.id) {
				return undefined
			}

			const child = Array.isArray(node.content) ? node.content[0]?.tag : undefined
			if (child === 'digest') {
				return replyIq(node, [{ tag: 'digest', attrs: {}, content: Buffer.alloc(32, 7) }])
			}

			if (child === 'count') {
				return replyIq(node, [{ tag: 'count', attrs: { value: '50' } }])
			}

			return replyIq(node)
		}
	})
	const identity = generateX25519KeyPair()
	const noise = generateX25519KeyPair()
	const client = createClient({
		url: rig.url,
		certRootPublicKey: rig.rootPublicKey,
		certRootSerial: 0,
		initialCreds: {
			identityKey: { public: identity.publicKey, private: identity.privateKey },
			noiseKey: { public: noise.publicKey, private: noise.privateKey },
			registrationId: 4242,
			me: { id: '6212345@s.whatsapp.net', name: 'Rig User' }
		},
		keepAliveIntervalMs: 60000,
		reconnect: { enabled: false }
	})
	try {
		await client.connect()
		const push = async (node) => {
			const deadline = Date.now() + 5000
			for (;;) {
				try {
					rig.connections.at(-1).sendNode(node)
					return
				} catch (error) {
					if (Date.now() > deadline) {
						throw error
					}

					await new Promise((resolve) => setTimeout(resolve, 20))
				}
			}
		}

		await push({
			tag: 'message',
			attrs: { id: 'X'.repeat(5000), from: `${'9'.repeat(5000)}@g.us`, participant: '628888@s.whatsapp.net', type: 'text' },
			content: []
		})
		await push({ tag: 'message', attrs: { id: 'MSG1', from: '628999@s.whatsapp.net', type: 'text' }, content: [] })
		await push({
			tag: 'message',
			attrs: { id: 'MSG2', from: '120363001@g.us', participant: `${'8'.repeat(5000)}@s.whatsapp.net`, type: 'text' },
			content: []
		})
		const deadline = Date.now() + 6000
		while (rig.receivedNodes.filter((node) => node.tag === 'ack').length < 2) {
			if (Date.now() > deadline) {
				throw new Error('timed out waiting for two acks')
			}

			await new Promise((resolve) => setTimeout(resolve, 5))
		}

		await settle(200)
		const acks = rig.receivedNodes.filter((node) => node.tag === 'ack')
		assert.equal(acks.length, 2, 'the overlong stanza draws no ack at all')
		assert.equal(acks[0]?.attrs?.id, 'MSG1')
		assert.equal(acks[0]?.attrs?.to, '628999@s.whatsapp.net')
		assert.equal(acks[1]?.attrs?.id, 'MSG2')
		assert.equal(acks[1]?.attrs?.to, '120363001@g.us')
		assert.equal(acks[1]?.attrs?.participant, undefined, 'the overlong participant echo is omitted, not echoed')
		for (const ack of acks) {
			for (const value of Object.values(ack.attrs ?? {})) {
				assert.ok(value.length <= 1024, 'every ack attribute stays within the cap')
			}
		}
	} finally {
		await client.end().catch(() => {})
		await rig.close()
	}
})
