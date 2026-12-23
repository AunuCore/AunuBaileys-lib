// fix320-g52.test.mjs — batch 3.0.20 group G52 (run-2756,
// focus 0 messages-recv decrypt/retry) regressions:
//
//   HB-684 addendum 4 (item 699): the signal+bot announce
//   sites (main path, pending retry, owed-announce discharge)
//   announced an own-device echo's bot payload as a peer
//   meta-ai message in our own chat — no fromSelf guard, and
//   the raw `from` chat instead of the commit chat.
//   HB-742 addendum 3 (item 700): stanzaByteSize stopped
//   examining children past 8192 and charged the tail a flat
//   128 bytes per child, so large bodies parked in the tail
//   rode the receive queue far past its byte budget.
//   HB-910 addendum 3 (item 701): the encrypted-edit original
//   lookup used the outbound-first get(), so our outbound
//   record under a colliding id shadowed the peer author's
//   inbound record and a legitimate edit was refused.
//   HB-1038 addendum 3 (item 702): the receive-side bare-form
//   mirror filed the device-form record under the bare chat
//   without restamping its chatId (the in-tree store refused
//   it), and the bot-pending flag/map lived only in the
//   device-form slot — a bare-form redelivery receipted the
//   stanza and lost the pending payload.
//
// Trials mirror the run-2756 hunt probe facets and fail
// without their fix; controls pin the behaviour that must
// not change. Fully offline against fake ports and buses.

import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { deriveMessageEditKey } from '../dist/esm/services/message-edit.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER_DEV = '628222:5@s.whatsapp.net'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (pred, label) => {
	for (let i = 0; i < 600; i++) {
		if (pred()) return
		await sleep(5)
	}
	throw new Error(`timeout ${label}`)
}
const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const gate = () => {
	let release
	const promise = new Promise((resolve) => {
		release = resolve
	})
	return { promise, release }
}

function makeService(opts = {}) {
	const signal = {
		decryptBehavior: undefined,
		decryptCalls: 0,
		resetPeer: async () => {},
		peerSessionInfo: async () => undefined,
		encryptForPeer: async (_peer, plaintext) => ({ kind: 'msg', body: plaintext }),
		decryptFromPeer: async (_peer, _kind, body) => {
			signal.decryptCalls += 1
			if (signal.decryptBehavior) return signal.decryptBehavior(body)
			return buildMessageProto({ text: 'halo' })
		},
		processPeerBundle: async () => {},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
		}),
		identityKeyPair: async () => ({ publicKey: pub(12), privateKey: new Uint8Array(32).fill(13) }),
		registrationId: async () => 4242,
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1, 0xaa]), keyId: 1 }),
		processGroupDistribution: async () => {},
		encryptForGroup: async (_group, plaintext) => plaintext,
		decryptFromGroup: async () => buildMessageProto({ text: 'grup' })
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) this.handlers.set(tag, new Set())
			this.handlers.get(tag).add(handler)
			return () => { this.handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		},
		state: () => 'registered',
		creds: () => ({ me: { id: SELF } }),
		query: async () => {
			throw new Error('unused')
		},
		inject(node) {
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) handler(node)
		},
		sendNode(node) {
			this.sent.push(node)
		},
		sendNodeTracked(node) {
			this.sent.push(node)
		}
	}
	const bus = new TypedBus()
	const ev = { decryptFail: [], upsert: [], overflow: [], metaAi: [], updates: [] }
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	bus.on('messages.upsert', (event) => ev.upsert.push(event.message))
	bus.on('messages.receive-queue-overflow', (event) => ev.overflow.push(event))
	bus.on('messages.meta-ai', (event) => ev.metaAi.push(event))
	bus.on('messages.update', (event) => ev.updates.push(event))
	const store = opts.store ?? new MemoryMessageStore()
	const service = new MessagesService(port, bus, { store, sleep: () => Promise.resolve(), ...(opts.serviceOptions ?? {}) })
	service.start()
	return { signal, port, bus, ev, service, store }
}

const deliveryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs.type === undefined)
const botKey = new Uint8Array(32).fill(7)
const enc = new TextEncoder()
const msmsgChild = (id) => ({
	tag: 'msmsg',
	attrs: {},
	content: encryptMsmsgBotMessage({ plaintext: buildMessageProto({ text: 'bot says hi' }), secret: botKey, iv: new Uint8Array(12).fill(3), messageId: id, targetJid: SELF })
})
const encChild = (id) => ({ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: enc.encode(id) })

// ---- HB-684 addendum 4: echo bot announce guard ------------------------------

test('HB-684 addendum 4: an own-device echo bot payload is never announced as peer meta-ai (fix320-echo-bot-announce)', async () => {
	// Trial: decrypted echo (from=SELF, recipient=PEER) with a
	// bot payload beside the ciphertext. The message commits
	// fromMe in the recipient chat; no meta-ai announce may
	// leave, in our own chat or anywhere.
	{
		const s = makeService({ serviceOptions: { botMessageSecret: () => botKey } })
		s.port.inject({ tag: 'message', attrs: { from: SELF, id: 'ECHO1', type: 'text', recipient: PEER }, content: [encChild('ECHO1'), msmsgChild('ECHO1')] })
		await waitFor(() => s.ev.upsert.length === 1, 'echo upsert')
		await sleep(60)
		assert.equal(s.ev.upsert[0].chatId, PEER)
		assert.equal(s.ev.upsert[0].fromMe, true)
		assert.equal(deliveryReceipts(s.port).length, 0, 'an echo draws no receipt')
		assert.equal(s.ev.metaAi.length, 0, 'an echo bot payload is not announced')
		s.service.dispose()
	}
	// Control: an ordinary peer signal+bot stanza still
	// announces, in the peer chat, with its receipt.
	{
		const s = makeService({ serviceOptions: { botMessageSecret: () => botKey } })
		s.port.inject({ tag: 'message', attrs: { from: PEER, id: 'PEER1', type: 'text' }, content: [encChild('PEER1'), msmsgChild('PEER1')] })
		await waitFor(() => s.ev.metaAi.length === 1, 'peer metaAi')
		assert.equal(s.ev.metaAi[0].payload.chatId, PEER)
		assert.equal(deliveryReceipts(s.port).length, 1)
		s.service.dispose()
	}
	// Control: the bot-only echo branch was already guarded.
	{
		const s = makeService({ serviceOptions: { botMessageSecret: () => botKey } })
		s.port.inject({ tag: 'message', attrs: { from: SELF, id: 'ECHO2', type: 'text', recipient: PEER }, content: [msmsgChild('ECHO2')] })
		await sleep(120)
		assert.equal(s.ev.metaAi.length, 0)
		assert.equal(deliveryReceipts(s.port).length, 0)
		s.service.dispose()
	}
	// Trial: echo payload pending (secret absent), then the
	// redelivery after the secret arrives — the pending retry
	// must not announce the echo either.
	{
		let secretReady = false
		const s = makeService({ serviceOptions: { botMessageSecret: () => (secretReady ? botKey : undefined) } })
		const echoNode = { tag: 'message', attrs: { from: SELF, id: 'ECHO3', type: 'text', recipient: PEER }, content: [encChild('ECHO3'), msmsgChild('ECHO3')] }
		s.port.inject(echoNode)
		await waitFor(() => s.ev.upsert.length === 1, 'echo pending upsert')
		await sleep(40)
		assert.equal(s.ev.metaAi.length, 0)
		secretReady = true
		s.port.inject(echoNode)
		await sleep(160)
		assert.equal(s.ev.metaAi.length, 0, 'the pending retry does not announce an echo')
		assert.equal(deliveryReceipts(s.port).length, 0)
		s.service.dispose()
	}
	// Trial: echo committed while disposed — the owed-announce
	// discharge on redelivery upserts the message but must
	// not announce its bot payload.
	{
		const inner = new MemoryMessageStore()
		const commitGate = gate()
		let gateClosed = true
		const gatedStore = {
			async upsert(chatId, message) {
				if (gateClosed && message.id === 'ECHO4') await commitGate.promise
				inner.upsert(chatId, message)
			},
			get(chatId, id) {
				return inner.get(chatId, id)
			},
			getInbound(chatId, id) {
				return inner.getInbound(chatId, id)
			}
		}
		const s = makeService({ store: gatedStore, serviceOptions: { botMessageSecret: () => botKey } })
		const echoNode = { tag: 'message', attrs: { from: SELF, id: 'ECHO4', type: 'text', recipient: PEER }, content: [encChild('ECHO4'), msmsgChild('ECHO4')] }
		s.port.inject(echoNode)
		await sleep(120)
		s.service.dispose()
		gateClosed = false
		commitGate.release()
		await sleep(150)
		assert.equal(s.ev.upsert.length, 0, 'nothing announced while disposed')
		s.service.start()
		s.port.inject(echoNode)
		await waitFor(() => s.ev.upsert.length === 1, 'owed echo upsert')
		await sleep(80)
		assert.equal(s.ev.upsert[0].chatId, PEER)
		assert.equal(s.ev.metaAi.length, 0, 'the owed discharge does not announce an echo payload')
		assert.equal(deliveryReceipts(s.port).length, 0)
		s.service.dispose()
	}
})

// ---- HB-742 addendum 3: receive byte budget tail -----------------------------

test('HB-742 addendum 3: large bodies past the examined-children bound still charge the receive byte budget (fix320-receive-byte-tail)', async () => {
	const tailBody = new Uint8Array(200 * 1024)
	const fatNode = (id, tailFirst) => {
		const tiny = []
		for (let i = 0; i < 8200; i++) tiny.push({ tag: 'x', attrs: {} })
		const tail = []
		for (let i = 0; i < 40; i++) tail.push({ tag: 'y', attrs: {}, content: tailBody })
		const children = tailFirst ? [encChild(id), ...tail, ...tiny] : [encChild(id), ...tiny, ...tail]
		return { tag: 'message', attrs: { from: PEER, id, type: 'text' }, content: children }
	}
	const runFat = async (tailFirst) => {
		const s = makeService()
		const decryptGate = gate()
		let first = true
		s.signal.decryptBehavior = async () => {
			if (first) {
				first = false
				await decryptGate.promise
			}
			return buildMessageProto({ text: 'halo' })
		}
		s.port.inject({ tag: 'message', attrs: { from: PEER, id: 'GATE0', type: 'text' }, content: [encChild('GATE0')] })
		await waitFor(() => s.signal.decryptCalls >= 1, 'gate entered')
		for (let i = 0; i < 10; i++) s.port.inject(fatNode(`FAT${i}`, tailFirst))
		await sleep(80)
		const overflow = s.ev.overflow.length
		decryptGate.release()
		await waitFor(() => s.ev.upsert.length >= 1, 'drain')
		await sleep(250)
		const admitted = s.ev.upsert.length - 1
		s.service.dispose()
		return { admitted, overflow }
	}
	// Trial: the fat bodies sit past the examined bound —
	// the budget must still refuse them while the queue is
	// occupied (retained bytes stay inside the budget).
	{
		const result = await runFat(false)
		assert.equal(result.admitted, 0, 'tail-fat stanzas are refused by the byte budget')
		assert.equal(result.overflow, 10)
	}
	// Control: fat bodies ahead of the bound were already
	// charged and refused.
	{
		const result = await runFat(true)
		assert.equal(result.admitted, 0)
		assert.equal(result.overflow, 10)
	}
	// Control: a stanza past the examined bound with only
	// tiny tail children stays inside the budget and is
	// admitted.
	{
		const s = makeService()
		const tiny = []
		for (let i = 0; i < 8300; i++) tiny.push({ tag: 'x', attrs: {} })
		s.port.inject({ tag: 'message', attrs: { from: PEER, id: 'TINY1', type: 'text' }, content: [encChild('TINY1'), ...tiny] })
		await waitFor(() => s.ev.upsert.length === 1, 'tiny-tail upsert')
		assert.equal(s.ev.overflow.length, 0)
		s.service.dispose()
	}
})

// ---- HB-910 addendum 3: direction-aware edit lookup --------------------------

test('HB-910 addendum 3: a peer edit resolves its inbound original past a colliding outbound record (fix320-edit-shadow-lookup)', async () => {
	const secret = new Uint8Array(32).fill(5)
	const buildEditProto = (originalId, senderJid, editorJid, chat) => {
		const key = deriveMessageEditKey(secret, originalId, senderJid, editorJid)
		const iv = new Uint8Array(12).fill(2)
		const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(iv))
		const ct = Buffer.concat([cipher.update(Buffer.from(buildMessageProto({ text: 'suntingan sah' }))), cipher.final()])
		const payload = new Uint8Array(Buffer.concat([ct, cipher.getAuthTag()]))
		return buildMessageProto({
			secretEncryptedMessage: {
				targetMessageKey: { chat, id: originalId },
				encPayload: payload,
				encIv: iv,
				secretEncType: 2
			}
		})
	}
	const seedInbound = (store) => store.upsert(PEER, { id: 'ORIGX', chatId: PEER, from: PEER, fromMe: false, content: { text: 'asli' }, timestamp: 1, messageSecret: secret })

	// Control: no colliding outbound record — the peer's
	// legitimate edit publishes.
	{
		const store = new MemoryMessageStore()
		seedInbound(store)
		const s = makeService({ store })
		s.signal.decryptBehavior = async () => buildEditProto('ORIGX', PEER, PEER, PEER)
		s.port.inject({ tag: 'message', attrs: { from: PEER, id: 'EDIT1', type: 'text' }, content: [encChild('EDIT1')] })
		await waitFor(() => s.ev.updates.length === 1 || s.ev.decryptFail.length > 0, 'control verdict')
		assert.equal(s.ev.updates.length, 1)
		s.service.dispose()
	}
	// Trial: our outbound record shares the original's id —
	// the peer's legitimate edit must still publish.
	{
		const store = new MemoryMessageStore()
		seedInbound(store)
		store.upsert(PEER, { id: 'ORIGX', chatId: PEER, from: SELF, fromMe: true, content: { text: 'pesan kita' }, timestamp: 2 })
		const s = makeService({ store })
		s.signal.decryptBehavior = async () => buildEditProto('ORIGX', PEER, PEER, PEER)
		s.port.inject({ tag: 'message', attrs: { from: PEER, id: 'EDIT1', type: 'text' }, content: [encChild('EDIT1')] })
		await waitFor(() => s.ev.updates.length === 1 || s.ev.decryptFail.length > 0, 'trial verdict')
		assert.equal(s.ev.updates.length, 1, 'the shadowed legitimate edit publishes')
		assert.equal(s.ev.decryptFail.length, 0)
		s.service.dispose()
	}
	// Control: a peer edit aimed at OUR outbound message
	// (no inbound original) stays refused.
	{
		const store = new MemoryMessageStore()
		store.upsert(PEER, { id: 'ORIGX', chatId: PEER, from: SELF, fromMe: true, content: { text: 'pesan kita' }, timestamp: 2, messageSecret: secret })
		const s = makeService({ store })
		s.signal.decryptBehavior = async () => buildEditProto('ORIGX', SELF, PEER, PEER)
		s.port.inject({ tag: 'message', attrs: { from: PEER, id: 'EDIT1', type: 'text' }, content: [encChild('EDIT1')] })
		await waitFor(() => s.ev.updates.length === 1 || s.ev.decryptFail.length > 0, 'forged verdict')
		assert.equal(s.ev.updates.length, 0, 'a peer cannot edit our message')
		assert.equal(s.ev.decryptFail.length, 1)
		s.service.dispose()
	}
	// Control: our own edit of our own message (echo stanza)
	// still resolves the outbound original and publishes.
	{
		const store = new MemoryMessageStore()
		store.upsert(PEER, { id: 'ORIGX', chatId: PEER, from: SELF, fromMe: true, content: { text: 'pesan kita' }, timestamp: 2, messageSecret: secret })
		const s = makeService({ store })
		s.signal.decryptBehavior = async () => buildEditProto('ORIGX', SELF, SELF, PEER)
		s.port.inject({ tag: 'message', attrs: { from: SELF, id: 'EDIT9', type: 'text', recipient: PEER }, content: [encChild('EDIT9')] })
		await waitFor(() => s.ev.updates.length === 1 || s.ev.decryptFail.length > 0, 'self verdict')
		assert.equal(s.ev.updates.length, 1, 'our own edit publishes')
		s.service.dispose()
	}
})

// ---- HB-1038 addendum 3: bare-form pending visibility ------------------------

test('HB-1038 addendum 3: a device-form commit and its pending bot payload stay visible to a bare-form redelivery (fix320-botpending-bare-form)', async () => {
	// Trial: first delivery in device form with the secret
	// absent (payload pending). The bare slot must hold the
	// mirror record carrying the pending flag, and the
	// bare-form redelivery after the secret arrives must
	// announce the payload instead of receipting it away.
	{
		let secretReady = false
		const store = new MemoryMessageStore()
		const s = makeService({ store, serviceOptions: { botMessageSecret: () => (secretReady ? botKey : undefined) } })
		s.port.inject({ tag: 'message', attrs: { from: PEER_DEV, id: 'PEND1', type: 'text' }, content: [encChild('PEND1'), msmsgChild('PEND1')] })
		await waitFor(() => s.ev.upsert.length === 1, 'first upsert')
		await sleep(40)
		const bareRecord = store.getInbound(PEER, 'PEND1')
		assert.ok(bareRecord !== undefined, 'the bare-form mirror record lands')
		assert.equal(bareRecord.chatId, PEER)
		assert.equal(bareRecord.botMsmsgPending, true, 'the bare slot carries the pending flag')
		secretReady = true
		s.port.inject({ tag: 'message', attrs: { from: PEER, id: 'PEND1', type: 'text' }, content: [encChild('PEND1'), msmsgChild('PEND1')] })
		await waitFor(() => s.ev.metaAi.length === 1, 'bare redelivery metaAi')
		assert.equal(deliveryReceipts(s.port).length, 1)
		// The flag clears in every slot: a further redelivery
		// must not announce the payload a second time.
		s.port.inject({ tag: 'message', attrs: { from: PEER, id: 'PEND1', type: 'text' }, content: [encChild('PEND1'), msmsgChild('PEND1')] })
		await sleep(160)
		assert.equal(s.ev.metaAi.length, 1)
		s.service.dispose()
	}
	// Control: device-form redelivery already retried.
	{
		let secretReady = false
		const store = new MemoryMessageStore()
		const s = makeService({ store, serviceOptions: { botMessageSecret: () => (secretReady ? botKey : undefined) } })
		const node = { tag: 'message', attrs: { from: PEER_DEV, id: 'PEND2', type: 'text' }, content: [encChild('PEND2'), msmsgChild('PEND2')] }
		s.port.inject(node)
		await waitFor(() => s.ev.upsert.length === 1, 'control first upsert')
		await sleep(40)
		secretReady = true
		s.port.inject(node)
		await waitFor(() => s.ev.metaAi.length === 1, 'control metaAi')
		assert.equal(deliveryReceipts(s.port).length, 1)
		s.service.dispose()
	}
	// Trial: restart between deliveries — the bare-form
	// redelivery must find the committed record (no decrypt
	// of the consumed key), announce the payload and
	// re-send the delivery receipt.
	const runRestart = async (redeliverFrom) => {
		const store = new MemoryMessageStore()
		const first = makeService({ store, serviceOptions: { botMessageSecret: () => undefined } })
		first.port.inject({ tag: 'message', attrs: { from: PEER_DEV, id: 'PEND3', type: 'text' }, content: [encChild('PEND3'), msmsgChild('PEND3')] })
		await waitFor(() => first.ev.upsert.length === 1, 'restart first upsert')
		await sleep(40)
		first.service.dispose()
		const second = makeService({ store, serviceOptions: { botMessageSecret: () => botKey } })
		second.signal.decryptBehavior = async () => {
			throw new SignalError('replayed-message', 'message key already used')
		}
		second.port.inject({ tag: 'message', attrs: { from: redeliverFrom, id: 'PEND3', type: 'text' }, content: [encChild('PEND3'), msmsgChild('PEND3')] })
		await sleep(220)
		const result = { metaAi: second.ev.metaAi.length, receipts: deliveryReceipts(second.port).length, failures: second.ev.decryptFail.map((event) => event.code) }
		second.service.dispose()
		return result
	}
	{
		const result = await runRestart(PEER)
		assert.equal(result.metaAi, 1, 'restart + bare redelivery announces the payload')
		assert.equal(result.receipts, 1, 'restart + bare redelivery re-sends the receipt')
		assert.deepEqual(result.failures, [])
	}
	// Control: restart + device-form redelivery.
	{
		const result = await runRestart(PEER_DEV)
		assert.equal(result.metaAi, 1)
		assert.equal(result.receipts, 1)
		assert.deepEqual(result.failures, [])
	}
	// Mirror facet without a bot payload: a plain device-form
	// commit is visible from the bare form after a restart,
	// so its bare redelivery receipts without a decrypt.
	{
		const store = new MemoryMessageStore()
		const first = makeService({ store })
		first.port.inject({ tag: 'message', attrs: { from: PEER_DEV, id: 'PLAIN1', type: 'text' }, content: [encChild('PLAIN1')] })
		await waitFor(() => first.ev.upsert.length === 1, 'plain first upsert')
		await sleep(40)
		assert.ok(store.getInbound(PEER, 'PLAIN1') !== undefined, 'plain bare mirror lands')
		first.service.dispose()
		const second = makeService({ store })
		second.signal.decryptBehavior = async () => {
			throw new SignalError('replayed-message', 'message key already used')
		}
		second.port.inject({ tag: 'message', attrs: { from: PEER, id: 'PLAIN1', type: 'text' }, content: [encChild('PLAIN1')] })
		await sleep(220)
		assert.equal(deliveryReceipts(second.port).length, 1)
		assert.deepEqual(second.ev.decryptFail.map((event) => event.code), [])
		second.service.dispose()
	}
})
