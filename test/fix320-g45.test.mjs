// fix320-g45.test.mjs — batch 3.0.20 group G45 (run-2749,
// focus 0 messages-recv) regressions:
//
//   HB-723 addendum 5 (item 626): emitReceiptUpdate named the
//   member as chat on the direct group form, and a ghost
//   `from` shadowed a valid group `to`.
//   HB-918 addendum 1 (item 627): HistorySyncService.start()
//   never reset the disposed latch, so history sync stayed
//   dead after one disposeAll -> startAll cycle.
//   HB-676 addendum 92 (item 629): a synchronous throw from
//   the host bus emit escaped busEmit/emitService — the
//   decrypt-failure counter never advanced and onContent was
//   skipped behind a landed commit.
//   HB-698 addendum 33 (item 630): a message committed while
//   disposed was never announced — the redelivery after
//   restart only receipted, upsert/onContent lost for good
//   (signal, newsletter and bot-only post-commit sites).
//   HB-723 addendum 6 (item 631): a stated but malformed
//   view-once participant was treated as absent — the notice
//   emitted and the retry receipt left without attribution.
//
// Trials mirror the run-2749 hunt probe facets and fail
// without their fix; controls pin the behaviour that must
// not change. Fully offline against fake ports and buses.

import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { ServiceHost } from '../dist/esm/services/host.js'
import { HistorySyncService } from '../dist/esm/services/history-pipeline.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { encryptMsmsgBotMessage } from '../dist/esm/services/meta-ai.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const MEMBER = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'
const NEWSLETTER = '120363999@newsletter'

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
	const plaintext = opts.plaintext ?? buildMessageProto({ text: 'hi' })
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
			if (!this.handlers.has(tag)) this.handlers.set(tag, new Set())
			this.handlers.get(tag).add(handler)
			return () => { this.handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		},
		creds: () => ({ me: { id: SELF } }),
		inject(node) {
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) handler(node)
		}
	}
}

function makeService(opts = {}) {
	const port = opts.port ?? basePort(opts)
	const bus = opts.bus ?? new TypedBus()
	const ev = { upsert: [], decryptFail: [], escalation: [], receiptUpdate: [], viewOnce: [], metaAi: [], reaction: [], onContent: 0, onContentIds: [] }
	if (typeof bus.on === 'function' && !opts.bus) {
		bus.on('messages.upsert', (event) => ev.upsert.push(event.message))
		bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
		bus.on('messages.decrypt-failure-escalation', (event) => ev.escalation.push(event))
		bus.on('message-receipt.update', (event) => ev.receiptUpdate.push(event))
		bus.on('messages.view-once-unavailable', (event) => ev.viewOnce.push(event))
		bus.on('messages.meta-ai', (event) => ev.metaAi.push(event))
		bus.on('messages.reaction', (event) => ev.reaction.push(event))
	}
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		...(opts.store ? { store: opts.store } : {}),
		...(opts.serviceOptions ?? {})
	})
	service.onContent = (info) => {
		ev.onContent += 1
		ev.onContentIds.push(info.message.id)
	}
	service.start()
	return { port, bus, ev, service }
}

const encNode = (attrs, type = 'msg', body = new Uint8Array([9, 9, 9])) => ({
	tag: 'message',
	attrs,
	content: [{ tag: 'enc', attrs: { v: '2', type }, content: body }]
})
const deliveryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === undefined)
const retryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')

// ---- HB-723 addendum 5: receipt-update group chat derivation -----------------

test('HB-723 addendum 5: receipt update names the group chat on the direct form and past a ghost from (fix320-receipt-update-group-chat-derivation)', async () => {
	// Direct group form, participants child: member in `from`, group in `to`.
	{
		const s = makeService()
		s.port.inject({
			tag: 'receipt',
			attrs: { from: MEMBER, to: GROUP, id: 'M1', type: 'read' },
			content: [{ tag: 'participants', attrs: {}, content: [{ tag: 'participant', attrs: { key: MEMBER, message_id: 'M1' } }] }]
		})
		await settle()
		assert.deepEqual(s.ev.receiptUpdate, [{ receipts: [{ chatId: GROUP, messageId: 'M1', participant: MEMBER, type: 'read' }] }])
		s.service.dispose()
	}
	// Direct group form, stanza-level participant.
	{
		const s = makeService()
		s.port.inject({ tag: 'receipt', attrs: { from: MEMBER, to: GROUP, id: 'M1', type: 'read', participant: MEMBER } })
		await settle()
		assert.equal(s.ev.receiptUpdate.length, 1)
		assert.equal(s.ev.receiptUpdate[0].receipts[0].chatId, GROUP)
		assert.equal(s.ev.receiptUpdate[0].receipts[0].participant, MEMBER)
		s.service.dispose()
	}
	// Ghost `from` must not shadow the valid group `to`.
	{
		const s = makeService()
		s.port.inject({ tag: 'receipt', attrs: { from: '999@evil.example', to: GROUP, id: 'M1', type: 'read', participant: MEMBER } })
		await settle()
		assert.equal(s.ev.receiptUpdate.length, 1)
		assert.equal(s.ev.receiptUpdate[0].receipts[0].chatId, GROUP)
		s.service.dispose()
	}
	// Control: server form (group in `from`) already named the group.
	{
		const s = makeService()
		s.port.inject({ tag: 'receipt', attrs: { from: GROUP, to: SELF, id: 'M1', type: 'read', participant: MEMBER } })
		await settle()
		assert.equal(s.ev.receiptUpdate[0].receipts[0].chatId, GROUP)
		s.service.dispose()
	}
	// Control: a plain 1:1 receipt still names the peer chat.
	{
		const s = makeService()
		s.port.inject({ tag: 'receipt', attrs: { from: PEER, id: 'M2', type: 'read' } })
		await settle()
		assert.deepEqual(s.ev.receiptUpdate, [{ receipts: [{ chatId: PEER, messageId: 'M2', type: 'read' }] }])
		s.service.dispose()
	}
	// Control: no usable candidate at all stays silent.
	{
		const s = makeService()
		s.port.inject({ tag: 'receipt', attrs: { from: '999@evil.example', id: 'M3', type: 'read' } })
		await settle()
		assert.equal(s.ev.receiptUpdate.length, 0)
		s.service.dispose()
	}
})

// ---- HB-918 addendum 1: history restart latch --------------------------------

test('HB-918 addendum 1: history sync resumes after a dispose -> start cycle on the same instance (fix320-history-restart-latch)', async () => {
	const bus = new TypedBus()
	const sets = []
	bus.on('messaging-history.set', (event) => sets.push(event))
	const svc = new HistorySyncService({ bus })
	const host = new ServiceHost()
	host.register(svc)
	const input = () => ({
		notification: { syncType: 0, initialHistBootstrapInlinePayload: new Uint8Array(deflateSync(new Uint8Array(0))) },
		fromMe: true
	})
	await host.startAll()
	assert.equal(await svc.handleNotification(input()), true)
	await host.disposeAll()
	// While disposed the latch still refuses.
	assert.equal(await svc.handleNotification(input()), false)
	await host.startAll()
	assert.equal(host.runningCount, 1)
	assert.equal(await svc.handleNotification(input()), true, 'restarted instance processes again')
	assert.equal(sets.length, 2)
	// The status latches are NOT reset by the minimal fix: the
	// post-restart chunk is not "latest" again.
	assert.equal(sets[0].isLatest, true)
	assert.equal(sets[1].isLatest, false)
	await host.disposeAll()
})

// ---- HB-676 addendum 92: bus emit synchronous throw isolation ----------------

const throwingBus = (throwOn) => {
	const handlers = new Map()
	return {
		on(event, handler) {
			if (!handlers.has(event)) handlers.set(event, new Set())
			handlers.get(event).add(handler)
			return () => { handlers.get(event).delete(handler) } // fix1992: void ack; delete() boolean is a refused primitive ack
		},
		emit(event, payload) {
			if (event === throwOn) throw new Error('bus boom')
			for (const handler of [...(handlers.get(event) ?? [])]) handler(payload)
		}
	}
}

test('HB-676 addendum 92: a synchronously throwing host bus emit cannot stall the pipeline (fix320-busemit-sync-throw-isolation)', async () => {
	// Facet 1: decrypt-failure emit throws — the failure
	// counter must still advance to escalation/reset/retry.
	{
		let resets = 0
		const bus = throwingBus('messages.decrypt-failure')
		const escalations = []
		bus.on('messages.decrypt-failure-escalation', (event) => escalations.push(event))
		const s = makeService({
			bus,
			signal: {
				decryptFromPeer: async () => {
					throw new SignalError('decrypt-failed', 'mac mismatch')
				},
				resetPeer: async () => {
					resets += 1
				}
			}
		})
		for (const id of ['F1', 'F2', 'F3']) {
			s.port.inject(encNode({ from: PEER, id }))
			await settle(70)
		}
		assert.equal(escalations.length, 1)
		assert.equal(resets, 1)
		// fix1758 amendment: below-threshold receipts included —
		// the pipeline still reaches escalation/reset/retry.
		assert.equal(retryReceipts(s.port).length, 3)
		s.service.dispose()
	}
	// Facet 2: upsert emit throws — the commit stands and
	// onContent still fires.
	{
		const bus = throwingBus('messages.upsert')
		const inner = new MemoryMessageStore()
		const s = makeService({ bus, store: inner })
		s.port.inject(encNode({ from: PEER, id: 'U9' }))
		await settle()
		assert.equal(s.ev.onContent, 1)
		assert.ok(inner.get(PEER, 'U9') !== undefined)
		assert.equal(deliveryReceipts(s.port).length, 1)
		s.service.dispose()
	}
	// Facet 3: a service-map emit (reaction) throws — the
	// edit/onContent tail still runs.
	{
		const bus = throwingBus('messages.reaction')
		const s = makeService({
			bus,
			plaintext: buildMessageProto({ reaction: { key: { chat: PEER, id: 'M1', participant: PEER }, text: 'ok' } })
		})
		s.port.inject(encNode({ from: PEER, id: 'R1' }))
		await settle()
		assert.equal(s.ev.onContent, 1, 'onContent survives a throwing service emit')
		s.service.dispose()
	}
	// Control: a normal bus announces everything.
	{
		const s = makeService()
		s.port.inject(encNode({ from: PEER, id: 'U10' }))
		await settle()
		assert.deepEqual(s.ev.upsert.map((message) => message.id), ['U10'])
		assert.equal(s.ev.onContent, 1)
		s.service.dispose()
	}
})

// ---- HB-698 addendum 33: announce owed on redelivery -------------------------

const gatedStore = (inner, gatedId) => {
	let releaseGate
	const gatePromise = new Promise((resolve) => {
		releaseGate = resolve
	})
	const state = { closed: true }
	const store = {
		async upsert(chatId, message) {
			if (state.closed && message.id === gatedId) await gatePromise
			inner.upsert(chatId, message)
		},
		get(chatId, id) {
			return inner.get(chatId, id)
		},
		getInbound(chatId, id) {
			return inner.getInbound(chatId, id)
		}
	}
	return {
		store,
		release() {
			state.closed = false
			releaseGate()
		}
	}
}

test('HB-698 addendum 33: a message committed while disposed is announced on its redelivery (fix320-announce-owed-redelivery)', async () => {
	// Signal path: dispose lands during the commit await, the
	// post-commit check returns, restart + redelivery must
	// announce (upsert + onContent + receipt).
	{
		const inner = new MemoryMessageStore()
		const gate = gatedStore(inner, 'U1')
		const s = makeService({ store: gate.store })
		s.port.inject(encNode({ from: PEER, id: 'U1' }))
		await settle(120)
		s.service.dispose()
		gate.release()
		await settle(150)
		assert.deepEqual(s.ev.upsert.map((message) => message.id), [])
		assert.ok(inner.get(PEER, 'U1') !== undefined, 'commit landed')
		assert.equal(s.ev.onContent, 0)
		s.service.start()
		s.port.inject(encNode({ from: PEER, id: 'U1' }))
		await settle(150)
		assert.deepEqual(s.ev.upsert.map((message) => message.id), ['U1'], 'redelivery announces the owed upsert')
		assert.equal(s.ev.onContent, 1, 'redelivery fires the owed onContent')
		assert.equal(deliveryReceipts(s.port).length, 1)
		// A further redelivery must not announce twice.
		s.port.inject(encNode({ from: PEER, id: 'U1' }))
		await settle(150)
		assert.deepEqual(s.ev.upsert.map((message) => message.id), ['U1'])
		assert.equal(s.ev.onContent, 1)
		s.service.dispose()
	}
	// Control: restart before the gate releases announces on
	// the original delivery (the addendum 4 path).
	{
		const inner = new MemoryMessageStore()
		const gate = gatedStore(inner, 'U1')
		const s = makeService({ store: gate.store })
		s.port.inject(encNode({ from: PEER, id: 'U1' }))
		await settle(120)
		s.service.dispose()
		s.service.start()
		gate.release()
		await settle(150)
		assert.deepEqual(s.ev.upsert.map((message) => message.id), ['U1'])
		assert.equal(s.ev.onContent, 1)
		assert.equal(deliveryReceipts(s.port).length, 1)
		s.service.dispose()
	}
	// Newsletter twin: the channel post-commit site owes the
	// same announce.
	{
		const inner = new MemoryMessageStore()
		const gate = gatedStore(inner, 'N1')
		const s = makeService({ store: gate.store })
		const node = () => ({
			tag: 'message',
			attrs: { from: NEWSLETTER, id: 'N1' },
			content: [{ tag: 'plaintext', attrs: {}, content: buildMessageProto({ text: 'post' }) }]
		})
		s.port.inject(node())
		await settle(120)
		s.service.dispose()
		gate.release()
		await settle(150)
		assert.deepEqual(s.ev.upsert.map((message) => message.id), [])
		assert.ok(inner.get(NEWSLETTER, 'N1') !== undefined, 'channel commit landed')
		s.service.start()
		s.port.inject(node())
		await settle(150)
		assert.deepEqual(s.ev.upsert.map((message) => message.id), ['N1'], 'channel redelivery announces the owed upsert')
		assert.equal(s.ev.onContent, 1)
		s.service.dispose()
	}
	// Bot-only twin: the marker commit lands while disposed;
	// the redelivery owes the meta-ai announce + receipt.
	{
		const secret = new Uint8Array(32).fill(7)
		const inner = new MemoryMessageStore()
		const gate = gatedStore(inner, 'B1')
		const s = makeService({ store: gate.store, serviceOptions: { botMessageSecret: () => secret } })
		const node = () => ({
			tag: 'message',
			attrs: { from: PEER, id: 'B1' },
			content: [
				{
					tag: 'msmsg',
					attrs: {},
					content: encryptMsmsgBotMessage({
						plaintext: buildMessageProto({ text: 'bot hi' }),
						secret,
						iv: new Uint8Array(12).fill(3),
						messageId: 'B1',
						targetJid: SELF
					})
				}
			]
		})
		s.port.inject(node())
		await settle(120)
		s.service.dispose()
		gate.release()
		await settle(150)
		assert.equal(s.ev.metaAi.length, 0)
		assert.equal(deliveryReceipts(s.port).length, 0)
		s.service.start()
		s.port.inject(node())
		await settle(150)
		assert.equal(s.ev.metaAi.length, 1, 'bot redelivery announces the owed payload')
		assert.equal(deliveryReceipts(s.port).length, 1)
		s.service.dispose()
	}
})

// ---- HB-723 addendum 6: stated view-once participant refusal -----------------

test('HB-723 addendum 6: a stated malformed view-once participant refuses the notice (fix320-viewonce-stated-participant-refusal)', async () => {
	for (const participant of ['a b', 'a\u0001b', 'x'.repeat(300), '123@g.us']) {
		const s = makeService({ serviceOptions: { viewOnceResend: true } })
		s.port.inject({ tag: 'notification', attrs: { type: 'view_once_unavailable_fanout', from: GROUP, id: 'V1', participant } })
		await settle()
		assert.equal(s.ev.viewOnce.length, 0, `participant ${JSON.stringify(participant.slice(0, 12))} refuses the notice`)
		assert.equal(retryReceipts(s.port).length, 0)
		s.service.dispose()
	}
	// Control: a valid member participant emits + resends.
	{
		const s = makeService({ serviceOptions: { viewOnceResend: true } })
		s.port.inject({ tag: 'notification', attrs: { type: 'view_once_unavailable_fanout', from: GROUP, id: 'V1', participant: MEMBER } })
		await settle()
		assert.equal(s.ev.viewOnce.length, 1)
		assert.equal(s.ev.viewOnce[0].key.participant, MEMBER)
		assert.equal(retryReceipts(s.port).length, 1)
		assert.equal(retryReceipts(s.port)[0].attrs.participant, MEMBER)
		s.service.dispose()
	}
	// Control: an absent participant still emits (no member named).
	{
		const s = makeService({ serviceOptions: { viewOnceResend: true } })
		s.port.inject({ tag: 'notification', attrs: { type: 'view_once_unavailable_fanout', from: GROUP, id: 'V1' } })
		await settle()
		assert.equal(s.ev.viewOnce.length, 1)
		assert.equal(s.ev.viewOnce[0].key.participant, undefined)
		assert.equal(retryReceipts(s.port).length, 1)
		s.service.dispose()
	}
})
