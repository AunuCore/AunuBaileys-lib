// fix325-coord6-messages.test.mjs — batch 3.0.25 COORD6
// items 331 (HB-981 add. 4), 332 (HB-1057 add. 6), 333
// (HB-932 add. 1), 334 (HB-1056 add. 2). Trials fail
// without the fixes; controls pin the healthy paths.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_DEVICE = '628222:3@s.whatsapp.net'

const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label) => {
	for (let i = 0; i < 400; i++) {
		if (predicate()) {
			return
		}

		await settle(10)
	}

	throw new Error(`timed out waiting for ${label}`)
}

const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

const baseSignal = (overrides = {}) => ({
	encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
	encryptForGroup: async () => new Uint8Array([1]),
	createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
	rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([1]) }),
	processPeerBundle: async () => {},
	decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
	decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
	processGroupDistribution: async () => {},
	resetPeer: async () => {},
	ownPreKeyBundle: async () => ({
		registrationId: 1,
		identityKey: pub(7),
		signedPreKey: { keyId: 1, publicKey: pub(8), signature: new Uint8Array(64).fill(9) },
		oneTimePreKey: { keyId: 2, publicKey: pub(10) }
	}),
	identityKeyPair: async () => ({ publicKey: pub(12), privateKey: new Uint8Array(32).fill(13) }),
	registrationId: async () => 4242,
	peerSessionInfo: async () => undefined,
	...overrides
})

const makePort = (signal, { withQuery = false } = {}) => {
	const port = {
		signal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		queryCalls: [],
		sendNode(node) {
			this.sent.push(node)
		},
		sendNodeTracked: async (node) => {
			port.sent.push(node)
		},
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		messages() {
			return this.sent.filter((node) => node.tag === 'message')
		}
	}
	if (withQuery) {
		port.query = async (node) => {
			port.queryCalls.push(node)
			return fetchedBundleReply(node)
		}
	}

	return port
}

const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
}

const fetchedBundleReply = (node) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id ?? 'q1', type: 'result', from: 's.whatsapp.net' },
	content: [
		{
			tag: 'list',
			attrs: {},
			content: [
				{
					tag: 'user',
					attrs: { jid: PEER },
					content: [
						{ tag: 'registration', attrs: {}, content: beBytes(4242, 4) },
						{
							tag: 'keys',
							attrs: {},
							content: [
								{ tag: 'type', attrs: {}, content: new Uint8Array([5]) },
								{ tag: 'identity', attrs: {}, content: new Uint8Array(32).fill(7) },
								{
									tag: 'skey',
									attrs: {},
									content: [
										{ tag: 'id', attrs: {}, content: beBytes(1, 3) },
										{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(8) },
										{ tag: 'signature', attrs: {}, content: new Uint8Array(64).fill(9) }
									]
								},
								{
									tag: 'prekey',
									attrs: {},
									content: [
										{ tag: 'id', attrs: {}, content: beBytes(2, 3) },
										{ tag: 'value', attrs: {}, content: new Uint8Array(32).fill(10) }
									]
								}
							]
						}
					]
				}
			]
		}
	]
})

const makeService = (signal, options = {}, portOptions = {}) => {
	const port = makePort(signal, portOptions)
	const service = new MessagesService(port, new TypedBus(), {
		sleep: async () => {},
		store: new MemoryMessageStore(),
		lockTimeoutMs: 30,
		...options
	})
	service.start()
	return { port, service }
}

const verdictOf = (promise) =>
	promise.then(
		() => 'resolved',
		(err) => err?.code ?? 'raw'
	)

// ---- item 331: corrupt-peer reset bound ----------------------------------------------------------

test('item 331: a resetPeer that never settles still lets the corrupt send reach its verdict and dead letter', async () => {
	let resetCalls = 0
	const signal = baseSignal({
		encryptForPeer: async () => {
			throw new SignalError('corrupt-session', 'the stored session record is corrupt')
		},
		resetPeer: async () => {
			resetCalls += 1
			await new Promise(() => {})
		}
	})
	const { service } = makeService(signal, { lockTimeoutMs: 20 })
	try {
		const first = await verdictOf(service.send(PEER, { text: 'halo' }, { messageId: 'M331' }))
		assert.ok(first === 'messages/lock-timeout' || first === 'messages/no-session', `the caller is answered, got ${first}`)
		// The operation behind the caller race must settle:
		// the bounded reset expires, the send takes its
		// permanent no-session verdict, and the dead letter
		// lands. Without the bound none of that ever happens.
		await waitFor(() => service.deadLetters().length >= 1, 'the dead letter lands')
		assert.ok(resetCalls >= 1, 'the reset was attempted')
		// A second send reaches the same verdict instead of
		// queueing behind the wedged first operation.
		const second = await verdictOf(service.send(PEER, { text: 'lagi' }, { messageId: 'M331B' }))
		assert.ok(second === 'messages/lock-timeout' || second === 'messages/no-session', `the second caller is answered, got ${second}`)
		await waitFor(() => service.deadLetters().length >= 2, 'the second dead letter lands')
	} finally {
		service.dispose()
	}
})

test('item 331 control: a settling reset keeps the immediate no-session verdict', async () => {
	const signal = baseSignal({
		encryptForPeer: async () => {
			throw new SignalError('corrupt-session', 'the stored session record is corrupt')
		}
	})
	const { service } = makeService(signal, { lockTimeoutMs: 500 })
	try {
		const verdict = await verdictOf(service.send(PEER, { text: 'halo' }, { messageId: 'M331C' }))
		assert.equal(verdict, 'messages/no-session')
		assert.equal(service.deadLetters().length, 1)
	} finally {
		service.dispose()
	}
})

// ---- item 332: device roster bound ---------------------------------------------------------------

test('item 332: a deviceRoster that never settles degrades to the single-device send', async () => {
	const signal = baseSignal()
	const { port, service } = makeService(signal, { deviceRoster: () => new Promise(() => {}) })
	try {
		const first = await verdictOf(service.send(PEER, { text: 'halo' }, { messageId: 'M332' }))
		assert.ok(first === 'resolved' || first === 'messages/lock-timeout', `the caller is answered, got ${first}`)
		// The bounded roster expires and the send proceeds
		// single-device: a frame leaves and no dead letter
		// is recorded. Without the bound no frame ever does.
		await waitFor(() => port.messages().some((node) => node.attrs.id === 'M332'), 'the degraded frame leaves')
		assert.equal(service.deadLetters().length, 0)
		const second = await verdictOf(service.send(PEER, { text: 'lagi' }, { messageId: 'M332B' }))
		assert.ok(second === 'resolved' || second === 'messages/lock-timeout', `the second caller is answered, got ${second}`)
		await waitFor(() => port.messages().some((node) => node.attrs.id === 'M332B'), 'the second frame leaves')
	} finally {
		service.dispose()
	}
})

test('item 332: a hanging own-device roster answer degrades the same way', async () => {
	const signal = baseSignal()
	const { port, service } = makeService(signal, {
		deviceRoster: (jid) => (jid === SELF ? new Promise(() => {}) : Promise.resolve([]))
	})
	try {
		const verdict = await verdictOf(service.send(PEER, { text: 'halo' }, { messageId: 'M332C' }))
		assert.ok(verdict === 'resolved' || verdict === 'messages/lock-timeout', `the caller is answered, got ${verdict}`)
		await waitFor(() => port.messages().some((node) => node.attrs.id === 'M332C'), 'the frame leaves without own-device copies')
		assert.equal(service.deadLetters().length, 0)
	} finally {
		service.dispose()
	}
})

test('item 332 control: an answering roster still fans out', async () => {
	const encryptedSlots = []
	const signal = baseSignal({
		encryptForPeer: async (peerId) => {
			encryptedSlots.push(peerId)
			return { kind: 'msg', body: new Uint8Array([1]) }
		}
	})
	const { port, service } = makeService(signal, {
		deviceRoster: async (jid) => (jid === PEER ? [PEER_DEVICE] : []),
		lockTimeoutMs: 500
	})
	try {
		const verdict = await verdictOf(service.send(PEER, { text: 'halo' }, { messageId: 'M332D' }))
		assert.equal(verdict, 'resolved')
		assert.ok(encryptedSlots.length >= 2, `both devices were encrypted for, got ${encryptedSlots.length}`)
		assert.ok(port.messages().some((node) => node.attrs.id === 'M332D'))
	} finally {
		service.dispose()
	}
})

// ---- item 333: identity-changed is permanent -----------------------------------------------------

const suppliedBundle = () => ({
	registrationId: 4242,
	identityKey: pub(7),
	signedPreKey: { keyId: 1, publicKey: pub(8), signature: new Uint8Array(64).fill(9) },
	oneTimePreKey: { keyId: 2, publicKey: pub(10) }
})

test('item 333: a supplied bundle refused as identity-changed is processed once, not through the whole budget', async () => {
	let processCalls = 0
	const signal = baseSignal({
		encryptForPeer: async () => {
			throw new SignalError('no-session', 'no session record for peer')
		},
		processPeerBundle: async () => {
			processCalls += 1
			throw new SignalError('identity-changed', 'the peer bundle identity key does not match the pinned identity key')
		}
	})
	const { service } = makeService(signal, { lockTimeoutMs: 500 })
	try {
		const verdict = await verdictOf(service.send(PEER, { text: 'halo' }, { messageId: 'M333', peerBundle: suppliedBundle() }))
		assert.equal(verdict, 'signal/identity-changed')
		assert.equal(processCalls, 1, 'the deterministic refusal is not re-verified through the retry budget')
		assert.equal(service.deadLetters().length, 1, 'the delivery failure is dead-lettered')
	} finally {
		service.dispose()
	}
})

test('item 333 control: invalid-bundle stays a caller-input refusal without a dead letter', async () => {
	let processCalls = 0
	const signal = baseSignal({
		encryptForPeer: async () => {
			throw new SignalError('no-session', 'no session record for peer')
		},
		processPeerBundle: async () => {
			processCalls += 1
			throw new SignalError('invalid-bundle', 'the peer bundle signature does not verify')
		}
	})
	const { service } = makeService(signal, { lockTimeoutMs: 500 })
	try {
		const verdict = await verdictOf(service.send(PEER, { text: 'halo' }, { messageId: 'M333C', peerBundle: suppliedBundle() }))
		assert.equal(verdict, 'signal/invalid-bundle')
		assert.equal(processCalls, 1)
		assert.equal(service.deadLetters().length, 0)
	} finally {
		service.dispose()
	}
})

// ---- item 334: fetched bundle identity-changed recovery ------------------------------------------

test('item 334: a fetched bundle refused as identity-changed resets the pin and establishes', async () => {
	let processCalls = 0
	let resetCalls = 0
	let sessionAlive = false
	const signal = baseSignal({
		encryptForPeer: async () => {
			if (!sessionAlive) {
				throw new SignalError('no-session', 'no session record for peer')
			}

			return { kind: 'pkmsg', body: new Uint8Array([1]) }
		},
		processPeerBundle: async () => {
			processCalls += 1
			if (resetCalls === 0) {
				throw new SignalError('identity-changed', 'the peer bundle identity key does not match the pinned identity key; resetPeer is the recovery')
			}

			sessionAlive = true
		},
		resetPeer: async () => {
			resetCalls += 1
		}
	})
	const { port, service } = makeService(signal, { lockTimeoutMs: 500 }, { withQuery: true })
	try {
		const verdict = await verdictOf(service.send(PEER, { text: 'halo lagi' }, { messageId: 'M334' }))
		assert.equal(verdict, 'resolved', 'the reinstalled peer is reachable again')
		assert.equal(resetCalls, 1, 'the stale pin was reset exactly once')
		assert.equal(processCalls, 2, 'the fetched bundle was processed once more after the reset')
		assert.equal(port.queryCalls.length, 1, 'one fetch fed both processing attempts')
		assert.ok(port.messages().some((node) => node.attrs.id === 'M334'), 'the frame leaves under the rebuilt session')
		assert.equal(service.deadLetters().length, 0)
	} finally {
		service.dispose()
	}
})

test('item 334 control: a fetched bundle under the same identity establishes without a reset', async () => {
	let resetCalls = 0
	let sessionAlive = false
	const signal = baseSignal({
		encryptForPeer: async () => {
			if (!sessionAlive) {
				throw new SignalError('no-session', 'no session record for peer')
			}

			return { kind: 'pkmsg', body: new Uint8Array([1]) }
		},
		processPeerBundle: async () => {
			sessionAlive = true
		},
		resetPeer: async () => {
			resetCalls += 1
		}
	})
	const { port, service } = makeService(signal, { lockTimeoutMs: 500 }, { withQuery: true })
	try {
		const verdict = await verdictOf(service.send(PEER, { text: 'halo' }, { messageId: 'M334C' }))
		assert.equal(verdict, 'resolved')
		assert.equal(resetCalls, 0)
		assert.ok(port.messages().some((node) => node.attrs.id === 'M334C'))
	} finally {
		service.dispose()
	}
})

test('item 334: a fetched bundle still refused after the reset keeps the no-session verdict', async () => {
	let processCalls = 0
	let resetCalls = 0
	const signal = baseSignal({
		encryptForPeer: async () => {
			throw new SignalError('no-session', 'no session record for peer')
		},
		processPeerBundle: async () => {
			processCalls += 1
			throw new SignalError('identity-changed', 'the peer bundle identity key does not match the pinned identity key')
		},
		resetPeer: async () => {
			resetCalls += 1
		}
	})
	const { service } = makeService(signal, { lockTimeoutMs: 500 }, { withQuery: true })
	try {
		const verdict = await verdictOf(service.send(PEER, { text: 'halo' }, { messageId: 'M334D' }))
		assert.equal(verdict, 'messages/no-session')
		assert.equal(resetCalls, 1, 'exactly one recovery reset ran')
		assert.equal(processCalls, 2, 'exactly one re-processing ran')
		assert.equal(service.deadLetters().length, 1)
	} finally {
		service.dispose()
	}
})
