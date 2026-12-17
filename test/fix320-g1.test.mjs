// fix320-g1.test.mjs — batch 3.0.20 group G1 (HB-1004 addenda 88-109)
// regressions: shadow length/byteLength, getter re-reads, proxy
// iterators past length caps, and String()/error-field reads that
// throw. Fully offline against stubs and the in-memory stores.

import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { fetchLatestWaVersion } from '../dist/esm/client/wa-version.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { FrameReassembler } from '../dist/esm/kernel/session/noise.js'
import { PairingMachine } from '../dist/esm/kernel/session/pairing.js'
import { applyMigration, convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { MemoryCredsStore } from '../dist/esm/kernel/session/index.js'
import { BoundedMap } from '../dist/esm/store/bounded-map.js'
import { buildViewOnceText } from '../dist/esm/services/relay-extras.js'
import { reconcileMentions } from '../dist/esm/services/content.js'
import { GroupsService, parseGroupNode } from '../dist/esm/services/groups.js'
import { decryptMessageEdit, deriveMessageEditKey } from '../dist/esm/services/message-edit.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { deriveBotMessageKey, encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { parseOggOpusPackets } from '../dist/esm/services/ogg-opus.js'
import { PollManager } from '../dist/esm/services/poll.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { parseRichEdit } from '../dist/esm/services/rich-message.js'
import { decryptWithRevealKey, encryptWithRevealKey } from '../dist/esm/services/scheduled.js'
import { createSendQueue } from '../dist/esm/services/send-queue.js'
import { buildMusicAllowlist } from '../dist/esm/services/status-stickers.js'
import { buildSticker } from '../dist/esm/services/sticker.js'
import { compareVersions } from '../dist/esm/services/version-store.js'
import { RecentMessageStore } from '../dist/esm/services/view-once-download.js'

const PEER = '628222@s.whatsapp.net'
const SELF = '628111@s.whatsapp.net'
const GROUP = '120363000000000002@g.us'
const settle = () => new Promise((resolve) => setTimeout(resolve, 60))
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const codeOf = (fn) => {
	try {
		fn()
	} catch (err) {
		return err && typeof err === 'object' ? err.code : undefined
	}
	return undefined
}
const evilStringify = () => ({
	toString() {
		throw new Error('toString boom')
	},
	valueOf() {
		throw new Error('valueOf boom')
	}
})
const evilMessageError = () => {
	const error = new Error('x')
	Object.defineProperty(error, 'message', {
		get() {
			throw new Error('message boom')
		}
	})
	return error
}
const shadowLen = (actual, claimed, fill = 7) => {
	const bytes = new Uint8Array(actual).fill(fill)
	Object.defineProperty(bytes, 'length', { value: claimed })
	Object.defineProperty(bytes, 'byteLength', { value: claimed })
	return bytes
}
const proxyList = (claimedLength, entries) =>
	new Proxy(entries, {
		get(target, prop, receiver) {
			if (prop === 'length') {
				return claimedLength
			}
			// The bypass under test: a custom iterator yielding
			// every entry while length claims a small list (the
			// Array iterator alone would honour the length trap).
			if (prop === Symbol.iterator) {
				return function* () {
					yield* entries
				}
			}
			return Reflect.get(target, prop, receiver)
		}
	})

const makeMessages = (options = {}) => {
	const bus = new TypedBus()
	const events = { decryptFailure: [], upserts: [], commitFailed: [], commitFailedAfterSend: [], receiptFailed: [] }
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.commit-failed', (p) => events.commitFailed.push(p))
	bus.on('messages.commit-failed-after-send', (p) => events.commitFailedAfterSend.push(p))
	bus.on('messages.receipt-failed', (p) => events.receiptFailed.push(p))
	const handlers = new Map()
	const sent = []
	const signal = {
		encryptForPeer: async () => options.encryptResult ?? { kind: 'msg', body: new Uint8Array([1]) },
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: options.identity ?? { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (node) => {
			sent.push(node)
		},
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } })
	}
	const svc = new MessagesService(port, options.bus ?? bus, {
		sleep: async () => {},
		now: () => 1700000000000,
		...(options.store ? { store: options.store } : {})
	})
	svc.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) handler(node)
	}
	return { svc, events, inject, sent, bus }
}

// ---- HB-1004 addendum 88 -----------------------------------------------------

test('HB-1004 add. 88: MessagesService pins identity methods and bus.emit at construction', async () => {
	const noEmitBus = { on: () => () => {} }
	assert.throws(() => makeMessages({ bus: noEmitBus }), hasCode('messages/invalid-input'))

	const noLink = { pnFor: () => undefined, lidFor: () => undefined }
	assert.throws(() => makeMessages({ identity: noLink }), hasCode('messages/invalid-input'))

	let pnReads = 0
	const flippingIdentity = {
		get pnFor() {
			pnReads += 1
			return pnReads === 1 ? () => undefined : 42
		},
		lidFor: () => undefined,
		linkAltClaim: () => false
	}
	const h = makeMessages({ identity: flippingIdentity })
	try {
		const result = await h.svc.send(PEER, { text: 'halo' })
		assert.ok(result, 'the pinned pnFor keeps the send working')
		assert.ok(h.sent.length >= 1, 'a frame left under the pinned identity method')
	} finally {
		await h.svc.dispose()
	}
})

// ---- HB-1004 addendum 89 -----------------------------------------------------

test('HB-1004 add. 89: shadow length cannot pass the scheduled reveal-key/IV/plaintext gates', () => {
	const key = new Uint8Array(32).fill(3)
	assert.equal(codeOf(() => encryptWithRevealKey(new Uint8Array([1]), shadowLen(16, 32))), 'scheduled/reveal-key-invalid')
	assert.equal(
		codeOf(() => encryptWithRevealKey(new Uint8Array([1]), key, { iv: shadowLen(5, 12) })),
		'scheduled/reveal-iv-invalid'
	)
	assert.equal(codeOf(() => encryptWithRevealKey(shadowLen(0, 5), key)), 'scheduled/invalid-input')

	const sealed = encryptWithRevealKey(new Uint8Array([9, 8, 7]), key, { iv: new Uint8Array(12).fill(1) })
	assert.deepEqual([...decryptWithRevealKey(sealed, key)], [9, 8, 7])
})

// ---- HB-1004 addendum 90 -----------------------------------------------------

test('HB-1004 add. 90: FrameReassembler counts the intrinsic chunk length', () => {
	const frame = new Uint8Array([0, 0, 3, 1, 2, 3])
	const dropped = new FrameReassembler()
	assert.deepEqual(dropped.push(shadowBytes(frame, 0)).map((f) => [...f]), [[1, 2, 3]])
	dropped.dispose()

	const inflated = new FrameReassembler()
	const frames = inflated.push(shadowBytes(frame, 1_000_000))
	assert.deepEqual(frames.map((f) => [...f]), [[1, 2, 3]])
	assert.equal(inflated.bufferedBytes, 0)
	assert.deepEqual(inflated.push(new Uint8Array([0, 0, 1, 9])).map((f) => [...f]), [[9]])
	inflated.dispose()
})

const shadowBytes = (bytes, claimed) => {
	const copy = new Uint8Array(bytes)
	Object.defineProperty(copy, 'length', { value: claimed })
	Object.defineProperty(copy, 'byteLength', { value: claimed })
	return copy
}

// ---- HB-1004 addendum 91 -----------------------------------------------------

test('HB-1004 add. 91: shadow length cannot pass the message-edit/meta-ai secret or IV gates', () => {
	assert.equal(codeOf(() => deriveBotMessageKey(shadowLen(16, 32))), 'meta-ai/invalid-secret')
	assert.equal(
		codeOf(() => encryptMsmsgBotMessage({ plaintext: new Uint8Array([1]), secret: new Uint8Array(32), iv: shadowLen(5, 12) })),
		'meta-ai/invalid-iv'
	)

	const secret = new Uint8Array(32).fill(5)
	const originalMsgId = 'ORIGINAL1'
	const key = deriveMessageEditKey(secret, originalMsgId, PEER, PEER)
	const iv = new Uint8Array(12).fill(2)
	const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(iv))
	const body = Buffer.concat([cipher.update(Buffer.from(buildMessageProto({ text: 'edited' }))), cipher.final()])
	const payload = new Uint8Array(Buffer.concat([body, cipher.getAuthTag()]))
	const node = {
		secretEncType: 'MESSAGE_EDIT',
		targetMessageKey: { id: originalMsgId },
		encPayload: payload,
		encIv: shadowLen(5, 12)
	}
	assert.equal(
		codeOf(() => decryptMessageEdit({ message: node, messageSecret: secret, senderJid: PEER, editorJid: PEER })),
		'messages/message-edit-iv-invalid'
	)
	assert.equal(
		codeOf(() => decryptMessageEdit({ message: node, messageSecret: shadowLen(16, 32), senderJid: PEER, editorJid: PEER })),
		'messages/message-edit-secret-invalid'
	)
	const honest = decryptMessageEdit({
		message: { ...node, encIv: iv },
		messageSecret: secret,
		senderJid: PEER,
		editorJid: PEER
	})
	assert.equal(honest.originalMsgId, originalMsgId)
})

// ---- HB-1004 addendum 92 -----------------------------------------------------

test('HB-1004 add. 92: shadow length cannot pass the poll secret/encKey or rich-edit gates', async () => {
	const h = makeMessages()
	try {
		const polls = new PollManager(h.svc)
		assert.throws(
			() => polls.registerPoll({ id: 'p1', chatId: PEER, name: 'Q?', options: ['a', 'b'], secret: shadowLen(16, 32) }),
			hasCode('messages/invalid-poll')
		)
		assert.throws(
			() => polls.encryptVote(['h'], 'p1', PEER, PEER, shadowLen(16, 32)),
			hasCode('messages/invalid-vote')
		)
	} finally {
		await h.svc.dispose()
	}
	assert.equal(codeOf(() => parseRichEdit(shadowLen(0, 5))), 'content/rich-edit-invalid')
})

// ---- HB-1004 addendum 93 -----------------------------------------------------

test('HB-1004 add. 93: a shadowed OGG length does not truncate the packet walk', () => {
	const head = new Uint8Array(19)
	head.set([0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64], 0)
	const page = new Uint8Array(27 + 1 + head.length)
	page.set([0x4f, 0x67, 0x67, 0x53], 0)
	page[5] = 2
	page[26] = 1
	page[27] = head.length
	page.set(head, 28)
	const parsed = parseOggOpusPackets(shadowBytes(page, 10))
	assert.equal(parsed.packets.length, 1)
	assert.deepEqual([...parsed.packets[0].subarray(0, 8)], [0x4f, 0x70, 0x75, 0x73, 0x48, 0x65, 0x61, 0x64])
})

// ---- HB-1004 addendum 94 -----------------------------------------------------

test('HB-1004 add. 94: a Proxy skipped iterator cannot bypass the applyMigration cap or land creds', async () => {
	const base = await convertLegacyAuthState(new URL('./fixtures/migration/legacy-auth/', import.meta.url).pathname)
	assert.ok(base.senderKeys.length > 0, 'the fixture carries a sender key to poison')
	const skipped = Array.from({ length: 500 }, (_, iteration) => ({ iteration, messageKey: new Uint8Array(32) }))
	const poisoned = {
		...base,
		senderKeys: base.senderKeys.map((entry, index) =>
			index === 0 ? { ...entry, state: { ...entry.state, skippedMessageKeys: proxyList(1, skipped) } } : entry
		)
	}
	const credsStore = new MemoryCredsStore()
	const signalStore = new InMemorySignalStore()
	await assert.rejects(() => applyMigration(poisoned, { credsStore, signalStore }), hasCode('migration/bad-result'))
	assert.equal(await credsStore.load(), undefined, 'no creds landed before the refusal')
})

// ---- HB-1004 addendum 95 -----------------------------------------------------

test('HB-1004 add. 95: Proxy iterators cannot bypass the reconnect/version caps', () => {
	const socket = {
		events: { on: () => () => {} },
		connect: async () => {},
		end: async () => {}
	}
	assert.throws(
		() =>
			createReconnectManager({
				connect: () => socket,
				sleep: async () => {},
				antiBan: { codes: proxyList(1, Array.from({ length: 5000 }, () => 503)) }
			}),
		hasCode('runtime/reconnect-invalid-options')
	)
	assert.throws(() => compareVersions(proxyList(1, Array.from({ length: 5000 }, () => 2)), [2]), hasCode('runtime/version-invalid'))
	assert.equal(compareVersions([2, 3000], [2, 2999]), 1)
})

// ---- HB-1004 addendum 96 -----------------------------------------------------

test('HB-1004 add. 96: Proxy iterators cannot bypass the memory-store skipped/retired caps', async () => {
	const store = new InMemorySignalStore()
	const skipped = Array.from({ length: 5000 }, (_, iteration) => ({ iteration, messageKey: new Uint8Array(32) }))
	await assert.rejects(
		() =>
			store.saveSenderKeyState('peer:group:1', {
				keyId: 1,
				iteration: 0,
				chainKey: new Uint8Array(32),
				signingPublicKey: new Uint8Array(33).fill(5),
				skippedMessageKeys: proxyList(1, skipped)
			}),
		hasCode('signal/invalid-record')
	)
	await assert.rejects(
		() => store.saveRetiredSenderKeyIds('peer:group:1', proxyList(1, Array.from({ length: 5000 }, (_, i) => i))),
		hasCode('signal/invalid-record')
	)
})

// ---- HB-1004 addendum 97 -----------------------------------------------------

test('HB-1004 add. 97: a flipping child.tag cannot split the notification check from its emitted action', async () => {
	const emits = []
	let handler
	let devicesUpdate
	const service = new NotificationsService(
		{
			onNode: (tag, fn) => {
				handler = fn
				return () => {}
			},
			query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
		},
		{
			emit: (event, payload) => emits.push([event, payload]),
			on: () => () => {}
		},
		{ onDevicesUpdate: (update) => (devicesUpdate = update) }
	)
	service.start()
	try {
		let reads = 0
		const child = { attrs: {}, content: [{ tag: 'participant', attrs: { jid: PEER } }] }
		Object.defineProperty(child, 'tag', {
			get() {
				reads += 1
				return reads <= 2 ? 'add' : 'remove'
			}
		})
		handler({ tag: 'notification', attrs: { from: GROUP, id: 'n1', type: 'w:gp2' }, content: [child] })
		await settle()
		const update = emits.find(([event]) => event === 'group-participants.update')
		assert.ok(update, 'the participant update was emitted')
		assert.equal(update[1].action, 'add')

		let deviceReads = 0
		const change = { attrs: {}, content: [{ tag: 'device', attrs: { jid: `${PEER.split('@')[0]}:1@s.whatsapp.net` } }] }
		Object.defineProperty(change, 'tag', {
			get() {
				deviceReads += 1
				return deviceReads === 1 ? 'add' : 'remove'
			}
		})
		handler({ tag: 'notification', attrs: { from: PEER, id: 'n2', type: 'devices' }, content: [change] })
		await settle()
		assert.equal(devicesUpdate?.action, 'add')
	} finally {
		service.dispose()
	}
})

// ---- HB-1004 addendum 98 -----------------------------------------------------

test('HB-1004 add. 98: one pinned scan keeps a valid enc child from flipping into no-enc-node', async () => {
	const h = makeMessages()
	try {
		let reads = 0
		const enc = { attrs: { type: 'msg' }, content: new Uint8Array([1, 2, 3]) }
		Object.defineProperty(enc, 'tag', {
			get() {
				reads += 1
				return reads <= 2 ? 'enc' : 'msmsg'
			}
		})
		h.inject({
			tag: 'message',
			attrs: { from: PEER, id: 'M98', t: '1700000000' },
			content: [enc]
		})
		await settle()
		assert.equal(h.events.upserts.length, 1, 'the enc payload decrypted and committed')
		assert.equal(
			h.events.decryptFailure.some((p) => p.code === 'messages/no-enc-node'),
			false
		)
	} finally {
		await h.svc.dispose()
	}
})

// ---- HB-1004 addendum 99 -----------------------------------------------------

test('HB-1004 add. 99: throwing String() host values keep their structured errors', () => {
	const evil = evilStringify()
	assert.equal(codeOf(() => createSendQueue(async () => {}, { minDelayMs: evil })), 'runtime/send-queue-invalid-options')
	assert.equal(
		codeOf(() => reconcileMentions({ text: 'hi' }, { pnFor: () => undefined, lidFor: () => undefined }, evil)),
		'content/invalid-mention-format'
	)
	assert.equal(codeOf(() => buildViewOnceText('hello', evil)), 'content/view-once-text-invalid-version')
})

// ---- HB-1004 addendum 100 ----------------------------------------------------

test('HB-1004 add. 100: reconcileMentions ships the pinned text its mentions were computed from', () => {
	let reads = 0
	const inner = {}
	Object.defineProperty(inner, 'text', {
		enumerable: true,
		get() {
			reads += 1
			return reads === 1 ? '@628333 hello' : 'plain'
		}
	})
	const identity = { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false }
	const out = reconcileMentions({ extendedText: inner }, identity, 'pn')
	const shipped = out.extendedText
	assert.ok(shipped.text.includes('@628333'), `shipped text carries the mention it lists: ${shipped.text}`)
	assert.ok(
		(shipped.mentions ?? []).some((m) => m.startsWith('628333@')),
		'the mention list names the person in the shipped text'
	)
})

// ---- HB-1004 addendum 101 ----------------------------------------------------

test('HB-1004 add. 101: throwing String() config values keep their structured refusals', async () => {
	const evil = evilStringify()
	assert.equal(codeOf(() => new PairingMachine({ maxAttempts: evil })), 'session/bad-pairing-config')
	assert.equal(codeOf(() => createClient({ url: 'ws://rig.invalid', pairingMode: evil })), 'config/bad-pairing-mode')
	await assert.rejects(() => fetchLatestWaVersion({ timeoutMs: evil }), hasCode('session/bad-version-options'))
})

// ---- HB-1004 addendum 102 ----------------------------------------------------

test('HB-1004 add. 102: the logout predicate cannot rewrite the close info the loop acts on', async () => {
	const giveUps = []
	const waitings = []
	const handlers = new Map()
	const socket = {
		events: {
			on: (event, fn) => {
				handlers.set(event, fn)
				return () => handlers.delete(event)
			}
		},
		connect: async () => {
			handlers.get('connection')?.({ state: 'open' })
		},
		end: async () => {}
	}
	const manager = createReconnectManager({
		connect: () => socket,
		sleep: async () => {},
		// Batch 3.0.27 (HB-992 add.3): every non-515 cycle
		// charges the attempt budget, so the 503 cycle and
		// the 401 cycle each need one.
		maxAttempts: 2,
		antiBan: { codes: [503], threshold: 1, windowMs: 60_000, cooldownMs: 1 },
		isLoggedOutClose: (info) => {
			const code = info.code
			info.code = 999
			return code === 401
		},
		onGiveUp: (code) => giveUps.push(code),
		onWaiting: (info) => waitings.push(info)
	})
	await manager.start()
	handlers.get('close')?.({ unexpected: true, code: 503 })
	await settle()
	assert.equal(waitings.length, 1, 'anti-ban waiting still sees the real 503')
	handlers.get('close')?.({ unexpected: true, code: 401 })
	await settle()
	assert.deepEqual(giveUps, [401])
	await manager.dispose()
})

// ---- HB-1004 addendum 103 ----------------------------------------------------

test('HB-1004 add. 103: an unprintable pre-key high-water mark stays signal/corrupt-pre-key', async () => {
	class EvilHighWaterStore extends InMemorySignalStore {
		async loadPreKeyHighWater() {
			return evilStringify()
		}
	}
	await assert.rejects(
		() => new EngineSignalProvider(new EvilHighWaterStore()).ownPreKeyBundle({ oneTimeCount: 1 }),
		hasCode('signal/corrupt-pre-key')
	)
})

// ---- HB-1004 addendum 104 ----------------------------------------------------

test('HB-1004 add. 104: unprintable group recovery errors keep their structured context', async () => {
	const evilAttrsNode = { tag: 'group', content: [] }
	Object.defineProperty(evilAttrsNode, 'attrs', {
		get() {
			throw evilMessageError()
		}
	})
	const port = {
		sendNode() {},
		async query() {
			return { tag: 'iq', attrs: { type: 'result' }, content: [evilAttrsNode] }
		},
		onNode: () => () => {},
		state: () => 'open',
		creds: () => ({ me: { id: SELF } })
	}
	const groups = new GroupsService(port, new TypedBus())
	await assert.rejects(
		() => groups.createGroup('Subject', [PEER]),
		(err) => hasCode('groups/invalid-response')(err) && err.context?.recovery === 'fetchAllParticipating'
	)
})

// ---- HB-1004 addendum 105 ----------------------------------------------------

test('HB-1004 add. 105: group encryption-key content and bulk ids are pinned once', async () => {
	let contentReads = 0
	const keyChild = { tag: 'group_encryption_key', attrs: { key_id: '7', key_update_time: '9' } }
	Object.defineProperty(keyChild, 'content', {
		get() {
			contentReads += 1
			return contentReads === 1 ? new Uint8Array([1]) : new Uint8Array([9, 9, 9])
		}
	})
	const parsed = parseGroupNode({
		tag: 'group',
		attrs: { id: GROUP, subject: 'S' },
		content: [{ tag: 'encryption_keys', attrs: {}, content: [keyChild] }]
	})
	assert.deepEqual([...parsed.encryptionKeys.groupEncryptionKey.key], [1])

	const groupNode = (idGetter) => {
		const attrs = {}
		Object.defineProperty(attrs, 'id', { enumerable: true, get: idGetter })
		attrs.subject = 'S'
		return { tag: 'group', attrs, content: [] }
	}
	let secondReads = 0
	const first = groupNode(() => '111@g.us')
	const second = groupNode(() => {
		secondReads += 1
		return secondReads === 1 ? '222@g.us' : '111@g.us'
	})
	const port = {
		sendNode() {},
		async query() {
			return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'groups', attrs: {}, content: [first, second] }] }
		},
		onNode: () => () => {},
		state: () => 'open',
		creds: () => ({ me: { id: SELF } })
	}
	const groups = new GroupsService(port, new TypedBus())
	const all = await groups.fetchAllParticipating()
	assert.deepEqual(Object.keys(all).sort(), ['111@g.us', '222@g.us'])
	assert.equal(all['222@g.us'].id, '222@g.us')
})

// ---- HB-1004 addendum 106 ----------------------------------------------------

test('HB-1004 add. 106: unprintable media failures keep their structured errors', async () => {
	const webp = minimalWebp()
	await assert.rejects(
		() =>
			buildSticker(async () => {
				throw evilMessageError()
			}, webp),
		hasCode('service/sticker-upload-failed')
	)
	assert.equal(codeOf(() => buildMusicAllowlist([evilStringify()])), 'content/music-invalid-allowlist')
	const store = new RecentMessageStore({
		now: () => {
			throw evilMessageError()
		}
	})
	assert.equal(
		codeOf(() => store.remember({ chatId: PEER, id: 'm1', content: { text: 'x' } })),
		'runtime/recent-store-clock-failed'
	)
})

const minimalWebp = () => {
	const vp8l = new Uint8Array(6) /* batch 3.0.25 item 210: VP8L data byte past the header */
	vp8l[0] = 0x2f
	new DataView(vp8l.buffer).setUint32(1, 511 | (511 << 14), true)
	const chunk = new Uint8Array(8 + vp8l.length + (vp8l.length % 2))
	chunk.set([0x56, 0x50, 0x38, 0x4c], 0)
	new DataView(chunk.buffer).setUint32(4, vp8l.length, true)
	chunk.set(vp8l, 8)
	const out = new Uint8Array(12 + chunk.length)
	out.set([0x52, 0x49, 0x46, 0x46], 0)
	new DataView(out.buffer).setUint32(4, 4 + chunk.length, true)
	out.set([0x57, 0x45, 0x42, 0x50], 8)
	out.set(chunk, 12)
	return out
}

// ---- HB-1004 addendum 107 ----------------------------------------------------

test('HB-1004 add. 107: unprintable auth/store config values keep their structured refusals', () => {
	const evil = evilStringify()
	assert.equal(codeOf(() => new BoundedMap({ maxEntries: evil })), 'config/invalid-max-entries')
	assert.equal(codeOf(() => new BoundedMap({ maxEntries: 4, ttlMs: evil })), 'config/invalid-ttl')
	const clocked = new BoundedMap({
		maxEntries: 4,
		ttlMs: 1000,
		now: () => {
			throw evilMessageError()
		}
	})
	assert.equal(codeOf(() => clocked.set('k', 1)), 'config/invalid-clock')
})

// ---- HB-1004 addendum 108 ----------------------------------------------------

test('HB-1004 add. 108: a throwing error code cannot silence the commit-failed event', async () => {
	const evilCodeError = () => {
		const error = new KernelError('store/boom', 'store boom')
		Object.defineProperty(error, 'code', {
			get() {
				throw new Error('code boom')
			}
		})
		return error
	}
	const store = new MemoryMessageStore()
	store.upsert = async () => {
		throw evilCodeError()
	}
	const h = makeMessages({ store })
	try {
		const result = await h.svc.send(PEER, { text: 'halo' })
		assert.ok(result, 'the sent message still resolves after the commit gap')
		assert.equal(h.events.commitFailedAfterSend.length, 1)
		assert.equal(h.events.commitFailedAfterSend[0].code, 'messages/commit-failed')
	} finally {
		await h.svc.dispose()
	}

	const kindHarness = makeMessages({ encryptResult: { kind: evilStringify(), body: new Uint8Array([1]) } })
	try {
		await assert.rejects(() => kindHarness.svc.send(PEER, { text: 'halo' }), hasCode('signal/encrypt-failed'))
	} finally {
		await kindHarness.svc.dispose()
	}
})

// ---- HB-1004 addendum 109 ----------------------------------------------------

test('HB-1004 add. 109: unprintable send-path values keep structured errors and settle', async () => {
	const evil = evilStringify()
	assert.equal(
		codeOf(() => buildMessageProto({ scheduledCallCreation: { scheduledTimestampMs: 1700000000000, callType: evil } })),
		'content/invalid-scheduled-call'
	)
	assert.equal(
		codeOf(() => buildMessageProto({ extendedText: { text: 'hi', mentions: [evil] } })),
		'content/invalid-mentions'
	)

	let calls = 0
	const queue = createSendQueue(
		async () => {
			calls += 1
			return 'ok'
		},
		{
			minDelayMs: 1000,
			sleep: async () => {
				throw evil
			}
		}
	)
	assert.equal(await queue.send(PEER, { text: 'one' }), 'ok')
	await assert.rejects(() => queue.send(PEER, { text: 'two' }), hasCode('runtime/send-queue-wait-failed'))
	assert.equal(calls, 1)
	queue.dispose()

})
