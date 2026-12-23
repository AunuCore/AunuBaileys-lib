// fix320-g30.test.mjs — batch 3.0.20 group G30 (run-2735, focus 0
// messages-recv decrypt/retry) regressions: a broadcast post
// decrypted under the poster's peer ratchet but excluded from
// session recovery with its failure counter split from the 1:1
// channel (HB-609 addendum 60), the alternate-form decrypt
// fallback refusing the load-phase/corrupt codes its own premise
// produces (HB-549 addendum 15), a retry-cap charge stranded by
// disposed/generation returns and a stale-generation session
// reset (HB-698 addendum 30), a bot pending flag living in a
// single chat+id store slot another participant can overwrite
// (HB-1038 addendum 1), the newsletter plaintext branch reading
// child tag/content unpinned and outside any guard (HB-1004
// addendum 163), an array accepted as a channel plaintext node
// (HB-975 addendum 55), uncapped reaction/delete/edit key ids
// (HB-982 addendum 84), and unbound reaction/delete key
// participants emitted verbatim (HB-1034 addendum 2). Fully
// offline against fake ports.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_LID = '123456789@lid'
const PEER_C = '628333@s.whatsapp.net'
const THIRD = '628999@s.whatsapp.net'
const GROUP = '120363001@g.us'
const STATUS = 'status@broadcast'
const CHANNEL = '120363999@newsletter'

const settle = (ms = 90) => new Promise((resolve) => setTimeout(resolve, ms))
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
		identity: opts.identity ?? new IdentityMap(),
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
			return () => { this.handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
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
	const bus = new TypedBus()
	const ev = { upsert: [], decryptFail: [], escalation: [], retryNotFound: [], reaction: [], del: [], metaAi: [], resetFailed: [] }
	bus.on('messages.upsert', (event) => ev.upsert.push(event.message))
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.decrypt-failure-escalation', (event) => ev.escalation.push(event))
	bus.on('messages.retry-not-found', (event) => ev.retryNotFound.push(event))
	bus.on('messages.reaction', (event) => ev.reaction.push(event))
	bus.on('messages.delete', (event) => ev.del.push(event))
	bus.on('messages.meta-ai', (event) => ev.metaAi.push(event))
	bus.on('messages.session-reset-failed', (event) => ev.resetFailed.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, ...(opts.store ? { store: opts.store } : {}), ...(opts.serviceOptions ?? {}) })
	service.start()
	return { port, bus, ev, service }
}

const encNode = (attrs, type = 'msg', body = new Uint8Array([9, 9, 9]), extra = []) => ({
	tag: 'message',
	attrs,
	content: [{ tag: 'enc', attrs: { v: '2', type }, content: body }, ...extra]
})
const beBytes = (value, length) => {
	const bytes = Buffer.alloc(length)
	bytes.writeUIntBE(value, 0, length)
	return new Uint8Array(bytes)
}
const bareRetry = (id, registration = 4242) => ({
	tag: 'receipt',
	attrs: { from: PEER, id, type: 'retry' },
	content: [{ tag: 'registration', attrs: {}, content: beBytes(registration, 4) }]
})
const retryReceiptNodes = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')
const deliveryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === undefined).length
const failCodes = (ev) => ev.decryptFail.map((event) => event.code)
const linkedIdentity = () => {
	const map = new IdentityMap()
	map.link(PEER, PEER_LID)
	return map
}

// ---------- HB-609 addendum 60: broadcast peer recovery ----------

test('hb609-add60-broadcast-recovery: a broadcast load-phase failure draws the bundled retry receipt to the poster', async () => {
	const before = unhandled
	let resets = 0
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				throw new SignalError('no-session', 'no record')
			},
			resetPeer: async () => {
				resets += 1
			}
		}
	})
	s.port.inject(encNode({ from: STATUS, participant: PEER, id: 'B1' }))
	await settle()
	assert.equal(retryReceiptNodes(s.port).length, 1, 'the poster gets the recovery receipt, exactly like a 1:1 no-session')
	assert.equal(retryReceiptNodes(s.port)[0].attrs.to, STATUS)
	assert.equal(retryReceiptNodes(s.port)[0].attrs.participant, PEER, 'the receipt names the poster, mirroring the broadcast delivery receipt')
	assert.equal(resets, 0, 'a load-phase failure resets nothing')
	assert.equal(s.ev.escalation.length, 0)
	s.service.dispose()
	assert.equal(unhandled, before)
})

test('hb609-add60-broadcast-recovery: three broadcast decrypt failures reset the poster session and answer with a retry receipt', async () => {
	let resets = 0
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				throw new SignalError('decrypt-failed', 'mac')
			},
			resetPeer: async () => {
				resets += 1
			}
		}
	})
	for (const id of ['B2', 'B3', 'B4']) {
		s.port.inject(encNode({ from: STATUS, participant: PEER, id }))
		await settle(60)
	}

	assert.equal(s.ev.escalation.length, 1)
	assert.equal(resets, 1, 'the threshold recovery resets the poster peer session')
	assert.equal(retryReceiptNodes(s.port).length, 1)
	assert.equal(retryReceiptNodes(s.port)[0].attrs.participant, PEER)
	s.service.dispose()
})

test('hb609-add60-broadcast-recovery: the failure counter is one per poster session across the 1:1 and broadcast channels', async () => {
	let resets = 0
	let failMode = true
	const s = makeService({
		signal: {
			decryptFromPeer: async () => {
				if (failMode) {
					throw new SignalError('decrypt-failed', 'mac')
				}

				return buildMessageProto({ text: 'ok' })
			},
			resetPeer: async () => {
				resets += 1
			}
		}
	})
	s.port.inject(encNode({ from: PEER, id: 'F1' }))
	await settle(60)
	s.port.inject(encNode({ from: PEER, id: 'F2' }))
	await settle(60)
	s.port.inject(encNode({ from: STATUS, participant: PEER, id: 'F3' }))
	await settle(60)
	assert.equal(resets, 1, 'the third consecutive session failure recovers at once, whichever channel carried it')
	assert.equal(s.ev.escalation.length, 1)
	assert.equal(s.ev.escalation[0].failures, 3)
	s.port.inject(encNode({ from: STATUS, participant: PEER, id: 'F4' }))
	await settle(60)
	failMode = false
	s.port.inject(encNode({ from: PEER, id: 'S1' }))
	await settle(60)
	failMode = true
	s.port.inject(encNode({ from: STATUS, participant: PEER, id: 'F5' }))
	await settle(60)
	// Batch 3.0.25 amendment (HB-609 add. 101): the strike
	// path escalates only at threshold multiples, like the
	// MAC/group paths — failure 4 draws no second event.
	assert.deepEqual(
		s.ev.escalation.map((event) => event.failures),
		[3],
		'the run escalates at the threshold multiple 3 only, then the 1:1 success breaks it — the last failure is a fresh first strike with no escalation'
	)
	assert.equal(resets, 1)
	assert.equal(s.ev.upsert.length, 1)
	s.service.dispose()
})

// ---------- HB-549 addendum 15: fallback load-phase/corrupt codes ----------

test('hb549-add15-fallback-codes: a canonical no-session falls back to the alternate-form session', async () => {
	const calls = []
	let resets = 0
	const s = makeService({
		identity: linkedIdentity(),
		signal: {
			decryptFromPeer: async (peerId) => {
				calls.push(peerId)
				if (peerId === '628222.0') {
					throw new SignalError('no-session', 'no canonical record')
				}

				return buildMessageProto({ text: 'alt ok' })
			},
			resetPeer: async () => {
				resets += 1
			}
		}
	})
	s.port.inject(encNode({ from: PEER_LID, id: 'A1' }))
	await settle()
	assert.deepEqual(calls, ['628222.0', 'lid-123456789.0'], 'HB-1045: canonical and alternate slots carry the device')
	assert.equal(s.ev.upsert.length, 1)
	assert.equal(retryReceiptNodes(s.port).length, 0)
	assert.equal(resets, 0)
	s.service.dispose()
})

test('hb549-add15-fallback-codes: a canonical corrupt-session falls back before it escalates and resets', async () => {
	const calls = []
	const resetTargets = []
	const s = makeService({
		identity: linkedIdentity(),
		signal: {
			decryptFromPeer: async (peerId) => {
				calls.push(peerId)
				if (peerId === '628222.0') {
					throw new SignalError('corrupt-session', 'bad record')
				}

				return buildMessageProto({ text: 'alt ok' })
			},
			resetPeer: async (peerId) => {
				resetTargets.push(peerId)
			}
		}
	})
	s.port.inject(encNode({ from: PEER_LID, id: 'A3' }))
	await settle()
	assert.deepEqual(calls, ['628222.0', 'lid-123456789.0'], 'HB-1045: canonical and alternate slots carry the device')
	assert.equal(s.ev.upsert.length, 1)
	assert.equal(s.ev.escalation.length, 0)
	assert.deepEqual(resetTargets, [])
	s.service.dispose()
})

test('hb549-add15-fallback-codes: a canonical corrupt sender-key state falls back to the alternate form', async () => {
	const calls = []
	const s = makeService({
		identity: linkedIdentity(),
		signal: {
			decryptFromGroup: async (groupId, peerId) => {
				calls.push(peerId)
				if (peerId === '628222.0') {
					throw new SignalError('corrupt-sender-key-state', 'bad state')
				}

				return buildMessageProto({ text: 'alt ok' })
			}
		}
	})
	s.port.inject(encNode({ from: GROUP, participant: PEER, id: 'A4' }, 'skmsg', new Uint8Array([2])))
	await settle()
	assert.deepEqual(calls, ['628222.0', 'lid-123456789.0'], 'HB-1045: canonical and alternate slots carry the device')
	assert.equal(s.ev.upsert.length, 1)
	s.service.dispose()
})

test('hb549-add15-fallback-codes: missing-pre-key stays outside the fallback', async () => {
	const calls = []
	const s = makeService({
		identity: linkedIdentity(),
		signal: {
			decryptFromPeer: async (peerId) => {
				calls.push(peerId)
				if (peerId === '628222.0') {
					throw new SignalError('missing-pre-key', 'key gone')
				}

				return buildMessageProto({ text: 'alt ok' })
			}
		}
	})
	s.port.inject(encNode({ from: PEER_LID, id: 'A5' }))
	await settle()
	assert.deepEqual(calls, ['628222.0'], 'a missing pre-key names our own key material, not a form-split state')
	assert.equal(s.ev.upsert.length, 0)
	assert.equal(retryReceiptNodes(s.port).length, 1, 'the load-phase recovery receipt still answers')
	s.service.dispose()
})

// ---------- HB-698 addendum 30: stranded retry charge + stale reset ----------

test('hb698-add30-retry-dispose-charge: dispose+restart in the staleness window strands no charge and starts no reset', async () => {
	const before = unhandled
	let resolvers = []
	let deferred = true
	let resets = 0
	let restarted = false
	let staleResets = 0
	const s = makeService({
		signal: {
			peerSessionInfo: async () => {
				if (!deferred) {
					return { registrationId: 99, baseKey: 'k' }
				}

				return new Promise((resolve) => resolvers.push(resolve))
			},
			resetPeer: async () => {
				resets += 1
				if (restarted) {
					staleResets += 1
				}
			}
		}
	})
	await s.service.send(PEER, { text: 'keluar' }, { messageId: 'M1' })
	const baselineFrames = s.port.sent.filter((node) => node.tag === 'message').length
	for (let cycle = 0; cycle < 5; cycle++) {
		s.port.inject(bareRetry('M1', 999))
		await settle(50)
		s.service.dispose()
		s.service.start()
		restarted = true
		const pending = resolvers
		resolvers = []
		for (const resolve of pending) {
			resolve({ registrationId: 99, baseKey: 'k' })
		}

		await settle(70)
		restarted = false
		assert.equal(staleResets, 0, `cycle ${cycle}: a dead generation starts no reset`)
		assert.equal(s.port.sent.filter((node) => node.tag === 'message').length - baselineFrames, 0, `cycle ${cycle}: no re-send frame leaves`)
	}

	deferred = false
	s.port.inject(bareRetry('M1', 999))
	await settle(80)
	// HB-1045: one stale-registration reset event deletes both
	// session candidates (per-device slot + legacy bare name).
	assert.equal(resets, 2, 'the live generation performs the one stale-registration reset')
	assert.equal(s.port.sent.filter((node) => node.tag === 'message').length - baselineFrames, 1, 'the sixth receipt is answered with a re-send')
	assert.deepEqual(s.ev.retryNotFound.map((event) => event.reason), [], 'no retry-limit: every stranded charge was restored')
	s.service.dispose()
	assert.equal(unhandled, before)
})

test('hb698-add30-retry-dispose-charge: the group branch restores its charge and starts no stale reset either', async () => {
	let resolvers = []
	let deferred = true
	let resets = 0
	let restarted = false
	let staleResets = 0
	const s = makeService({
		signal: {
			peerSessionInfo: async () => {
				if (!deferred) {
					return { registrationId: 99, baseKey: 'k' }
				}

				return new Promise((resolve) => resolvers.push(resolve))
			},
			resetPeer: async () => {
				resets += 1
				if (restarted) {
					staleResets += 1
				}
			}
		}
	})
	await s.service.send(GROUP, { text: 'grup' }, { messageId: 'GM1', groupMembers: [PEER] })
	const baselineFrames = s.port.sent.filter((node) => node.tag === 'message').length
	const groupRetry = () => ({
		tag: 'receipt',
		attrs: { to: GROUP, participant: PEER, id: 'GM1', type: 'retry' },
		content: [{ tag: 'registration', attrs: {}, content: beBytes(999, 4) }]
	})
	for (let cycle = 0; cycle < 5; cycle++) {
		s.port.inject(groupRetry())
		await settle(50)
		s.service.dispose()
		s.service.start()
		restarted = true
		const pending = resolvers
		resolvers = []
		for (const resolve of pending) {
			resolve({ registrationId: 99, baseKey: 'k' })
		}

		await settle(70)
		restarted = false
		assert.equal(staleResets, 0, `cycle ${cycle}: a dead generation starts no reset`)
		assert.equal(s.port.sent.filter((node) => node.tag === 'message').length - baselineFrames, 0, `cycle ${cycle}: no distribution frame leaves`)
	}

	deferred = false
	s.port.inject(groupRetry())
	await settle(80)
	// HB-1045: one reset event, both session candidates.
	assert.equal(resets, 2)
	assert.ok(s.port.sent.filter((node) => node.tag === 'message').length - baselineFrames >= 1, 'the sixth receipt re-sends the distribution')
	assert.deepEqual(s.ev.retryNotFound.map((event) => event.reason), [], 'no retry-limit on the group cap either')
	s.service.dispose()
})

// ---------- HB-1038 addendum 1: bot pending sender namespace ----------

test('hb1038-add1-bot-pending-sender: a reused group id cannot consume or clear another participant pending payload', async () => {
	const secret = new Uint8Array(32).fill(9)
	let secretAvailable = false
	const botPayload = (text, id) => ({
		tag: 'msmsg',
		attrs: {},
		content: new Uint8Array(encryptMsmsgBotMessage({ plaintext: buildMessageProto({ text }), secret, iv: new Uint8Array(12).fill(3), messageId: id, targetJid: SELF }))
	})
	const groupMsg = (participant, id, text) => encNode({ from: GROUP, participant, id }, 'skmsg', new Uint8Array([2]), [botPayload(text, id)])
	const s = makeService({ serviceOptions: { botMessageSecret: async () => (secretAvailable ? secret : undefined) } })
	s.port.inject(groupMsg(PEER, 'X', 'payload A'))
	await settle(70)
	s.port.inject(groupMsg(PEER_C, 'X', 'payload C'))
	await settle(70)
	assert.deepEqual(s.ev.metaAi.map((event) => event.payload?.text), [])
	assert.equal(deliveryReceipts(s.port), 0, 'both receipts stay withheld while the payloads pend')
	secretAvailable = true
	s.port.inject(groupMsg(PEER, 'X', 'payload A'))
	await settle(70)
	assert.deepEqual(s.ev.metaAi.map((event) => event.payload?.text), ['payload A'])
	s.port.inject(groupMsg(PEER_C, 'X', 'payload C'))
	await settle(70)
	assert.deepEqual(s.ev.metaAi.map((event) => event.payload?.text), ['payload A', 'payload C'], 'the second participant payload survives the first redelivery')
	assert.equal(deliveryReceipts(s.port), 2)
	s.service.dispose()
})

// ---------- HB-1004 addendum 163 + HB-975 addendum 55: newsletter plaintext ----------

const plainBytes = () => buildMessageProto({ text: 'channel post' })
const channelMsg = (id, children) => ({ tag: 'message', attrs: { from: CHANNEL, id }, content: children })

test('hb1004-add163-newsletter-pinned: a throwing tag getter degrades to an absent child, never a silent swallow', async () => {
	const before = unhandled
	const s = makeService()
	const evil = { content: plainBytes() }
	Object.defineProperty(evil, 'tag', {
		enumerable: true,
		get() {
			throw new Error('tag getter boom')
		}
	})
	s.port.inject(channelMsg('N1', [evil]))
	await settle()
	assert.equal(s.ev.upsert.length, 0)
	assert.deepEqual(failCodes(s.ev), ['messages/unsupported-chat'], 'the stanza answers observably instead of dying in the queue catch')
	s.service.dispose()
	assert.equal(unhandled, before)
})

test('hb1004-add163-newsletter-pinned: a flipping content getter is pinned once and the pinned bytes parse', async () => {
	const s = makeService()
	let reads = 0
	const flip = { tag: 'plaintext', attrs: {} }
	Object.defineProperty(flip, 'content', {
		enumerable: true,
		get() {
			reads += 1
			// Read 1 is the receive queue's byte-size walk;
			// read 2 is the branch's own pass. Sound bytes
			// there, garbage on any later read — the old
			// filter-then-parse shape re-read at parse time
			// and killed the post.
			return reads <= 2 ? plainBytes() : new Uint8Array([0xff, 0xff, 0xff])
		}
	})
	s.port.inject(channelMsg('N3', [flip]))
	await settle()
	assert.equal(s.ev.upsert.length, 1)
	assert.equal(reads, 2, 'the branch reads content once and parses the pinned bytes')
	s.service.dispose()
})

test('hb975-add55-newsletter-array-child: an array carrying plaintext properties is no channel node', async () => {
	const s = makeService()
	const arr = []
	arr.tag = 'plaintext'
	arr.content = plainBytes()
	s.port.inject(channelMsg('N4', [arr]))
	await settle()
	assert.equal(s.ev.upsert.length, 0)
	assert.deepEqual(failCodes(s.ev), ['messages/unsupported-chat'])
	// Control: a real plaintext child still commits.
	s.port.inject(channelMsg('N5', [{ tag: 'plaintext', attrs: {}, content: plainBytes() }]))
	await settle()
	assert.equal(s.ev.upsert.length, 1)
	s.service.dispose()
})

// ---------- HB-982 addendum 84: key id caps ----------

test('hb982-add84-recv-key-caps: an overlong reaction key id is unbound and never retained whole', async () => {
	const hugeId = 'X'.repeat(200_000)
	const s = makeService({
		signal: {
			decryptFromGroup: async () => buildMessageProto({ reaction: { key: { chat: GROUP, id: hugeId, participant: PEER }, text: 'ok' } })
		}
	})
	s.port.inject(encNode({ from: GROUP, participant: PEER, id: 'R1' }, 'skmsg', new Uint8Array([2])))
	await settle()
	assert.equal(s.ev.reaction.length, 0, 'an id past the cap names no bound target')
	assert.ok((s.ev.upsert[0]?.content?.reaction?.key?.id?.length ?? 0) <= 1024, 'the committed record retains no overlong id')
	s.service.dispose()
})

test('hb982-add84-recv-key-caps: an overlong delete key id is unbound', async () => {
	const hugeId = 'X'.repeat(200_000)
	const s = makeService({
		signal: {
			decryptFromGroup: async () => buildMessageProto({ delete: { key: { chat: GROUP, id: hugeId, participant: PEER, fromMe: false } } })
		}
	})
	s.port.inject(encNode({ from: GROUP, participant: PEER, id: 'D9' }, 'skmsg', new Uint8Array([2])))
	await settle()
	assert.equal(s.ev.del.length, 0)
	s.service.dispose()
})

test('hb982-add84-recv-key-caps: an overlong edit target id never reaches the store lookup', async () => {
	const hugeId = 'Y'.repeat(200_000)
	const lookups = []
	const store = {
		get: async (chatId, id) => {
			lookups.push(id.length)
			return undefined
		},
		getInbound: async () => undefined,
		upsert: async () => {}
	}
	// The builder refuses an overlong key id outright
	// (HB-982 add. 84 builder side), so the wire bytes are
	// hand-built: field 82 secretEncryptedMessage carrying
	// targetMessageKey { chat, id }, encPayload, encIv and
	// secretEncType 2.
	const lenField = (field, bytes) => {
		const head = []
		let tag = (field << 3) | 2
		while (tag > 0x7f) {
			head.push((tag & 0x7f) | 0x80)
			tag >>= 7
		}

		head.push(tag)
		let len = bytes.length
		while (len > 0x7f) {
			head.push((len & 0x7f) | 0x80)
			len >>= 7
		}

		head.push(len)
		return [...head, ...bytes]
	}
	const strField = (field, text) => lenField(field, [...new TextEncoder().encode(text)])
	const keyBytes = [...strField(1, PEER), ...strField(3, hugeId)]
	const editBytes = [...lenField(1, keyBytes), ...lenField(2, [1, 2, 3]), ...lenField(3, new Array(12).fill(0)), (4 << 3) | 0, 2]
	const protoBytes = new Uint8Array(lenField(82, editBytes))
	const s = makeService({
		store,
		signal: {
			decryptFromPeer: async () => protoBytes
		}
	})
	s.port.inject(encNode({ from: PEER, id: 'E1' }))
	await settle()
	assert.ok(lookups.every((length) => length <= 1024), `no lookup carries the overlong id (saw ${lookups.join(',')})`)
	// Batch 3.1.1 amendment (fix1744): an incomplete target key
	// now refuses at parse (content/unknown-shape) before any
	// store lookup, instead of edit-unknown-original.
	assert.ok(failCodes(s.ev).includes('content/unknown-shape'), 'the overlong target refuses at parse')
	assert.deepEqual(lookups, [], 'no store lookup ran')
	s.service.dispose()
})

// ---------- HB-1034 addendum 2: key participant binding ----------

test('hb1034-add2-recv-key-participant: a 1:1 reaction naming a third-party target author is not emitted', async () => {
	const s = makeService({
		signal: {
			decryptFromPeer: async () => buildMessageProto({ reaction: { key: { chat: PEER, id: 'M1', participant: THIRD }, text: 'ok' } })
		}
	})
	s.port.inject(encNode({ from: PEER, id: 'R3' }))
	await settle()
	assert.equal(s.ev.reaction.length, 0)
	s.service.dispose()
})

test('hb1034-add2-recv-key-participant: a 1:1 delete naming a third-party target author is not emitted', async () => {
	const s = makeService({
		signal: {
			decryptFromPeer: async () => buildMessageProto({ delete: { key: { chat: PEER, id: 'M1', participant: THIRD, fromMe: false } } })
		}
	})
	s.port.inject(encNode({ from: PEER, id: 'D1' }))
	await settle()
	assert.equal(s.ev.del.length, 0)
	s.service.dispose()
})

test('hb1034-add2-recv-key-participant: a garbage key participant is not emitted verbatim', async () => {
	const lenField = (field, bytes) => {
		const head = []
		let tag = (field << 3) | 2
		while (tag > 0x7f) {
			head.push((tag & 0x7f) | 0x80)
			tag >>= 7
		}

		head.push(tag)
		let len = bytes.length
		while (len > 0x7f) {
			head.push((len & 0x7f) | 0x80)
			len >>= 7
		}

		head.push(len)
		return [...head, ...bytes]
	}
	const strField = (field, text) => lenField(field, [...new TextEncoder().encode(text)])
	const keyBytes = new Uint8Array([...strField(1, GROUP), ...strField(3, 'M1'), ...strField(4, 'x y')])
	const reactionBytes = new Uint8Array([...lenField(1, [...keyBytes]), ...strField(2, 'ok')])
	const protoBytes = new Uint8Array(lenField(46, [...reactionBytes]))
	const s = makeService({ signal: { decryptFromGroup: async () => protoBytes } })
	s.port.inject(encNode({ from: GROUP, participant: PEER, id: 'R5' }, 'skmsg', new Uint8Array([2])))
	await settle()
	assert.equal(s.ev.reaction.length, 0, 'a participant that is no digit user address names no author')
	s.service.dispose()
})

test('hb1034-add2-recv-key-participant: legitimate target authors still bind', async () => {
	// Group reaction to another member's message: anyone may react.
	const group = makeService({
		signal: {
			decryptFromGroup: async () => buildMessageProto({ reaction: { key: { chat: GROUP, id: 'M1', participant: THIRD }, text: 'ok' } })
		}
	})
	group.port.inject(encNode({ from: GROUP, participant: PEER, id: 'R4' }, 'skmsg', new Uint8Array([2])))
	await settle()
	assert.equal(group.ev.reaction.length, 1)
	group.service.dispose()

	// 1:1 reaction naming the peer (the stanza sender) as author.
	const peerAuthor = makeService({
		signal: {
			decryptFromPeer: async () => buildMessageProto({ reaction: { key: { chat: PEER, id: 'M1', participant: PEER }, text: 'ok' } })
		}
	})
	peerAuthor.port.inject(encNode({ from: PEER, id: 'R6' }))
	await settle()
	assert.equal(peerAuthor.ev.reaction.length, 1)
	peerAuthor.service.dispose()

	// 1:1 reaction naming us as author.
	const selfAuthor = makeService({
		signal: {
			decryptFromPeer: async () => buildMessageProto({ reaction: { key: { chat: PEER, id: 'M1', participant: SELF }, text: 'ok' } })
		}
	})
	selfAuthor.port.inject(encNode({ from: PEER, id: 'R7' }))
	await settle()
	assert.equal(selfAuthor.ev.reaction.length, 1)
	selfAuthor.service.dispose()

	// 1:1 reaction with no participant at all.
	const bare = makeService({
		signal: {
			decryptFromPeer: async () => buildMessageProto({ reaction: { key: { chat: PEER, id: 'M1' }, text: 'ok' } })
		}
	})
	bare.port.inject(encNode({ from: PEER, id: 'R8' }))
	await settle()
	assert.equal(bare.ev.reaction.length, 1)
	bare.service.dispose()

	// Group delete by the target author.
	const groupDelete = makeService({
		signal: {
			decryptFromGroup: async () => buildMessageProto({ delete: { key: { chat: GROUP, id: 'M1', participant: PEER, fromMe: false } } })
		}
	})
	groupDelete.port.inject(encNode({ from: GROUP, participant: PEER, id: 'D8' }, 'skmsg', new Uint8Array([2])))
	await settle()
	assert.equal(groupDelete.ev.del.length, 1)
	groupDelete.service.dispose()
})
