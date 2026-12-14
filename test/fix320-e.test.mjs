// fix320-e.test.mjs — 3.0.20 batch group E regression tests
// (items 61-80): HB-609 add. 47, HB-899 add. 6, HB-914 add. 3,
// HB-1003 add. 1, HB-698 add. 26, HB-527 add. 3, HB-1012 add. 2,
// HB-975 add. 11, HB-1004 add. 85/86, HB-773 add. 2,
// HB-625 add. 17, HB-657 add. 4, HB-926 add. 1, HB-682 add. 2,
// HB-676 add. 48, HB-984 add. 2, HB-633 add. 6, HB-1015 add. 7,
// HB-646 add. 1. Fully offline (loopback ws server only).

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { WebSocketServer } from 'ws'

import { TypedBus } from '../dist/esm/bus/bus.js'
import {
	BUNDLED_WA_VERSION,
	fetchLatestBaileysVersion,
	fetchLatestWaVersion,
	fetchLatestWaWebVersion
} from '../dist/esm/client/wa-version.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { WsTransport } from '../dist/esm/kernel/transport/ws-transport.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MediaService } from '../dist/esm/services/media.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { ButtonBuilder, CarouselBuilder } from '../dist/esm/services/message-builder.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { createReconnectManager } from '../dist/esm/services/reconnect-manager.js'
import { sendStickerReaction } from '../dist/esm/services/relay-extras.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import {
	makeAuthStateFromStore,
	MemoryAuthKeyValueStore,
	MongoKeyValueStore,
	RedisKeyValueStore,
	SingleFileKeyValueStore,
	SqlKeyValueStore
} from '../dist/esm/store/auth-state.js'

const hasCode = (code) => (error) => error && error.code === code
const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms))
const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const OTHER = '628333@s.whatsapp.net'

const signalStub = (over = {}) => ({
	encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
	encryptForGroup: async () => new Uint8Array([1]),
	createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 1 }),
	processPeerBundle: async () => {},
	decryptFromPeer: async () => {
		throw new SignalError('decrypt-failed', 'bad mac')
	},
	decryptFromGroup: async () => {
		throw new SignalError('decrypt-failed', 'bad mac')
	},
	processGroupDistribution: async () => {},
	resetPeer: async () => {},
	ownPreKeyBundle: async () => undefined,
	identityKeyPair: async () => undefined,
	registrationId: async () => 1,
	peerSessionInfo: async () => undefined,
	...over
})

const makeMessages = (signalOver = {}, options = {}, onNodeImpl) => {
	const bus = new TypedBus()
	const handlers = []
	const sent = []
	const port = {
		onNode: (tag, fn) => {
			handlers.push({ tag, fn })
			if (onNodeImpl) {
				return onNodeImpl(tag, fn, handlers)
			}

			return () => {
				const index = handlers.findIndex((entry) => entry.fn === fn)
				if (index >= 0) {
					handlers.splice(index, 1)
				}
			}
		},
		creds: () => ({ me: { id: SELF } }),
		sendNode: async (node) => {
			sent.push(node)
		},
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		signal: signalStub(signalOver)
	}
	const svc = new MessagesService(port, bus, { sleep: () => Promise.resolve(), ...options })
	const fire = (tag, node) => {
		for (const entry of handlers.filter((candidate) => candidate.tag === tag)) {
			entry.fn(node)
		}
	}

	return { svc, bus, handlers, sent, fire }
}

const msgNode = (from, id, content) => ({ tag: 'message', attrs: { from, id, type: 'text' }, content })
const encNode = () => [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9]) }]

// ---- HB-609 addendum 47 -----------------------------------------------------

test('HB-609 add. 47: a handled history-sync notification is receipted at once and recognised after restart', async () => {
	const historyProto = () => {
		const notification = new ProtoWriter().varintField(6, 3).varintField(7, 1).finish()
		const protocol = new ProtoWriter().varintField(2, 5).bytesField(6, notification).finish()
		return new ProtoWriter().bytesField(12, protocol).finish()
	}
	const store = new MemoryMessageStore()
	let processorCalls = 0
	const options = {
		store,
		historySyncProcessor: {
			handleNotification: async () => {
				processorCalls += 1
				return true
			}
		}
	}
	const first = makeMessages({ decryptFromPeer: async () => historyProto() }, options)
	first.svc.start()
	first.fire('message', msgNode(PEER, 'HIST1', encNode()))
	await tick()
	assert.equal(processorCalls, 1)
	// HB-1035 add. 14: a handled history-sync stanza draws
	// its delivery receipt AND the typed hist_sync receipt.
	const receipts = first.sent.filter((node) => node.tag === 'receipt')
	assert.equal(receipts.length, 2, 'the handled stanza draws its receipts immediately')
	assert.deepEqual(receipts.map((node) => node.attrs.type), [undefined, 'hist_sync'])
	assert.ok(receipts.every((node) => node.attrs.id === 'HIST1' && node.attrs.to === PEER))
	first.fire('message', msgNode(PEER, 'HIST1', encNode()))
	await tick()
	assert.equal(processorCalls, 1, 'the redelivery is deduped')
	first.svc.dispose()

	// Restart over the same durable store: the ratchet key is
	// consumed, so a decrypt would fail — the durable marker
	// must recognise the redelivery before decryption.
	let decryptCalls = 0
	const second = makeMessages(
		{
			decryptFromPeer: async () => {
				decryptCalls += 1
				throw new SignalError('replayed-message', 'consumed')
			}
		},
		options
	)
	const failures = []
	second.bus.on('messages.decrypt-failure', (event) => failures.push(event.code))
	second.svc.start()
	second.fire('message', msgNode(PEER, 'HIST1', encNode()))
	await tick()
	assert.equal(processorCalls, 1, 'the handled notification is not reprocessed after restart')
	assert.equal(decryptCalls, 0, 'the durable marker is recognised before decryption')
	assert.deepEqual(failures, [], 'no decrypt-failure strikes over an already handled notification')
	// The owed receipts are re-sent: delivery + hist_sync
	// (HB-1035 add. 14 facet 1).
	const resent = second.sent.filter((node) => node.tag === 'receipt')
	assert.equal(resent.length, 2, 'the owed receipts are re-sent')
	assert.deepEqual(resent.map((node) => node.attrs.type), [undefined, 'hist_sync'])
	second.svc.dispose()
})

// ---- HB-899 addendum 6 ------------------------------------------------------

test('HB-899 add. 6: start() refuses a non-function unsubscribe instead of leaking the handler', async () => {
	let bad = true
	const { svc, handlers } = makeMessages({}, {}, (tag, fn, list) => {
		if (bad) {
			return 42
		}

		return () => {
			const index = list.findIndex((entry) => entry.fn === fn)
			if (index >= 0) {
				list.splice(index, 1)
			}
		}
	})
	assert.throws(() => svc.start(), hasCode('messages/invalid-input'))
	assert.equal(handlers.length, 1, 'only the first subscription was attempted before the refusal')
	bad = false
	svc.start()
	assert.equal(handlers.filter((entry) => entry.tag === 'receipt').length, 1)
	svc.dispose()
	svc.start()
	assert.equal(handlers.filter((entry) => entry.tag === 'receipt').length, 1, 'a restart never doubles the receipt handler')
	svc.dispose()
})

// ---- HB-914 addendum 3 ------------------------------------------------------

test('HB-914 add. 3: a reaction key.chat unbound from the send target is refused before any frame', async () => {
	const calls = []
	const sender = {
		send: async (jid, content) => {
			calls.push({ jid, keyChat: content.reaction.key.chat })
		}
	}
	await assert.rejects(
		() => sendStickerReaction(sender, PEER, { chat: OTHER, id: 'M1' }, '👍'),
		hasCode('content/sticker-reaction-key-chat-mismatch')
	)
	assert.equal(calls.length, 0, 'nothing reaches the sender port')
	await sendStickerReaction(sender, PEER, { chat: '628222:2@s.whatsapp.net', id: 'M1' }, '👍')
	assert.equal(calls.length, 1, 'a device form of the target chat is bound')

	const { svc, sent } = makeMessages()
	svc.start()
	await assert.rejects(
		() => svc.send(PEER, { reaction: { key: { chat: OTHER, id: 'M2' }, text: '👍' } }),
		hasCode('messages/invalid-input')
	)
	assert.equal(sent.length, 0, 'no frame departs for an unbound reaction')
	await assert.rejects(() => svc.send(PEER, { delete: { key: { chat: OTHER, id: 'M3' } } }), hasCode('messages/invalid-input'))
	assert.equal(sent.length, 0, 'no frame departs for an unbound delete')
	const record = await svc.send(PEER, { reaction: { key: { chat: PEER, id: 'M4' }, text: '👍' } })
	assert.equal(record.chatId, PEER)
	assert.ok(sent.length >= 1, 'a bound reaction still sends')
	svc.dispose()
})

// ---- HB-1003 addendum 1 -----------------------------------------------------

test('HB-1003 add. 1: carousel deferred entries are shape-validated and snapshotted', () => {
	const card = new ButtonBuilder().setBody('b').setImage('https://example.com/i.png').toCard()
	const forged = { content: card.content, imageUrl: card.imageUrl, deferred: [null, { index: 0, kind: 'x', reason: 'r' }] }
	assert.throws(() => new CarouselBuilder().setBody('body').addCard([forged]), hasCode('content/builder-invalid-input'))

	const live = { content: card.content, imageUrl: card.imageUrl, deferred: [{ index: 0, kind: 'x', reason: 'r' }] }
	const builder = new CarouselBuilder().setBody('body').addCard([live])
	live.deferred[0].kind = 'MUTATED'
	const built = builder.build()
	assert.equal(built.deferred.at(-1).kind, 'x', 'a post-addCard mutation cannot rewrite the build')
	const good = new CarouselBuilder().setBody('body').addCard([card]).build()
	assert.ok(Array.isArray(good.deferred), 'a genuine card still builds')
})

// ---- HB-698 addendum 26 -----------------------------------------------------

test('HB-698 add. 26: dispose() inside onSocket never connects the ended socket', async () => {
	let connectCalls = 0
	let endCalls = 0
	let mgr
	mgr = createReconnectManager({
		connect: async () => ({
			events: { on: () => () => {} },
			connect: async () => {
				connectCalls += 1
			},
			end: async () => {
				endCalls += 1
			}
		}),
		onSocket: () => {
			void mgr.dispose()
		}
	})
	await mgr.start()
	await tick(30)
	assert.equal(connectCalls, 0, 'the socket dispose ended is never connected afterwards')
	assert.equal(endCalls, 1)
	assert.equal(mgr.running, false)
})

test('HB-698 add. 26: dispose() inside onWaiting arms no cooldown timer', async () => {
	const timeoutHandles = () => process.getActiveResourcesInfo().filter((entry) => entry === 'Timeout').length
	let factoryCalls = 0
	let mgr
	mgr = createReconnectManager({
		connect: async () => {
			factoryCalls += 1
			let closeHandler
			return {
				events: {
					on: (_event, fn) => {
						closeHandler = fn
						return () => {}
					}
				},
				connect: async () => {
					closeHandler({ unexpected: true, code: 503 })
					throw new Error('drop')
				},
				end: async () => {}
			}
		},
		antiBan: { codes: [503], threshold: 1, windowMs: 600000, cooldownMs: 60000 },
		onWaiting: () => {
			void mgr.dispose()
		}
	})
	const before = timeoutHandles()
	void mgr.start()
	await tick(80)
	assert.equal(factoryCalls, 1)
	assert.equal(mgr.running, false)
	assert.equal(mgr.waiting, undefined)
	assert.equal(timeoutHandles() - before, 0, 'no 60s cooldown timer survives the dispose')
})

// ---- HB-527 addendum 3 ------------------------------------------------------

test('HB-527 add. 3: a partial-frame report with no live socket never kills the next connection', async () => {
	const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
	await new Promise((resolve) => server.on('listening', resolve))
	const url = `ws://127.0.0.1:${server.address().port}`
	try {
		const early = new WsTransport({ url, partialFrameTimeoutMs: 60 })
		early.notePartialFramePending(true)
		await early.connect()
		await tick(180)
		assert.equal(early.state, 'open', 'a report made while idle arms nothing')
		await early.close()
		early.dispose()

		const stale = new WsTransport({ url, partialFrameTimeoutMs: 60 })
		await stale.connect()
		await stale.close()
		stale.notePartialFramePending(true)
		await stale.connect()
		await tick(180)
		assert.equal(stale.state, 'open', 'a stale report from the closed generation arms nothing')
		await stale.close()
		stale.dispose()

		const live = new WsTransport({ url, partialFrameTimeoutMs: 60 })
		const errors = []
		live.onError((error) => errors.push(error.code))
		await live.connect()
		live.notePartialFramePending(true)
		await tick(180)
		assert.equal(live.state, 'closed', 'a report on the live socket still trips the stall timer')
		assert.ok(errors.includes('transport/partial-frame-timeout'))
		live.dispose()
	} finally {
		for (const ws of server.clients) {
			ws.terminate()
		}

		await new Promise((resolve) => server.close(resolve))
	}
})

// ---- HB-1012 addendum 2 -----------------------------------------------------

test('HB-1012 add. 2: zero revisions, first-match shadowing and char-counted caps no longer pass as latest', async () => {
	const resp = (body) => async () => ({ ok: true, status: 200, text: async () => body })
	const floor = { version: [...BUNDLED_WA_VERSION], isLatest: false }

	assert.deepEqual(await fetchLatestWaWebVersion({ fetchImpl: resp('{"client_revision":0}') }), floor)
	assert.deepEqual(await fetchLatestBaileysVersion({ fetchImpl: resp('const version = [0, 0, 0]') }), floor)
	assert.deepEqual(
		await fetchLatestWaVersion({
			fetchImpl: async (url) =>
				url.includes('sw.js')
					? { ok: true, status: 200, text: async () => '{"client_revision":0}' }
					: { ok: false, status: 500, text: async () => '' }
		}),
		floor,
		'the combined answer never sits below the floor labelled latest'
	)
	assert.deepEqual(
		await fetchLatestWaWebVersion({ fetchImpl: resp('{"client_revision":99999999999999999999} {"client_revision":1056665813}') }),
		{ version: [2, 3000, 1056665813], isLatest: true },
		'an unsafe first match does not shadow the valid revision'
	)
	assert.deepEqual(
		await fetchLatestWaWebVersion({ fetchImpl: resp('{"client_revision":1} {"client_revision":1056665813}') }),
		{ version: [2, 3000, 1056665813], isLatest: true },
		'the largest usable revision wins'
	)
	const tail = '{"client_revision":1056665813}'
	const big = 'é'.repeat(4 * 1024 * 1024 - tail.length) + tail
	assert.deepEqual(await fetchLatestWaWebVersion({ fetchImpl: resp(big) }), floor, 'the body cap counts bytes, not characters')
	assert.deepEqual(await fetchLatestWaWebVersion({ fetchImpl: resp('{"client_revision":1056665813}') }), {
		version: [2, 3000, 1056665813],
		isLatest: true
	})
})

// ---- HB-975 addendum 11 -----------------------------------------------------

test('HB-975 add. 11: TypedBus refuses non-function handlers/hooks and non-string events', () => {
	const bus = new TypedBus()
	assert.throws(() => bus.on('a', 'not-a-function'), hasCode('bus/invalid-argument'))
	assert.equal(bus.listenerCount('a'), 0, 'the dead registration is not counted as live')
	assert.throws(() => bus.on(null, () => {}), hasCode('bus/invalid-argument'))
	assert.throws(() => bus.on(123, () => {}), hasCode('bus/invalid-argument'))
	assert.throws(() => bus.on('', () => {}), hasCode('bus/invalid-argument'))
	assert.throws(() => new TypedBus('not-a-function'), hasCode('bus/invalid-argument'))
	let got = 0
	const off = bus.on('a', () => {
		got += 1
	})
	bus.emit('a', 1)
	assert.equal(got, 1)
	assert.equal(bus.listenerErrorCount, 0)
	off()
	assert.equal(bus.listenerCount(), 0)
	bus.dispose()
})

// ---- HB-1004 addendum 85 / HB-773 addendum 2 / HB-625 addendum 17 -----------

const enc = new TextEncoder()
const bundleOf = async (provider) => {
	const raw = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	const identity = await provider.identityKeyPair()
	return {
		registrationId: await provider.registrationId(),
		identityKey: identity.publicKey,
		signedPreKey: { keyId: raw.signedPreKey.keyId, publicKey: raw.signedPreKey.keyPair.publicKey, signature: raw.signedPreKey.signature },
		oneTimePreKey: { keyId: raw.preKeys[0].keyId, publicKey: raw.preKeys[0].keyPair.publicKey }
	}
}

test('HB-1004 add. 85: a throwing stringification never replaces the structured signal error', async () => {
	class EvilStringify extends Error {}
	const evil = {
		toString() {
			throw new EvilStringify('boom')
		},
		valueOf() {
			throw new EvilStringify('boom')
		}
	}
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	await assert.rejects(() => provider.encryptForPeer(evil, enc.encode('x')), hasCode('signal/invalid-peer-id'))
	await assert.rejects(() => provider.createGroupSession(evil), hasCode('signal/invalid-group-id'))
	await assert.rejects(
		() => provider.decryptFromPeer('bob.1', evil, new Uint8Array([0x33, 1, 2, 3])),
		hasCode('signal/unsupported-kind')
	)
	const mem = new InMemorySignalStore()
	await assert.rejects(() => mem.saveRegistrationId(evil), hasCode('signal/invalid-record'))

	class ThrowStore extends InMemorySignalStore {
		async loadSession() {
			const error = new Error('x')
			Object.defineProperty(error, 'message', {
				get() {
					throw new EvilStringify('boom')
				}
			})
			throw error
		}
	}
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	const alice = new EngineSignalProvider(new ThrowStore())
	await alice.processPeerBundle('bob.1', await bundleOf(bob)).catch(() => {})
	await assert.rejects(
		() => alice.encryptForPeer('bob.1', enc.encode('hi')),
		hasCode('signal/store-failed'),
		'the store classification survives an unprintable store error'
	)

	class EvilIdsStore extends InMemorySignalStore {
		async preKeyIds() {
			return [evil]
		}
	}
	await assert.rejects(
		() => new EngineSignalProvider(new EvilIdsStore()).ownPreKeyBundle({ oneTimeCount: 1 }),
		hasCode('signal/corrupt-pre-key')
	)
})

test('HB-773 add. 2: a defined non-positive/non-number operationTimeoutMs is refused, not defaulted', async () => {
	for (const value of ['50', -5, Number.NaN, null, true]) {
		assert.throws(
			() => new EngineSignalProvider(new InMemorySignalStore(), { operationTimeoutMs: value }),
			hasCode('signal/invalid-argument'),
			`operationTimeoutMs ${String(value)} must refuse`
		)
	}

	class SlowStore extends InMemorySignalStore {
		async loadIdentity() {
			await tick(120)
			return super.loadIdentity()
		}
	}
	await assert.rejects(
		() => new EngineSignalProvider(new SlowStore(), { operationTimeoutMs: 50 }).identityKeyPair(),
		hasCode('signal/lock-timeout'),
		'a valid bound still bounds'
	)
	assert.ok(new EngineSignalProvider(new InMemorySignalStore(), {}), 'an omitted value still defaults')
})

test('HB-625 add. 17: both session save boundaries refuse non-JSON/wrong-shaped records and keep the healthy session', async () => {
	const setup = async (store) => {
		const alice = new EngineSignalProvider(store)
		const bob = new EngineSignalProvider(new InMemorySignalStore())
		await alice.processPeerBundle('bob.1', await bundleOf(bob))
		const message = await alice.encryptForPeer('bob.1', enc.encode('hello'))
		await bob.decryptFromPeer('alice.1', message.kind, message.body)
		return alice
	}
	for (const payload of ['not-json-at-all', '{"x":1}', '{"_sessions":{}}', '[1,2,3]']) {
		const store = new InMemorySignalStore()
		const alice = await setup(store)
		await assert.rejects(() => store.saveSession('bob.1', payload), hasCode('signal/invalid-record'), payload)
		const after = await alice.encryptForPeer('bob.1', enc.encode('again'))
		assert.ok(after.kind === 'msg' || after.kind === 'pkmsg', 'the healthy session survives the refused save')
	}

	const store = new InMemorySignalStore()
	const alice = await setup(store)
	const genuine = await store.loadSession('bob.1')
	await store.saveSession('bob.1', genuine)
	assert.ok((await alice.encryptForPeer('bob.1', enc.encode('again'))).kind, 'a genuine record still re-saves')

	const adapter = makeAuthStateFromStore(new MemoryAuthKeyValueStore()).signalStore
	const adapterAlice = await setup(adapter)
	await assert.rejects(() => adapter.saveSession('bob.1', 'not-json-at-all'), hasCode('auth-state/invalid-record'))
	assert.ok((await adapterAlice.encryptForPeer('bob.1', enc.encode('again'))).kind, 'the adapter slot survives too')
})

// ---- HB-657 addendum 4 / HB-926 addendum 1 / HB-682 addendum 2 --------------

const makeNotifications = () => {
	const events = []
	let handler
	const port = {
		onNode: (_tag, fn) => {
			handler = fn
			return () => {}
		}
	}
	const bus = { emit: (name, payload) => events.push([name, payload]) }
	const svc = new NotificationsService(port, bus, {})
	svc.start()
	return {
		events,
		fire: async (node) => {
			handler(node)
			await tick(5)
		}
	}
}
const notif = (attrs, content) => ({ tag: 'notification', attrs, content })

test('HB-657 add. 4: newsletter participant payload fields are bound to their domains and recorded values', async () => {
	const { events, fire } = makeNotifications()
	await fire(
		notif({ from: '120363111@newsletter', id: 'a1', type: 'newsletter', participant: '999888@newsletter' }, [
			{ tag: 'participant', attrs: { action: 'bogus-action', jid: '123456@g.us', role: 'owner-forever' } }
		])
	)
	assert.deepEqual(events, [], 'a wholly ghost payload emits nothing')
	await fire(
		notif({ from: '120363111@newsletter', id: 'a2', type: 'newsletter', participant: SELF }, [
			{ tag: 'participant', attrs: { action: 'add', jid: '123456@g.us', role: 'ADMIN' } }
		])
	)
	// HB-849 addendum 24 (batch 3.0.23): the role is judged
	// case-insensitively and now emitted in the canonical
	// lowercase form the recorded set names.
	assert.deepEqual(events, [
		['newsletter-participants.update', { jid: '120363111@newsletter', action: 'add', new_role: 'admin', author: SELF }]
	])
	events.length = 0
	await fire(
		notif({ from: '120363111@newsletter', id: 'a3', type: 'newsletter', participant: SELF }, [
			{ tag: 'participant', attrs: { action: 'add', jid: PEER, role: 'ADMIN' } }
		])
	)
	assert.deepEqual(events, [
		['newsletter-participants.update', { jid: '120363111@newsletter', action: 'add', user: PEER, new_role: 'admin', author: SELF }]
	])
})

test('HB-926 add. 1: group actor authorPn/authorUsername are bound to their domains', async () => {
	const { events, fire } = makeNotifications()
	await fire(
		notif(
			{
				from: '120363222@g.us',
				id: 'b1',
				type: 'w:gp2',
				participant: '111222@lid',
				participant_pn: '999888@newsletter',
				participant_username: 'victim@g.us'
			},
			[{ tag: 'subject', attrs: { subject: 'New subject' } }]
		)
	)
	assert.deepEqual(events, [['groups.update', { groups: [{ id: '120363222@g.us', subject: 'New subject', author: '111222@lid' }] }]])
	events.length = 0
	await fire(
		notif(
			{
				from: '120363222@g.us',
				id: 'b2',
				type: 'w:gp2',
				participant: '111222@lid',
				participant_pn: SELF,
				participant_username: 'someuser'
			},
			[{ tag: 'subject', attrs: { subject: 'New subject' } }]
		)
	)
	assert.deepEqual(events, [
		['groups.update', { groups: [{ id: '120363222@g.us', subject: 'New subject', author: '111222@lid', authorPn: SELF, authorUsername: 'someuser' }] }]
	])
})

test('HB-682 add. 2: group notification participants are bound to the user domains', async () => {
	const { events, fire } = makeNotifications()
	await fire(
		notif({ from: '120363333@g.us', id: 'c1', type: 'w:gp2', participant: SELF }, [
			{
				tag: 'add',
				attrs: {},
				content: [
					{ tag: 'participant', attrs: { jid: '999888@newsletter' } },
					{ tag: 'participant', attrs: { jid: '120363333@g.us' } },
					{ tag: 'participant', attrs: { phone_number: '777666@newsletter' } }
				]
			},
			{ tag: 'created_membership_requests', attrs: {}, content: [{ tag: 'participant', attrs: { jid: '555444@newsletter' } }] },
			{ tag: 'member_tag', attrs: {}, content: [{ tag: 'participant', attrs: { jid: '120363333@g.us' } }] }
		])
	)
	assert.deepEqual(events, [], 'ghost participants emit nothing on any branch')
	await fire(
		notif({ from: '120363333@g.us', id: 'c2', type: 'w:gp2', participant: SELF }, [
			{
				tag: 'add',
				attrs: {},
				content: [
					{ tag: 'participant', attrs: { jid: '999888@newsletter' } },
					{ tag: 'participant', attrs: { jid: PEER } },
					{ tag: 'participant', attrs: { jid: '333444@lid' } }
				]
			}
		])
	)
	assert.deepEqual(events, [
		['group-participants.update', { id: '120363333@g.us', participants: [PEER, '333444@lid'], action: 'add', author: SELF }]
	])
})

// ---- HB-1004 addendum 86 / HB-676 addendum 48 -------------------------------

const mediaPlain = new Uint8Array([1, 2, 3])
const mediaHash = new Uint8Array(createHash('sha256').update(mediaPlain).digest())
const mediaReq = { url: 'https://mmg.whatsapp.net/x', mediaType: 'image', fileSha256: mediaHash, fileEncSha256: mediaHash }
const mediaResp = (over = {}) => ({
	ok: true,
	status: 200,
	json: async () => ({}),
	arrayBuffer: async () => mediaPlain.buffer.slice(0),
	headers: { get: () => null },
	...over
})
const streamOf = (chunk) =>
	new ReadableStream({
		start(controller) {
			controller.enqueue(chunk)
			controller.close()
		}
	})
const mediaTrial = async (fetchFn, opts = {}) => {
	let fetches = 0
	const service = new MediaService({ query: async () => { throw new Error('no iq') } }, undefined, {
		fetch: async (...args) => {
			fetches += 1
			return fetchFn(...args)
		},
		...opts
	})
	try {
		const result = await service.downloadMedia(mediaReq)
		return { ok: true, length: result.length, bytes: [...result], fetches }
	} catch (error) {
		return { ok: false, code: error && error.code, fetches }
	}
}

test('HB-1004 add. 86: a shadowed chunk byteLength charges the true length', async () => {
	const bigShadow = new Uint8Array(100000).fill(7)
	Object.defineProperty(bigShadow, 'byteLength', { value: 3 })
	const oversize = await mediaTrial(async () => mediaResp({ body: streamOf(bigShadow) }), { maxDownloadBytes: 10000 })
	assert.equal(oversize.code, 'service/media-too-large')
	assert.equal(oversize.fetches, 1, 'the true length trips the cap on the first fetch')

	const smallShadow = new Uint8Array([1, 2, 3])
	Object.defineProperty(smallShadow, 'byteLength', { value: 999999 })
	const small = await mediaTrial(async () => mediaResp({ body: streamOf(smallShadow) }), { maxDownloadBytes: 10000 })
	assert.equal(small.ok, true, 'a 3-byte chunk claiming 999999 is not too large')
	assert.deepEqual(small.bytes, [1, 2, 3])
})

test('HB-676 add. 48: malformed injected-fetch shapes refuse structurally in the body phase', async () => {
	const headersThrow = await mediaTrial(async () =>
		mediaResp({
			headers: {
				get() {
					throw new Error('hdr-boom')
				}
			}
		})
	)
	assert.equal(headersThrow.code, 'service/download-failed')

	const okThrow = await mediaTrial(async () => {
		const response = mediaResp()
		Object.defineProperty(response, 'ok', {
			get() {
				throw new Error('ok-boom')
			}
		})
		return response
	})
	assert.equal(okThrow.code, 'service/download-failed')

	const numericBuffer = await mediaTrial(async () => mediaResp({ body: null, arrayBuffer: async () => 100000 }), {
		maxDownloadBytes: 10000
	})
	assert.equal(numericBuffer.code, 'service/download-failed')
	assert.equal(numericBuffer.fetches, 1)

	const stringChunk = await mediaTrial(async () => mediaResp({ body: streamOf('hello') }))
	assert.equal(stringChunk.code, 'service/download-failed', 'a string chunk is a malformed body, not zero bytes')

	const healthy = await mediaTrial(async () => mediaResp())
	assert.equal(healthy.ok, true)
	assert.deepEqual(healthy.bytes, [1, 2, 3])
})

// ---- HB-984 addendum 2 / HB-633 addendum 6 ----------------------------------

test('HB-984 add. 2: an incomplete first media record no longer shadows a complete sibling', () => {
	const key = new Uint8Array(32).fill(1)
	// The ready verdict requires the media hash beside the
	// key and locator (fix321 media-inspect envelope rules).
	const hash = new Uint8Array(32).fill(5)
	const url = 'https://mmg.whatsapp.net/b'
	const imageFirst = inspectMediaDownload({ imageMessage: { url }, videoMessage: { mediaKey: key, url, fileSha256: hash } })
	assert.equal(imageFirst.status, 'ready')
	assert.equal(imageFirst.mediaType, 'video')
	const instantFirst = inspectMediaDownload({ instantImageMessage: {}, imageMessage: { mediaKey: key, url, fileSha256: hash } })
	assert.equal(instantFirst.status, 'ready')
	assert.equal(instantFirst.mediaType, 'image')
	const documentFirst = inspectMediaDownload({ documentMessage: { mediaKey: key }, stickerMessage: { mediaKey: key, url, fileSha256: hash } })
	assert.equal(documentFirst.status, 'ready')
	assert.equal(documentFirst.mediaType, 'sticker')
	const onlyIncomplete = inspectMediaDownload({ imageMessage: { url } })
	assert.equal(onlyIncomplete.status, 'unavailable')
	assert.equal(onlyIncomplete.reason, 'missing-media-key')
	assert.equal(onlyIncomplete.mediaType, 'image', 'with no complete candidate the first record is still reported')
})

test('HB-633 add. 6: out-of-domain location coordinates are skipped, not reported ready', () => {
	const impossible = inspectMediaDownload({ locationMessage: { degreesLatitude: 999, degreesLongitude: -999 } })
	assert.notEqual(impossible.status, 'ready')
	assert.equal(impossible.location, undefined)
	const shadowed = inspectMediaDownload({
		locationMessage: { degreesLatitude: 999, degreesLongitude: 0 },
		liveLocationMessage: { degreesLatitude: -6.2, degreesLongitude: 106.8 }
	})
	assert.equal(shadowed.status, 'ready')
	assert.deepEqual(shadowed.location, { degreesLatitude: -6.2, degreesLongitude: 106.8 })
	const valid = inspectMediaDownload({ locationMessage: { degreesLatitude: -6.2, degreesLongitude: 106.8 } })
	assert.equal(valid.status, 'ready')
	assert.deepEqual(valid.location, { degreesLatitude: -6.2, degreesLongitude: 106.8 })
})

// ---- HB-1015 addendum 7 / HB-646 addendum 1 ---------------------------------

test('HB-1015 add. 7: a definitive no-write backend ack refuses the save', async () => {
	const mongoNoWrite = new MongoKeyValueStore({
		findOne: async () => null,
		updateOne: async () => ({ acknowledged: true, matchedCount: 0, modifiedCount: 0, upsertedCount: 0 }),
		deleteOne: async () => ({ acknowledged: true, deletedCount: 0 }),
		find: () => ({ toArray: async () => [] })
	})
	await assert.rejects(() => mongoNoWrite.set('k1', 'v1'), hasCode('auth-state/write-failed'))

	const docs = new Map()
	const mongoOk = new MongoKeyValueStore({
		findOne: async ({ _id }) => (docs.has(_id) ? { _id, value: docs.get(_id) } : null),
		updateOne: async (filter, update) => {
			docs.set(filter._id, update.$set.value)
			return { acknowledged: true, matchedCount: 0, upsertedCount: 1 }
		},
		deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
		find: () => ({ toArray: async () => [] })
	})
	await mongoOk.set('k1', 'v1')
	assert.equal(await mongoOk.get('k1'), 'v1')

	const mongoVoid = new MongoKeyValueStore({
		findOne: async ({ _id }) => (docs.has(_id) ? { _id, value: docs.get(_id) } : null),
		updateOne: async (filter, update) => {
			docs.set(filter._id, update.$set.value)
		},
		deleteOne: async () => {},
		find: () => ({ toArray: async () => [] })
	})
	await mongoVoid.set('k2', 'v2')
	assert.equal(await mongoVoid.get('k2'), 'v2', 'a void ack stays accepted')

	const redisNull = new RedisKeyValueStore({
		get: async () => null,
		set: async () => null,
		del: async () => 0,
		keys: async () => []
	})
	await assert.rejects(() => redisNull.set('k1', 'v1'), hasCode('auth-state/write-failed'))

	const sqlDup = new SqlKeyValueStore(
		{
			execute: async () => {},
			query: async () => [
				{ k: 'k1', v: 'first' },
				{ k: 'k1', v: 'second' }
			]
		},
		'sqlite'
	)
	await assert.rejects(() => sqlDup.get('k1'), hasCode('auth-state/corrupt-record'))
	const sqlOne = new SqlKeyValueStore({ execute: async () => {}, query: async () => [{ k: 'k1', v: 'only' }] }, 'sqlite')
	assert.equal(await sqlOne.get('k1'), 'only')
})

test('HB-646 add. 1: a no-op write still tightens the file mode and new directories are owner-only', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'fix320e-'))
	const path = join(dir, 'auth.json')
	writeFileSync(path, JSON.stringify({ version: 1, entries: { 'default:creds': 'secret' } }))
	chmodSync(path, 0o644)
	const store = new SingleFileKeyValueStore(path)
	await store.delete('default:absent')
	assert.equal((statSync(path).mode & 0o777).toString(8), '600', 'the no-op delete tightens the pre-existing file')
	store.dispose()

	const nested = join(dir, 'nested-auth')
	const nestedPath = join(nested, 'auth.json')
	const oldUmask = process.umask(0o022)
	try {
		const nestedStore = new SingleFileKeyValueStore(nestedPath)
		await nestedStore.set('k', 'v')
		nestedStore.dispose()
	} finally {
		process.umask(oldUmask)
	}

	assert.equal((statSync(nested).mode & 0o777).toString(8), '700')
	assert.equal((statSync(nestedPath).mode & 0o777).toString(8), '600')
})
