// Fix 3.0.26 batch B1-messages — send-path regressions:
// HB-676 add. 148/149 (items 1, 2), HB-981 add. 6 (item 7),
// HB-1043 add. 31 (item 8), HB-1056 add. 3 (item 9),
// HB-704 add. 4 (item 10), HB-636 add. 49 (item 40),
// HB-932 add. 2 (item 164), HB-858 add. 19 (item 165),
// HB-746 add. 4 / HB-955 add. 2 (items 162, 163),
// D-2946-A (item 173). Fully offline against fake ports.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError, SignalError, TransportError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_D1 = '628222:1@s.whatsapp.net'
const PEER2 = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (pred, label) => {
	for (let i = 0; i < 600; i++) {
		if (pred()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}
const deferred = () => {
	let resolve
	let reject
	const promise = new Promise((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}
const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const goodBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
})

const makeService = (opts = {}) => {
	const ev = { upserts: [], decryptFail: [], receiptFail: [], sendRejected: [], deadLetters: [], distributionFailed: [], fanoutFailed: [] }
	const signal = {
		encryptForPeer: async (_peerId, protoBytes) => ({ kind: 'msg', body: new Uint8Array(protoBytes) }),
		encryptForGroup: async (_groupId, protoBytes) => new Uint8Array(protoBytes),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		loadGroupSenderKeyHolders: async () => undefined,
		saveGroupSenderKeyHolders: async () => {},
		...(opts.signal ?? {})
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
		sendNodeTracked: opts.sendNodeTracked ?? (async (node) => {
			port.sent.push(node)
		}),
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		inject(node) {
			const results = []
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
				results.push(handler(node))
			}

			return results
		}
	}
	if (opts.query !== undefined) {
		port.query = opts.query
	}

	if (opts.port !== undefined) {
		Object.assign(port, opts.port)
	}

	const bus = new TypedBus()
	bus.on('messages.upsert', (event) => ev.upserts.push(event.message))
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.receipt-failed', (event) => ev.receiptFail.push(event))
	bus.on('messages.send-rejected', (event) => ev.sendRejected.push(event))
	bus.on('messages.dead-letter', (event) => ev.deadLetters.push(event.entry))
	bus.on('messages.distribution-failed', (event) => ev.distributionFailed.push(event))
	bus.on('messages.fanout-failed', (event) => ev.fanoutFailed.push(event))
	const store = opts.store ?? new MemoryMessageStore()
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store,
		...(opts.serviceOptions ?? {})
	})
	service.start()
	return { port, ev, service, signal, bus, store }
}

const messageFrames = (port) => port.sent.filter((node) => node.tag === 'message')
const encAttrsOf = (frame) => {
	const walk = (node) => {
		if (node === null || typeof node !== 'object') {
			return undefined
		}

		if (node.tag === 'enc') {
			return node.attrs
		}

		if (Array.isArray(node.content)) {
			for (const child of node.content) {
				const found = walk(child)
				if (found !== undefined) {
					return found
				}
			}
		}

		return undefined
	}
	return walk(frame)
}

test('HB-676 add. 148 (item 1): a lock hold-expiry carries mayStillDeliver', async () => {
	const gate = deferred()
	let encryptCalls = 0
	const s = makeService({
		serviceOptions: { lockTimeoutMs: 60 },
		signal: {
			encryptForPeer: async (_peerId, protoBytes) => {
				encryptCalls += 1
				if (encryptCalls === 1) {
					await gate.promise
				}

				return { kind: 'msg', body: new Uint8Array(protoBytes) }
			}
		}
	})
	try {
		const sending = s.service.send(PEER, { text: 'held' }, { messageId: 'B1-1' })
		const err = await sending.then(
			() => undefined,
			(e) => e
		)
		assert.ok(err !== undefined, 'the held send fails at the hold bound')
		assert.equal(err.code, 'messages/lock-timeout')
		assert.equal(err.context?.lockHeld, true)
		assert.equal(err.context?.mayStillDeliver, true, 'the hold-expiry verdict admits the frame may still deliver')
	} finally {
		gate.resolve()
		s.service.dispose()
	}
})

test('HB-676 add. 149 (item 2): a handoff-bound failure carries mayStillDeliver into the dead letter', async () => {
	const s = makeService({
		serviceOptions: { lockTimeoutMs: 30 },
		sendNodeTracked: () => new Promise(() => {})
	})
	try {
		// The caller meets the lock hold verdict first; the
		// orphaned operation runs on into the handoff bound,
		// and its dead letter is the bound verdict's record.
		await s.service.send(PEER, { text: 'stuck handoff' }, { messageId: 'B1-2' }).then(
			() => undefined,
			() => undefined
		)
		await waitFor(() => s.ev.deadLetters.length === 1, 'the bound verdict dead-letters')
		assert.equal(s.ev.deadLetters[0].errorCode, 'transport/send-failed')
		assert.equal(s.ev.deadLetters[0].mayStillDeliver, true, 'the dead letter inherits the marker')
	} finally {
		s.service.dispose()
	}
})

test('HB-981 add. 6 (item 7): a multi-device status encrypt holds its lock past the abandon horizon', async () => {
	const gate = deferred()
	let encryptCalls = 0
	const s = makeService({
		serviceOptions: { lockTimeoutMs: 100 },
		signal: {
			encryptForPeer: async (_peerId, protoBytes) => {
				encryptCalls += 1
				if (encryptCalls === 1) {
					await gate.promise
				}

				return { kind: 'msg', body: new Uint8Array(protoBytes) }
			}
		}
	})
	try {
		const first = s.service.send('status@broadcast', { text: 'first' }, { messageId: 'B1-7A', statusAudience: [PEER, PEER2] }).then(
			() => 'sent',
			(e) => e.code
		)
		await waitFor(() => encryptCalls >= 1, 'first status encrypt in flight')
		// Past the abandon horizon (100ms x 10) while the
		// first encrypt is still gated: without the fan-out
		// note the lock is abandoned here and the second
		// send takes it, framing ahead of the first.
		await sleep(1_150)
		const second = await s.service.send('status@broadcast', { text: 'second' }, { messageId: 'B1-7B', statusAudience: [PEER] }).then(
			() => 'sent',
			(e) => e.code
		)
		assert.equal(second, 'messages/lock-timeout', 'the second status send still waits on the held lock')
		assert.equal(messageFrames(s.port).length, 0, 'no status frame left out of order')
		gate.resolve()
		assert.equal(await first, 'messages/lock-timeout', 'the first caller met the hold verdict while its operation ran on')
		await waitFor(() => messageFrames(s.port).length === 1, 'the first status frame leaves')
		assert.equal(messageFrames(s.port)[0].attrs.id, 'B1-7A')
	} finally {
		gate.resolve()
		s.service.dispose()
	}
})

test('HB-1043 add. 31 (item 8): disposal settles a stuck handoff with the flushed disposed verdict', async () => {
	const s = makeService({
		serviceOptions: { lockTimeoutMs: 5_000 },
		sendNodeTracked: () => new Promise(() => {})
	})
	try {
		const sending = s.service.send(PEER, { text: 'dispose me' }, { messageId: 'B1-8' })
		await sleep(50)
		s.service.dispose()
		const err = await Promise.race([
			sending.then(
				() => undefined,
				(e) => e
			),
			sleep(2_000).then(() => 'hung')
		])
		assert.notEqual(err, 'hung', 'the handoff settles at disposal, not at the 50s bound')
		assert.equal(err.code, 'messages/disposed')
		assert.equal(err.context?.flushed, true)
		assert.equal(err.context?.mayStillDeliver, true)
	} finally {
		s.service.dispose()
	}
})

test('HB-1056 add. 3 (item 9): a transient bundle-fetch failure stays retryable, never a permanent no-session', async () => {
	let encryptCalls = 0
	const s = makeService({
		query: async () => {
			throw new TransportError('query-failed', 'the iq transport dropped')
		},
		signal: {
			encryptForPeer: async () => {
				encryptCalls += 1
				throw new SignalError('no-session', 'no session for peer')
			}
		}
	})
	try {
		const err = await s.service.send(PEER, { text: 'needs session' }, { messageId: 'B1-9' }).then(
			() => undefined,
			(e) => e
		)
		assert.ok(err !== undefined)
		assert.equal(err.code, 'transport/bundle-fetch-failed', 'the transient fetch class survives to the verdict')
		assert.ok(encryptCalls > 1, 'the send retried instead of dead-lettering on the first attempt')
		assert.equal(s.ev.deadLetters.length, 1)
		assert.equal(s.ev.deadLetters[0].errorCode, 'transport/bundle-fetch-failed')
	} finally {
		s.service.dispose()
	}
})

test('HB-704 add. 4 (item 10): corruption after a fresh establish fails fast as permanent no-session', async () => {
	let encryptCalls = 0
	const s = makeService({
		query: async (node) => ({
			tag: 'iq',
			attrs: { id: node.attrs.id ?? 'q1', type: 'result' },
			content: [
				{
					tag: 'list',
					attrs: {},
					content: [
						{
							tag: 'user',
							attrs: { jid: PEER },
							content: [
								{ tag: 'registration', attrs: {}, content: new Uint8Array([0, 0, 16, 146]) },
								{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
								{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(7) },
								{
									tag: 'skey',
									attrs: {},
									content: [
										{ tag: 'id', attrs: {}, content: new Uint8Array([0, 0, 1]) },
										{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(8) },
										{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) }
									]
								},
								{
									tag: 'key',
									attrs: {},
									content: [
										{ tag: 'id', attrs: {}, content: new Uint8Array([0, 0, 2]) },
										{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(10) }
									]
								}
							]
						}
					]
				}
			]
		}),
		signal: {
			encryptForPeer: async () => {
				encryptCalls += 1
				if (encryptCalls === 1) {
					throw new SignalError('no-session', 'no session yet')
				}

				throw new SignalError('corrupt-session', 'the stored session is corrupt')
			}
		}
	})
	try {
		const err = await s.service.send(PEER, { text: 'corrupt after establish' }, { messageId: 'B1-10' }).then(
			() => undefined,
			(e) => e
		)
		assert.ok(err !== undefined)
		assert.equal(err.code, 'messages/no-session', 'post-establish corruption is the permanent verdict')
		// 3.0.28 candidate walk (.0 + legacy .1) × two
		// walks (pre/post establish) = 4 bounded calls —
		// still no retry loop over a corrupt fresh session.
		assert.equal(encryptCalls, 4, 'two bounded walks, one establish, one refusal — no retry loop over a corrupt fresh session')
	} finally {
		s.service.dispose()
	}
})

test('HB-636 add. 49 (item 40): the candidate walk continues past a generic first-candidate failure', async () => {
	const s = makeService({
		signal: {
			encryptForPeer: async (peerId, protoBytes) => {
				if (peerId === '628222.0') {
					throw new SignalError('no-session', 'the canonical slot has no session')
				}

				if (peerId === '999222.0') {
					throw new KernelError('signal/transport-flake', 'a generic provider failure on the LID slot')
				}

				return { kind: 'msg', body: new Uint8Array(protoBytes) }
			}
		}
	})
	try {
		s.port.identity.link(PEER, '999222@lid')
		const stored = await s.service.send(PEER, { text: 'walk on' }, { messageId: 'B1-40' })
		assert.equal(stored.id, 'B1-40', 'the legacy candidate carries the send past the generic LID failure')
		assert.equal(messageFrames(s.port).length, 1)
		assert.equal(s.ev.deadLetters.length, 0)
	} finally {
		s.service.dispose()
	}
})

test('HB-932 add. 2 (item 164): a device-suffixed group address is refused as caller input', async () => {
	let groupEncryptCalls = 0
	const s = makeService({
		signal: {
			encryptForGroup: async (_groupId, protoBytes) => {
				groupEncryptCalls += 1
				return new Uint8Array(protoBytes)
			}
		}
	})
	try {
		const err = await s.service.send('120363001:5@g.us', { text: 'bad group' }, { messageId: 'B1-164' }).then(
			() => undefined,
			(e) => e
		)
		assert.ok(err !== undefined)
		assert.equal(err.code, 'messages/invalid-target')
		assert.equal(groupEncryptCalls, 0, 'the malformed group address never reaches the engine')
	} finally {
		s.service.dispose()
	}
})

test('HB-932 add. 2 (item 164): a deterministic invalid-group-id verdict is permanent', async () => {
	let groupEncryptCalls = 0
	const s = makeService({
		signal: {
			encryptForGroup: async () => {
				groupEncryptCalls += 1
				throw new SignalError('invalid-group-id', 'the group id is malformed')
			}
		}
	})
	try {
		const err = await s.service.send(GROUP, { text: 'bad id' }, { messageId: 'B1-164B', groupMembers: [PEER] }).then(
			() => undefined,
			(e) => e
		)
		assert.ok(err !== undefined)
		assert.equal(err.code, 'signal/invalid-group-id')
		assert.equal(groupEncryptCalls, 1, 'a deterministic address verdict is never retried')
	} finally {
		s.service.dispose()
	}
})

test('HB-858 add. 19 (item 165): an out-of-range device suffix is refused as caller input', async () => {
	let encryptCalls = 0
	const s = makeService({
		signal: {
			encryptForPeer: async (_peerId, protoBytes) => {
				encryptCalls += 1
				return { kind: 'msg', body: new Uint8Array(protoBytes) }
			}
		}
	})
	try {
		const err = await s.service.send('628222:300@s.whatsapp.net', { text: 'bad device' }, { messageId: 'B1-165' }).then(
			() => undefined,
			(e) => e
		)
		assert.ok(err !== undefined)
		assert.equal(err.code, 'messages/invalid-target')
		assert.equal(encryptCalls, 0)
	} finally {
		s.service.dispose()
	}
})

test('HB-746 add. 4 / HB-955 add. 2 (items 162, 163): leading zeros canonicalise to one session slot', async () => {
	const peerIds = []
	const s = makeService({
		signal: {
			encryptForPeer: async (peerId, protoBytes) => {
				peerIds.push(peerId)
				return { kind: 'msg', body: new Uint8Array(protoBytes) }
			}
		}
	})
	try {
		await s.service.send('00628222@s.whatsapp.net', { text: 'zeros' }, { messageId: 'B1-162' })
		assert.deepEqual(peerIds, ['628222.0'], 'the session slot is the canonical peer id')
	} finally {
		s.service.dispose()
	}
})

test('D-2946-A (item 173): hidden kinds and status frames carry decrypt-fail="hide", text does not', async () => {
	const s = makeService()
	try {
		await s.service.send(PEER, { text: 'plain' }, { messageId: 'B1-173T' })
		assert.equal(encAttrsOf(messageFrames(s.port)[0])?.['decrypt-fail'], undefined)

		await s.service.send(PEER, { reaction: { key: { chat: PEER, id: 'B1-173T' }, text: 'ok' } }, { messageId: 'B1-173R' })
		assert.equal(encAttrsOf(messageFrames(s.port)[1])?.['decrypt-fail'], 'hide', 'a reaction hides its decrypt failure')

		await s.service.send('status@broadcast', { text: 'status' }, { messageId: 'B1-173S', statusAudience: [PEER] })
		assert.equal(encAttrsOf(messageFrames(s.port)[2])?.['decrypt-fail'], 'hide', 'a status frame hides its decrypt failure')
	} finally {
		s.service.dispose()
	}
})

test('D-2946-A (item 173): a sender-key distribution frame carries decrypt-fail="hide"', async () => {
	const s = makeService()
	try {
		await s.service.send(GROUP, { text: 'group hello' }, { messageId: 'B1-173G', groupMembers: [PEER] })
		const distribution = messageFrames(s.port).find((frame) => frame.attrs.to === PEER || frame.attrs.to === GROUP)
		assert.ok(distribution !== undefined)
		const distFrame = messageFrames(s.port).find((frame) => encAttrsOf(frame)?.['decrypt-fail'] === 'hide')
		assert.ok(distFrame !== undefined, 'the distribution enc hides its decrypt failure')
	} finally {
		s.service.dispose()
	}
})
