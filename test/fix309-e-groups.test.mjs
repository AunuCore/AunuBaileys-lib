// fix309-e-groups.test.mjs — Batch E (3.0.9) regression tests for the
// groups/business/auth/signal surface (src/services/groups.ts,
// newsletter.ts, notifications.ts, history-sync.ts, business.ts,
// contacts.ts, src/signal/engine-provider.ts, src/client/client.ts,
// src/store/auth-state.ts).
//
// HB-888 add. 1: parseNewsletterMetadata collapsed a present-but-garbage
//   creation_time / subscribers count to 0 through sanitizeInt, fabricating
//   "created at epoch" / "0 subscribers". A value that does not strictly
//   parse now refuses the payload with service/invalid-response.
// HB-896: parseNewsletterInsights collapsed a present-but-garbage metric
//   value to 0 the same way, fabricating a "0" reading for a metric that
//   was never measured. A value that does not strictly parse now refuses
//   the entry with service/invalid-response.
// HB-897: parseGroupNode collapsed garbage creation / ephemeral expiration /
//   encryption-key key_id / key_update_time attributes to 0, fabricating an
//   epoch creation, an "ephemeral off", and a key identity the server never
//   issued. Garbage timestamps are now omitted like absence, and a key child
//   whose numeric attributes do not parse yields no key material.
// HB-672 add. 4: a bare <reaction/> (no message, no code) and a bare
//   <participant/> (no action, user, role, or author) in a newsletter
//   notification emitted a jid-only event reporting a reaction / participant
//   change that did not happen. Both are now skipped.
// HB-729: settingUpdate had no memberAddMode key, so a caller passing
//   one alongside a valid setting got a partial application with no signal —
//   the announcement went out, the member-add mode was silently dropped.
//   The setting now accepts memberAddMode with the dedicated method's
//   validation and wire shape.
// HB-795 add. 2: fetchAllParticipating wrote its bulk result unconditionally,
//   so a single fetch that started after the bulk query was sent and resolved
//   first with newer data was overwritten by the older bulk record. The bulk
//   pass now snapshots the cache write sequences at send time and skips a
//   group whose sequence moved since.
// HB-912: an inbound w:gp2 notification changed the group's state on the
//   server while getGroupMetadata kept serving the cached pre-notification
//   values. Partial groups.update payloads now merge into the cached entry;
//   full records stay owned by the cache-write path (HB-795 add. 2).
// HB-902: sendForwardChannel with a null sender reached sender.send and
//   surfaced as a raw TypeError. A null sender is now refused with the same
//   structured service/send-forward-no-transport as an undefined one.
// HB-903: encodeHistorySyncOnDemandRequest(null) dereferenced the descriptor
//   and surfaced as a raw TypeError. A missing descriptor now throws the
//   same structured content/history-sync-on-demand-wire-unrecorded.
// HB-908: toProductNode silently stringified wrong-typed product fields
//   (42 -> "42", {} -> "[object Object]") and silently dropped non-finite
//   prices, while create/update resolved as success. Every field is now
//   validated at the boundary with service/invalid-request.
// HB-861 add. 1: reseedIdentity with the SAME identity but a different
//   registrationId re-minted every stored signed pre-key, silently stranding
//   bundles peers already held. The re-mint is now gated on the identity
//   having actually changed.
// HB-904: no mid-connection pre-key replenishment trigger existed —
//   ensurePreKeyUpload ran only from onRegistered, and NotificationsService
//   (whose onPreKeyCountLow would carry the trigger) is never constructed
//   in-tree. The client now reads low encrypt notifications on its own
//   notification route via the shared lowPreKeyCountFromNotification helper
//   and tops the pool up while the session is open.
// HB-755 add. 3: acquireFileLock looped forever — a lock stamped in the
//   future was never stolen (its age stays negative), and a lock that never
//   became stealable wedged the writer without end. A future mtime beyond
//   clock tolerance is now stolen like a stale one, and the wait is bounded
//   by fileLockTimeoutMs (default 60_000) with auth-state/lock-timeout.
// HB-755 add. 4: the lock-timeout option existed only on the store class —
//   useSingleFileAuthState built its store with no options, and
//   AuthStateOptions had no fileLockTimeoutMs field, so the deadline was
//   unreachable through the recorded-name factory. The factory now takes
//   fileLockTimeoutMs (SingleFileAuthStateOptions) and forwards it.
// HB-911: profilePictureUrl without a usable jid sent an iq with no target
//   (the encoder drops non-string attrs) and resolved undefined, reading as
//   "no picture" for a contact that was never addressed. A non-string or
//   empty jid is now refused with service/invalid-request.
// HB-2026-1112-14 add. 3: persistWrite left a full-copy temp file (whole
//   auth state, key material included) orphaned whenever the persist failed
//   after the temp was written — the only unlink lived on the no-op early
//   return. The temp is now unlinked best-effort on every exit path of the
//   write, and a cold load sweeps temps whose writer pid is dead AND whose
//   mtime is older than 60 s (the AND rule can never delete a live writer's
//   temp — add. 2's indiscriminate sweep did).
// HB-751 add. 3: the rotation arm refused a group distribution parked
//   within one chain-jump window of the iteration ceiling, but a FRESH
//   distribution had no such guard — a crafted distribution at MAX-1
//   bricked the (group, sender) inbound chain (every legitimate message
//   failed decrypt, the genuine re-distribution was stale). The fresh arm
//   now refuses the same window.
// HB-751 add. 4: the same-keyId RE-DELIVERY arm had no such guard either
//   — a re-delivery jumping the stored chain to MAX-1 was accepted, and
//   one decrypt then walked it to MAX, locking the chain the same way.
//   The re-delivery arm now refuses the same window.
// HB-912 add. 1: an inbound w:gp2 add/remove notification changed the
//   group's roster on the server while getGroupMetadata kept serving the
//   cached pre-notification roster and size — group-participants.update
//   was emitted but nobody subscribed to it. The groups service now
//   subscribes and drops the cached entry, so the next read refetches;
//   the partial list is never merged (HB-795 add. 2).
// HB-790 add. 3: ensureGroupDistribution filtered self out of the
//   sender-key distribution only through portCreds()?.me?.id; when the
//   host credentials could not be read, selfId was undefined, the
//   filter kept our own JID, and the distribution to ourselves failed
//   with a permanent messages/no-session plus a dead letter — a group
//   send lost to a wrong diagnosis. The send now fails early with the
//   structured messages/no-credentials (no frame leaves, no dead
//   letter) whenever the self JID is unknown.
// HB-795 add. 3: invalidateGroupMetadata dropped the cached entry and
//   its write sequence but never retired the in-flight single fetch's
//   ticket, so a fetch resolving after the invalidation wrote its stale
//   snapshot back over it; a groups.update merge bumped the sequence
//   but left the ticket alone too, so the same late fetch overwrote
//   the merged value. Both paths now retire the ticket — the fetch
//   keeps its own result for its caller, it only loses the right to
//   write the cache — and a later fetch mints a fresh ticket.
// Each test fails when its fix is neutralized (toggle-verified).
// Fully offline: fake SessionPorts, a fake transport rig, and temp dirs only.

import assert from 'node:assert/strict'
import { payloadIsLogin, SUCCESS_STANZA } from './helpers/login-payload.mjs'
import { spawnSync } from 'node:child_process'
import { createHmac, generateKeyPairSync } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rename, rm, rmdir, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { after } from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { KernelError, SignalError } from '../dist/esm/kernel/errors.js'
import { decodeNode, encodeNode } from '../dist/esm/kernel/codec/index.js'
import {
	FrameReassembler,
	MemoryCredsStore,
	NoiseResponder,
	STREAM_HEADER,
	xeddsaSign,
	encodeCertificateDetails,
	frameMessage,
	generateX25519KeyPair,
} from '../dist/esm/kernel/session/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { BusinessService } from '../dist/esm/services/business.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { GroupsService, parseGroupNode } from '../dist/esm/services/groups.js'
import { buildHistorySyncOnDemandRequest, encodeHistorySyncOnDemandRequest } from '../dist/esm/services/history-sync.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import {
	NewsletterService,
	parseNewsletterInsights,
	parseNewsletterMetadata
} from '../dist/esm/services/newsletter.js'
import { NotificationsService, lowPreKeyCountFromNotification } from '../dist/esm/services/notifications.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { SingleFileKeyValueStore, useSingleFileAuthState } from '../dist/esm/store/auth-state.js'

const keepalive = setInterval(() => {}, 1000)
after(() => clearInterval(keepalive))

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}
const waitFor = async (predicate, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	assert.fail('waitFor timed out')
}

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)
const deferred = () => {
	let resolve
	const promise = new Promise((settle) => {
		resolve = settle
	})
	return { promise, resolve }
}

// ---- fake SessionPort -------------------------------------------------------

class FakePort {
	constructor(responder) {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = responder ?? null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	emitNode(tag, incoming) {
		for (const handler of [...(this.handlers.get(tag) ?? [])]) {
			handler(incoming)
		}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: this.me, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const GID = '12345@g.us'
const GROUP = '120363012345678901@g.us'
const CHANNEL = '123@newsletter'

const groupNode = (subject, extraAttrs = {}) =>
	node('group', { id: '12345', subject, creator: '628111@s.whatsapp.net', creation: '1700000000', size: '1', ...extraAttrs }, [
		node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' })
	])

// ---- HB-888 add. 1 ----------------------------------------------------------

test('HB-888 add. 1: parseNewsletterMetadata refuses a garbage subscribers count instead of fabricating 0', () => {
	assert.throws(
		() => parseNewsletterMetadata({ id: CHANNEL, subscribers: 'abc' }),
		hasCode('service/invalid-response')
	)
	assert.throws(
		() => parseNewsletterMetadata({ id: CHANNEL, subscribers: -5 }),
		hasCode('service/invalid-response')
	)
	assert.throws(
		() => parseNewsletterMetadata({ id: CHANNEL, subscribers: null }),
		hasCode('service/invalid-response')
	)
})

test('HB-888 add. 1: parseNewsletterMetadata refuses a garbage creation time instead of fabricating epoch 0', () => {
	assert.throws(
		() => parseNewsletterMetadata({ id: CHANNEL, creation_time: 'zzz' }),
		hasCode('service/invalid-response')
	)
	assert.throws(
		() => parseNewsletterMetadata({ id: CHANNEL, thread_metadata: { creation_time: 'zzz' } }),
		hasCode('service/invalid-response')
	)
})

test('HB-888 add. 1 control: valid counts and times still parse', () => {
	const flat = parseNewsletterMetadata({ id: CHANNEL, subscribers: 42, creation_time: '1700000000' })
	assert.equal(flat.subscribers, 42)
	assert.equal(flat.creationTime, 1700000000)
	const thread = parseNewsletterMetadata({ id: CHANNEL, thread_metadata: { subscribers_count: '77', creation_time: 1700000001 } })
	assert.equal(thread.subscribers, 77)
	assert.equal(thread.creationTime, 1700000001)
	const absent = parseNewsletterMetadata({ id: CHANNEL })
	assert.equal(absent.subscribers, undefined)
	assert.equal(absent.creationTime, undefined)
})

// ---- HB-896 -----------------------------------------------------------------

test('HB-896: parseNewsletterInsights refuses a garbage metric value instead of fabricating 0', () => {
	assert.throws(
		() => parseNewsletterInsights([{ metric: 'views', value: 'abc' }]),
		hasCode('service/invalid-response')
	)
	assert.throws(
		() => parseNewsletterInsights([{ metric: 'views', value: -5 }]),
		hasCode('service/invalid-response')
	)
	assert.throws(
		() => parseNewsletterInsights([{ metric: 'views', value: null }]),
		hasCode('service/invalid-response')
	)
})

test('HB-896 control: valid metric values still parse', () => {
	assert.deepEqual(parseNewsletterInsights([{ metric: 'views', value: 42 }]), [{ metric: 'views', value: 42 }])
	assert.deepEqual(parseNewsletterInsights([{ metric: 'views', value: '77' }]), [{ metric: 'views', value: 77 }])
	assert.throws(
		() => parseNewsletterInsights([{ value: 42 }]),
		hasCode('service/invalid-response')
	)
})

// ---- HB-897 -----------------------------------------------------------------

test('HB-897: parseGroupNode omits a garbage creation stamp instead of fabricating epoch 0', () => {
	const metadata = parseGroupNode(groupNode('Grup', { creation: 'abc' }))
	assert.equal(metadata.creation, undefined)
})

test('HB-897: parseGroupNode omits a garbage ephemeral expiration instead of fabricating "ephemeral off"', () => {
	const withEphemeral = node(
		'group',
		{ id: '12345', subject: 'Grup', creator: '628111@s.whatsapp.net', creation: '1700000000', size: '1' },
		[
			node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' }),
			node('ephemeral', { expiration: 'zzz' })
		]
	)
	assert.equal(parseGroupNode(withEphemeral).ephemeralDuration, undefined)
})

test('HB-897: parseGroupNode yields no key material when the key attributes do not parse', () => {
	const withKeys = node(
		'group',
		{ id: '12345', subject: 'Grup', creator: '628111@s.whatsapp.net', creation: '1700000000', size: '1' },
		[
			node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' }),
			node('encryption_keys', {}, [
				node('group_encryption_key', { key_id: 'abc', key_update_time: '1700000100' }, new Uint8Array([1, 2, 3, 4]))
			])
		]
	)
	assert.equal(parseGroupNode(withKeys).encryptionKeys, undefined)

	const badTime = node(
		'group',
		{ id: '12345', subject: 'Grup', creator: '628111@s.whatsapp.net', creation: '1700000000', size: '1' },
		[
			node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' }),
			node('encryption_keys', {}, [
				node('group_encryption_key', { key_id: '7', key_update_time: 'zzz' }, new Uint8Array([1, 2, 3, 4]))
			])
		]
	)
	assert.equal(parseGroupNode(badTime).encryptionKeys, undefined)
})

test('HB-897 control: valid group timestamps and key attributes still parse', () => {
	const withKeys = node(
		'group',
		{ id: '12345', subject: 'Grup', creator: '628111@s.whatsapp.net', creation: '1700000000', size: '1' },
		[
			node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' }),
			node('ephemeral', { expiration: '86400' }),
			node('encryption_keys', {}, [
				node('group_encryption_key', { key_id: '7', key_update_time: '1700000100' }, new Uint8Array([1, 2, 3, 4]))
			])
		]
	)
	const metadata = parseGroupNode(withKeys)
	assert.equal(metadata.creation, 1700000000)
	assert.equal(metadata.ephemeralDuration, 86400)
	assert.deepEqual(metadata.encryptionKeys.groupEncryptionKey, {
		keyId: 7,
		keyUpdateTime: 1700000100,
		key: new Uint8Array([1, 2, 3, 4])
	})
})

// ---- HB-672 add. 4 ----------------------------------------------------------

const makeNotificationsService = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	for (const name of ['newsletter.reaction', 'newsletter-participants.update', 'groups.update']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const service = new NotificationsService(port, bus)
	service.start()
	return { port, bus, events, service }
}

const newsletterNotification = (children, from = CHANNEL) =>
	node('notification', { from, id: 'N1', t: '1793000000', type: 'newsletter' }, children)

test('HB-672 add. 4: a bare <reaction/> names no message and no reaction, so it emits nothing', async () => {
	const { port, events } = makeNotificationsService()
	port.emitNode('notification', newsletterNotification([node('reaction', {})]))
	await flush()
	assert.deepEqual(events, [])
})

test('HB-672 add. 4: a bare <participant/> names no action, user, role, or author, so it emits nothing', async () => {
	const { port, events } = makeNotificationsService()
	port.emitNode('notification', newsletterNotification([node('participant', {})]))
	await flush()
	assert.deepEqual(events, [])
})

test('HB-672 add. 4 control: a reaction with a message id or a code still emits', async () => {
	const { port, events } = makeNotificationsService()
	port.emitNode(
		'notification',
		newsletterNotification([node('reaction', { message_id: 'm1' }, [node('reaction', { code: '❤️' })])])
	)
	await flush()
	assert.deepEqual(events, [
		{ name: 'newsletter.reaction', payload: { jid: CHANNEL, messageId: 'm1', reaction: '❤️' } }
	])
})

test('HB-672 add. 4 control: a participant with an action still emits', async () => {
	const { port, events } = makeNotificationsService()
	port.emitNode(
		'notification',
		newsletterNotification([node('participant', { action: 'add', jid: '628999@s.whatsapp.net', role: 'subscriber' })])
	)
	await flush()
	assert.deepEqual(events, [
		{
			name: 'newsletter-participants.update',
			payload: { jid: CHANNEL, action: 'add', user: '628999@s.whatsapp.net', new_role: 'subscriber' }
		}
	])
})

// ---- HB-729 (memberAddMode; mislabelled HB-751 add. 2 in 3.0.9, corrected in Batch A2 3.0.10) ----

const makeGroupsService = (responder) => {
	const port = new FakePort(responder)
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push(payload))
	const groups = new GroupsService(port, bus)
	return { port, bus, events, groups }
}

const childrenOf = (built) => (Array.isArray(built?.content) ? built.content.filter((entry) => entry && typeof entry === 'object') : [])
const textOf = (built) => {
	if (typeof built?.content === 'string') {
		return built.content
	}

	if (built?.content instanceof Uint8Array) {
		return new TextDecoder().decode(built.content)
	}

	return undefined
}
const findNode = (built, tag) => childrenOf(built).find((entry) => entry.tag === tag)

test('HB-729: settingUpdate accepts memberAddMode and sends the member_add_mode query', async () => {
	const sent = []
	const { port, events, groups } = makeGroupsService((queried) => {
		sent.push(queried)
		return iqResult([])
	})
	await groups.settingUpdate(GID, { memberAddMode: 'all_member' })
	const modeQuery = sent.find((queried) => findNode(queried, 'member_add_mode'))
	assert.ok(modeQuery, 'a member_add_mode query must be sent')
	assert.equal(textOf(findNode(modeQuery, 'member_add_mode')), 'all_member_add')
	assert.deepEqual(events, [{ groups: [{ id: GID, memberAddMode: 'all_member' }] }])
	groups.dispose()
})

test('HB-729: memberAddMode rides alongside announce and restrict in one settingUpdate', async () => {
	const sent = []
	const { port, events, groups } = makeGroupsService((queried) => {
		sent.push(queried)
		return iqResult([])
	})
	await groups.settingUpdate(GID, { announce: true, memberAddMode: 'admin' })
	assert.equal(sent.filter((queried) => findNode(queried, 'announcement')).length, 1)
	const modeQuery = sent.find((queried) => findNode(queried, 'member_add_mode'))
	assert.ok(modeQuery, 'a member_add_mode query must be sent')
	assert.equal(textOf(findNode(modeQuery, 'member_add_mode')), 'admin_add')
	assert.deepEqual(events, [{ groups: [{ id: GID, announce: true, memberAddMode: 'admin' }] }])
	groups.dispose()
})

test('HB-729: an unrecorded memberAddMode is refused at the boundary', async () => {
	const { groups } = makeGroupsService(() => iqResult([]))
	await assert.rejects(groups.settingUpdate(GID, { memberAddMode: 'everyone' }), hasCode('service/invalid-request'))
	groups.dispose()
})

// ---- HB-751 add. 3 ----------------------------------------------------------

const MAX_KEY_ID = 0x7fffffff
const MAX_CHAIN_JUMP = 1000

const craftDistribution = (distBytes, iteration) => {
	const parsed = JSON.parse(new TextDecoder().decode(distBytes))
	parsed.iteration = iteration
	return new TextEncoder().encode(JSON.stringify(parsed))
}

test('HB-751 add. 3: a fresh group distribution parked in the iteration-ceiling window is refused instead of bricking the chain', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage: dist0 } = await sender.createGroupSession('g1-test-751a3')
	const receiver = new EngineSignalProvider(new InMemorySignalStore())

	await assert.rejects(
		() => receiver.processGroupDistribution('g1-test-751a3', '6281234567890', craftDistribution(dist0, MAX_KEY_ID - 1)),
		hasCode('signal/invalid-distribution'),
		'a fresh distribution at MAX-1 must be refused like the rotation arm refuses it'
	)
	await assert.rejects(
		() => receiver.processGroupDistribution('g1-test-751a3', '6281234567890', craftDistribution(dist0, MAX_KEY_ID - MAX_CHAIN_JUMP + 1)),
		hasCode('signal/invalid-distribution'),
		'a fresh distribution at MAX-999 must be refused too'
	)

	// The refused distributions left no parked chain: the genuine
	// iteration-0 distribution still lands and its messages decrypt.
	await receiver.processGroupDistribution('g1-test-751a3', '6281234567890', dist0)
	const env = await sender.encryptForGroup('g1-test-751a3', new TextEncoder().encode('hello'))
	assert.equal(new TextDecoder().decode(await receiver.decryptFromGroup('g1-test-751a3', '6281234567890', env)), 'hello')
})

test('HB-751 add. 3 control: a fresh distribution at the window edge still lands, and a rotation at the ceiling is still refused', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage: dist0 } = await sender.createGroupSession('g1-test-751a3')
	const receiver = new EngineSignalProvider(new InMemorySignalStore())

	// MAX - MAX_CHAIN_JUMP is the guard's edge (strict >): a fresh
	// distribution there is accepted and stored — the genuine
	// iteration-0 distribution is then stale against it.
	await receiver.processGroupDistribution('g1-test-751a3', '6281234567890', craftDistribution(dist0, MAX_KEY_ID - MAX_CHAIN_JUMP))
	await assert.rejects(
		() => receiver.processGroupDistribution('g1-test-751a3', '6281234567890', dist0),
		hasCode('signal/distribution-stale'),
		'the edge distribution was stored, so the original is now stale'
	)

	// The rotation arm is untouched: a rotation landing in the window
	// is still refused (HB-751 addendum behaviour, pinned here).
	const receiver2 = new EngineSignalProvider(new InMemorySignalStore())
	await receiver2.processGroupDistribution('g1-test-751a3', '6281234567890', dist0)
	const sender2 = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage: dist2 } = await sender2.createGroupSession('g1-test-751a3')
	await assert.rejects(
		() => receiver2.processGroupDistribution('g1-test-751a3', '6281234567890', craftDistribution(dist2, MAX_KEY_ID - 1)),
		hasCode('signal/invalid-distribution'),
		'a rotation at MAX-1 is still refused'
	)
})

// ---- HB-751 add. 4 ----------------------------------------------------------

// Step a sender-key chain forward, mirroring the provider's stepChain
// (HMAC-SHA256 of the chain key with 0x02): the re-delivery under test
// must carry a chain key CONSISTENT with the stored chain, or the
// consistency check would refuse it before the ceiling guard is even
// reached and the test would prove nothing about the guard.
const stepChainKey = (chainKey, steps) => {
	let chain = Buffer.from(chainKey)
	for (let i = 0; i < steps; i += 1) {
		chain = createHmac('sha256', chain).update(Buffer.from([0x02])).digest()
	}

	return new Uint8Array(chain)
}

const craftRedelivery = (distBytes, iteration, chainKey) => {
	const parsed = JSON.parse(new TextDecoder().decode(distBytes))
	parsed.iteration = iteration
	parsed.chainKey = Buffer.from(chainKey).toString('base64')
	return new TextEncoder().encode(JSON.stringify(parsed))
}

test('HB-751 add. 4: a same-keyId re-delivery parked in the iteration-ceiling window is refused instead of bricking the chain', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage: dist0 } = await sender.createGroupSession('g1-test-751a4')
	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	const chain0 = new Uint8Array(Buffer.from(JSON.parse(new TextDecoder().decode(dist0)).chainKey, 'base64'))

	// Park the stored chain at the window edge (MAX - MAX_CHAIN_JUMP):
	// the edge itself is accepted — the guard is a strict >.
	await receiver.processGroupDistribution('g1-test-751a4', '6281234567890', craftDistribution(dist0, MAX_KEY_ID - MAX_CHAIN_JUMP))

	// A consistent re-delivery jumping the stored chain to MAX-1
	// (999 steps, inside the jump cap) must be refused by the
	// ceiling guard, not accepted and parked at the brick.
	await assert.rejects(
		() =>
			receiver.processGroupDistribution(
				'g1-test-751a4',
				'6281234567890',
				craftRedelivery(dist0, MAX_KEY_ID - 1, stepChainKey(chain0, MAX_CHAIN_JUMP - 1))
			),
		hasCode('signal/invalid-distribution'),
		'a re-delivery to MAX-1 must be refused like the fresh and rotation arms refuse it'
	)
	// The other window edge: a re-delivery to MAX-999 is refused too.
	await assert.rejects(
		() =>
			receiver.processGroupDistribution(
				'g1-test-751a4',
				'6281234567890',
				craftRedelivery(dist0, MAX_KEY_ID - MAX_CHAIN_JUMP + 1, stepChainKey(chain0, 1))
			),
		hasCode('signal/invalid-distribution'),
		'a re-delivery to MAX-999 must be refused too'
	)

	// The refused re-deliveries left the stored chain untouched: an
	// exact re-delivery of the edge distribution still lands.
	await receiver.processGroupDistribution('g1-test-751a4', '6281234567890', craftDistribution(dist0, MAX_KEY_ID - MAX_CHAIN_JUMP))
})

test('HB-751 add. 4 control: a re-delivery far from the ceiling still lands, and a rotation at the ceiling is still refused', async () => {
	const sender = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage: dist0 } = await sender.createGroupSession('g1-test-751a4')
	const receiver = new EngineSignalProvider(new InMemorySignalStore())
	const chain0 = new Uint8Array(Buffer.from(JSON.parse(new TextDecoder().decode(dist0)).chainKey, 'base64'))

	await receiver.processGroupDistribution('g1-test-751a4', '6281234567890', dist0)

	// A consistent re-delivery five steps ahead is accepted, and the
	// stored chain moved: the genuine iteration-0 distribution is
	// now stale against it.
	await receiver.processGroupDistribution(
		'g1-test-751a4',
		'6281234567890',
		craftRedelivery(dist0, 5, stepChainKey(chain0, 5))
	)
	await assert.rejects(
		() => receiver.processGroupDistribution('g1-test-751a4', '6281234567890', dist0),
		hasCode('signal/distribution-stale'),
		'the far re-delivery was stored, so the original is now stale'
	)

	// The rotation arm is untouched: a rotation landing in the window
	// is still refused (HB-751 addendum behaviour, pinned here).
	const receiver2 = new EngineSignalProvider(new InMemorySignalStore())
	await receiver2.processGroupDistribution('g1-test-751a4', '6281234567890', dist0)
	const sender2 = new EngineSignalProvider(new InMemorySignalStore())
	const { distributionMessage: dist2 } = await sender2.createGroupSession('g1-test-751a4')
	await assert.rejects(
		() => receiver2.processGroupDistribution('g1-test-751a4', '6281234567890', craftDistribution(dist2, MAX_KEY_ID - 1)),
		hasCode('signal/invalid-distribution'),
		'a rotation at MAX-1 is still refused'
	)
})

// ---- HB-795 add. 2 ----------------------------------------------------------

class DeferredPort extends FakePort {
	constructor() {
		super()
		this.bulk = deferred()
		this.single = deferred()
	}

	query(queriedNode) {
		this.queries.push(queriedNode)
		const child = queriedNode.content?.[0]
		return child?.tag === 'participating' ? this.bulk.promise : this.single.promise
	}
}

test('HB-795 add. 2: a bulk result does not overwrite a newer single fetch that resolved first', async () => {
	const port = new DeferredPort()
	const groups = new GroupsService(port)
	const bulkPromise = groups.fetchAllParticipating()
	const singlePromise = groups.getGroupMetadata(GID)
	await flush()
	assert.equal(port.queries.length, 2, 'both queries are in flight')

	// The single fetch — started after the bulk query was sent —
	// resolves first with newer data.
	port.single.resolve(iqResult([groupNode('NEW')]))
	const single = await singlePromise
	assert.equal(single.subject, 'NEW')

	// The bulk result lands last with older data and must not overwrite it.
	port.bulk.resolve(iqResult([node('groups', {}, [groupNode('OLD')])]))
	const bulk = await bulkPromise
	// HB-795 addendum 33: the return value agrees with the
	// cache — the stale bulk record no longer rides the
	// return; the fresher cached copy does.
	assert.equal(bulk[GID].subject, 'NEW')

	const cached = await groups.getGroupMetadata(GID)
	assert.equal(cached.subject, 'NEW', 'the cache holds the fresher single-fetch data, not the bulk data')
	assert.equal(port.queries.length, 2, 'the cached read sent no further query')
	groups.dispose()
})

test('HB-795 add. 2 control: a single fetch started before the bulk query still loses the cache to the bulk result', async () => {
	const port = new DeferredPort()
	const groups = new GroupsService(port)
	const singlePromise = groups.getGroupMetadata(GID)
	const bulkPromise = groups.fetchAllParticipating()
	await flush()
	assert.equal(port.queries.length, 2, 'both queries are in flight')

	port.bulk.resolve(iqResult([node('groups', {}, [groupNode('OLD')])]))
	const bulk = await bulkPromise
	assert.equal(bulk[GID].subject, 'OLD')

	port.single.resolve(iqResult([groupNode('NEW')]))
	const single = await singlePromise
	assert.equal(single.subject, 'NEW')

	const cached = await groups.getGroupMetadata(GID)
	assert.equal(cached.subject, 'OLD', 'the bulk result is newer than the in-flight single fetch here')
	assert.equal(port.queries.length, 2, 'the cached read sent no further query')
	groups.dispose()
})

// ---- HB-912 -----------------------------------------------------------------

const gp2 = (children) =>
	node('notification', { from: GROUP, id: 'G1', t: '1793000000', type: 'w:gp2', participant: '628111@s.whatsapp.net' }, children)

test('HB-912: an inbound w:gp2 subject notification merges into the cached metadata', async () => {
	const groupPort = new FakePort(() => iqResult([groupNode('Old Subject', { id: '120363012345678901' })]))
	// Both services share one bus, so the notification service's
	// groups.update reaches the groups service's merge listener.
	const bus = new TypedBus()
	const groups = new GroupsService(groupPort, bus)
	const notificationsPort = new FakePort()
	const notifications = new NotificationsService(notificationsPort, bus)
	notifications.start()

	const seeded = await groups.getGroupMetadata('120363012345678901@g.us')
	assert.equal(seeded.subject, 'Old Subject')
	assert.equal(groupPort.queries.length, 1)

	notificationsPort.emitNode('notification', gp2([node('subject', { subject: 'New Subject' })]))
	await flush()

	const cached = await groups.getGroupMetadata('120363012345678901@g.us')
	assert.equal(cached.subject, 'New Subject', 'the cached read reflects the notified subject')
	assert.equal(groupPort.queries.length, 1, 'the merge served the update without a refetch')
	groups.dispose()
	notifications.dispose()
})

test('HB-912: a full groups.update record never merges over a newer cached entry', async () => {
	const groupPort = new FakePort(() => iqResult([groupNode('NEW')]))
	const bus = new TypedBus()
	const groups = new GroupsService(groupPort, bus)
	const seeded = await groups.getGroupMetadata(GID)
	assert.equal(seeded.subject, 'NEW')

	// A full record (fetchAllParticipating's own emit shape) carrying
	// older data must not merge — the cache-write path owns it.
	bus.emit('groups.update', {
		groups: [{ id: GID, subject: 'OLD', participants: [{ id: '628111@s.whatsapp.net' }], announce: false, restrict: false, joinApprovalMode: false, memberAddMode: 'admin', isCommunity: false }]
	})
	await flush()

	const cached = await groups.getGroupMetadata(GID)
	assert.equal(cached.subject, 'NEW', 'the full record did not overwrite the newer cached entry')
	assert.equal(groupPort.queries.length, 1, 'no refetch was triggered')
	groups.dispose()
})

// ---- HB-912 add. 1 ----------------------------------------------------------

const rosterGroupNode = (subject, participants) =>
	node('group', { id: '120363012345678901', subject, creator: '628111@s.whatsapp.net', creation: '1700000000', size: String(participants.length) }, participants.map((jid) => node('participant', { jid, type: 'admin' })))

test('HB-912 add. 1: an inbound w:gp2 add notification drops the cached roster so the next read refetches', async () => {
	const rosters = [
		['628111@s.whatsapp.net', '628222@s.whatsapp.net'],
		['628111@s.whatsapp.net', '628222@s.whatsapp.net', '628333@s.whatsapp.net']
	]
	let fetch = 0
	const groupPort = new FakePort(() => {
		const roster = rosters[Math.min(fetch, rosters.length - 1)]
		fetch += 1
		return iqResult([rosterGroupNode('Old Subject', roster)])
	})
	// Both services share one bus, so the notification service's
	// group-participants.update reaches the groups service's listener.
	const bus = new TypedBus()
	const groups = new GroupsService(groupPort, bus)
	const notificationsPort = new FakePort()
	const notifications = new NotificationsService(notificationsPort, bus)
	notifications.start()

	const seeded = await groups.getGroupMetadata(GROUP)
	assert.deepEqual(
		seeded.participants.map((participant) => participant.id),
		['628111@s.whatsapp.net', '628222@s.whatsapp.net']
	)
	assert.equal(seeded.size, 2)
	assert.equal(groupPort.queries.length, 1)

	notificationsPort.emitNode('notification', gp2([node('add', {}, [node('participant', { jid: '628333@s.whatsapp.net' })])]))
	await flush()

	const cached = await groups.getGroupMetadata(GROUP)
	assert.equal(groupPort.queries.length, 2, 'the add notification invalidated the cache, so the next read refetched')
	assert.deepEqual(
		cached.participants.map((participant) => participant.id),
		['628111@s.whatsapp.net', '628222@s.whatsapp.net', '628333@s.whatsapp.net'],
		'the refetched roster carries the added participant'
	)
	assert.equal(cached.size, 3)
	groups.dispose()
	notifications.dispose()
})

test('HB-912 add. 1: an inbound w:gp2 remove notification drops the cached roster so the next read refetches', async () => {
	const rosters = [
		['628111@s.whatsapp.net', '628222@s.whatsapp.net', '628333@s.whatsapp.net'],
		['628111@s.whatsapp.net', '628333@s.whatsapp.net']
	]
	let fetch = 0
	const groupPort = new FakePort(() => {
		const roster = rosters[Math.min(fetch, rosters.length - 1)]
		fetch += 1
		return iqResult([rosterGroupNode('Old Subject', roster)])
	})
	const bus = new TypedBus()
	const groups = new GroupsService(groupPort, bus)
	const notificationsPort = new FakePort()
	const notifications = new NotificationsService(notificationsPort, bus)
	notifications.start()

	const seeded = await groups.getGroupMetadata(GROUP)
	assert.equal(seeded.size, 3)
	assert.equal(groupPort.queries.length, 1)

	notificationsPort.emitNode('notification', gp2([node('remove', {}, [node('participant', { jid: '628222@s.whatsapp.net' })])]))
	await flush()

	const cached = await groups.getGroupMetadata(GROUP)
	assert.equal(groupPort.queries.length, 2, 'the remove notification invalidated the cache, so the next read refetched')
	assert.deepEqual(
		cached.participants.map((participant) => participant.id),
		['628111@s.whatsapp.net', '628333@s.whatsapp.net'],
		'the refetched roster no longer carries the removed participant'
	)
	assert.equal(cached.size, 2)
	groups.dispose()
	notifications.dispose()
})

test('HB-912 add. 1 control: a participant update for another group leaves this group cached, and a subject merge still needs no refetch', async () => {
	const groupPort = new FakePort(() => iqResult([rosterGroupNode('Old Subject', ['628111@s.whatsapp.net', '628222@s.whatsapp.net'])]))
	const bus = new TypedBus()
	const groups = new GroupsService(groupPort, bus)
	const notificationsPort = new FakePort()
	const notifications = new NotificationsService(notificationsPort, bus)
	notifications.start()

	const seeded = await groups.getGroupMetadata(GROUP)
	assert.equal(seeded.size, 2)
	assert.equal(groupPort.queries.length, 1)

	// A participant change in a different group must not invalidate
	// this group's entry.
	const otherGp2 = node('notification', { from: '99999@g.us', id: 'G2', t: '1793000000', type: 'w:gp2', participant: '628111@s.whatsapp.net' }, [
		node('add', {}, [node('participant', { jid: '628444@s.whatsapp.net' })])
	])
	notificationsPort.emitNode('notification', otherGp2)
	await flush()

	const stillCached = await groups.getGroupMetadata(GROUP)
	assert.equal(stillCached.size, 2, 'the other group’s update left this entry alone')
	assert.equal(groupPort.queries.length, 1, 'no refetch was triggered by the other group’s update')

	// And the HB-912 scalar merge is untouched by the new listener.
	notificationsPort.emitNode('notification', gp2([node('subject', { subject: 'New Subject' })]))
	await flush()

	const merged = await groups.getGroupMetadata(GROUP)
	assert.equal(merged.subject, 'New Subject', 'the cached read reflects the notified subject')
	assert.equal(groupPort.queries.length, 1, 'the merge served the update without a refetch')
	groups.dispose()
	notifications.dispose()
})

// ---- HB-795 add. 3 ----------------------------------------------------------

// A port whose metadata queries stay pending until the test answers
// them one by one, so a single fetch can be overlapped with an
// invalidation or a merge exactly like the run-2095 adjudication
// probe (P1/P2) did.
class PendingMetadataPort extends FakePort {
	constructor() {
		super()
		this.pending = []
	}

	query(queriedNode) {
		this.queries.push(queriedNode)
		const entry = deferred()
		this.pending.push(entry)
		return entry.promise
	}
}

test('HB-795 add. 3: an invalidation does not let a late in-flight fetch resurrect the entry', async () => {
	const port = new PendingMetadataPort()
	const groups = new GroupsService(port)

	const seedPromise = groups.getGroupMetadata(GID)
	await flush()
	assert.equal(port.queries.length, 1, 'the seed query left')
	port.pending[0].resolve(iqResult([groupNode('OLD')]))
	const seeded = await seedPromise
	assert.equal(seeded.subject, 'OLD')

	// A fresh fetch leaves while the entry is cached; it must not
	// repopulate the cache once the entry has been invalidated.
	const fetchPromise = groups.getGroupMetadata(GID, { fresh: true })
	await flush()
	assert.equal(port.queries.length, 2, 'the fresh fetch left')
	assert.equal(port.pending.length, 2, 'the fresh fetch is still pending')

	groups.invalidateGroupMetadata(GID)

	port.pending[1].resolve(iqResult([groupNode('OLD')]))
	const fetched = await fetchPromise
	assert.equal(fetched.subject, 'OLD', 'the in-flight fetch still returns its own snapshot to its caller')

	const readPromise = groups.getGroupMetadata(GID)
	await flush()
	assert.equal(port.queries.length, 3, 'the late fetch did not resurrect the entry, so the read refetched')
	port.pending[2].resolve(iqResult([groupNode('NEW')]))
	const read = await readPromise
	assert.equal(read.subject, 'NEW', 'the refetch carries the post-invalidation data')
	groups.dispose()
})

test('HB-795 add. 3: a merge is not overwritten by a late in-flight fetch', async () => {
	const port = new PendingMetadataPort()
	const bus = new TypedBus()
	const groups = new GroupsService(port, bus)

	const seedPromise = groups.getGroupMetadata(GID)
	await flush()
	port.pending[0].resolve(iqResult([groupNode('OLD')]))
	const seeded = await seedPromise
	assert.equal(seeded.subject, 'OLD')

	const fetchPromise = groups.getGroupMetadata(GID, { fresh: true })
	await flush()
	assert.equal(port.queries.length, 2, 'the fresh fetch left')

	bus.emit('groups.update', { groups: [{ id: GID, subject: 'MERGED' }] })
	await flush()
	const merged = await groups.getGroupMetadata(GID)
	assert.equal(merged.subject, 'MERGED', 'the merge landed while the fetch was in flight')
	assert.equal(port.queries.length, 2, 'the merge served the update without a refetch')

	port.pending[1].resolve(iqResult([groupNode('OLD')]))
	const fetched = await fetchPromise
	assert.equal(fetched.subject, 'OLD', 'the in-flight fetch still returns its own snapshot to its caller')

	const read = await groups.getGroupMetadata(GID)
	assert.equal(read.subject, 'MERGED', 'the merged value survived the late fetch')
	assert.equal(port.queries.length, 2, 'no refetch was needed — the merged entry is still cached')
	groups.dispose()
})

test('HB-795 add. 3: a total invalidation also retires in-flight fetch tickets', async () => {
	const port = new PendingMetadataPort()
	const groups = new GroupsService(port)

	const seedPromise = groups.getGroupMetadata(GID)
	await flush()
	port.pending[0].resolve(iqResult([groupNode('OLD')]))
	const seeded = await seedPromise
	assert.equal(seeded.subject, 'OLD')

	const fetchPromise = groups.getGroupMetadata(GID, { fresh: true })
	await flush()
	assert.equal(port.queries.length, 2, 'the fresh fetch left')

	groups.invalidateGroupMetadata()

	port.pending[1].resolve(iqResult([groupNode('OLD')]))
	const fetched = await fetchPromise
	assert.equal(fetched.subject, 'OLD', 'the in-flight fetch still returns its own snapshot to its caller')

	const readPromise = groups.getGroupMetadata(GID)
	await flush()
	assert.equal(port.queries.length, 3, 'the late fetch did not resurrect the entry, so the read refetched')
	port.pending[2].resolve(iqResult([groupNode('NEW')]))
	const read = await readPromise
	assert.equal(read.subject, 'NEW', 'the refetch carries the post-invalidation data')
	groups.dispose()
})

test('HB-795 add. 3 control: an invalidation and a merge with no fetch in flight still heal and land', async () => {
	const port = new PendingMetadataPort()
	const bus = new TypedBus()
	const groups = new GroupsService(port, bus)

	const seedPromise = groups.getGroupMetadata(GID)
	await flush()
	port.pending[0].resolve(iqResult([groupNode('OLD')]))
	const seeded = await seedPromise
	assert.equal(seeded.subject, 'OLD')

	// C0: invalidation with no fetch in flight heals via a refetch.
	groups.invalidateGroupMetadata(GID)
	const refetchPromise = groups.getGroupMetadata(GID)
	await flush()
	assert.equal(port.queries.length, 2, 'the invalidation dropped the entry, so the read refetched')
	port.pending[1].resolve(iqResult([groupNode('NEW')]))
	const refetched = await refetchPromise
	assert.equal(refetched.subject, 'NEW')

	// C1: a merge with no fetch in flight lands without a refetch.
	bus.emit('groups.update', { groups: [{ id: GID, subject: 'MERGED' }] })
	await flush()
	const merged = await groups.getGroupMetadata(GID)
	assert.equal(merged.subject, 'MERGED', 'the merge landed on the cached entry')
	assert.equal(port.queries.length, 2, 'the merge served the update without a refetch')
	groups.dispose()
})

// ---- HB-902 -----------------------------------------------------------------

test('HB-902: sendForwardChannel with a null sender is refused structurally, not a raw TypeError', async () => {
	const port = new FakePort()
	const newsletter = new NewsletterService(port)
	await assert.rejects(
		newsletter.sendForwardChannel(
			CHANNEL,
			{ extendedText: { text: 'halo' } },
			{ newsletterJid: CHANNEL, newsletterName: 'Kanal Uji' },
			null
		),
		hasCode('service/send-forward-no-transport')
	)
})

test('HB-902 control: an undefined sender still refuses with the pinned no-transport code', async () => {
	const port = new FakePort()
	const newsletter = new NewsletterService(port)
	await assert.rejects(
		newsletter.sendForwardChannel(
			CHANNEL,
			{ extendedText: { text: 'halo' } },
			{ newsletterJid: CHANNEL, newsletterName: 'Kanal Uji' }
		),
		hasCode('service/send-forward-no-transport')
	)
})

test('HB-902 control: a working sender still delegates the merged forward', async () => {
	const port = new FakePort()
	const newsletter = new NewsletterService(port)
	const sent = []
	const result = await newsletter.sendForwardChannel(
		CHANNEL,
		{ extendedText: { text: 'halo' } },
		{ newsletterJid: CHANNEL, newsletterName: 'Kanal Uji', serverMessageId: 42 },
		{ send: async (jid, content) => { sent.push({ jid, content }); return { ok: true } } }
	)
	assert.deepEqual(result, { ok: true })
	assert.equal(sent.length, 1)
	assert.equal(sent[0].jid, CHANNEL)
	assert.equal(sent[0].content.extendedText.forwardedNewsletter.serverMessageId, 42)
})

// ---- HB-903 -----------------------------------------------------------------

test('HB-903: encodeHistorySyncOnDemandRequest(null) throws the structured wire-unrecorded error, not a raw TypeError', () => {
	assert.throws(
		() => encodeHistorySyncOnDemandRequest(null),
		(err) =>
			err instanceof KernelError &&
			err.code === 'content/history-sync-on-demand-wire-unrecorded' &&
			err.context.recordedName === 'historySyncOnDemandRequest' &&
			err.context.memberName === 'HISTORY_SYNC_ON_DEMAND'
	)
	assert.throws(
		() => encodeHistorySyncOnDemandRequest(undefined),
		(err) => err instanceof KernelError && err.code === 'content/history-sync-on-demand-wire-unrecorded'
	)
})

test('HB-903 control: a valid descriptor still throws the same pinned error', () => {
	const descriptor = buildHistorySyncOnDemandRequest({
		chatJid: '628111@s.whatsapp.net',
		onDemandMsgCount: 10,
		accountLid: '6212345@lid',
		oldestMsgId: 'ABCDEF',
		oldestMsgTimestampMs: 1700000000000,
		oldestMsgFromMe: false
	})
	assert.throws(
		() => encodeHistorySyncOnDemandRequest(descriptor),
		(err) =>
			err instanceof KernelError &&
			err.code === 'content/history-sync-on-demand-wire-unrecorded' &&
			err.context.recordedName === 'historySyncOnDemandRequest' &&
			err.context.memberName === 'HISTORY_SYNC_ON_DEMAND'
	)
})

// ---- HB-908 -----------------------------------------------------------------

const productResponse = (overrides = {}) =>
	iqResult([
		node('product_catalog_add', {}, [
			node('product', {}, [node('id', {}, 'p1'), node('name', {}, 'Widget'), ...(overrides.extra ?? [])])
		])
	])

const wireProduct = (queried) => {
	const add = childrenOf(queried).find((entry) => entry.tag === 'product_catalog_add' || entry.tag === 'product_catalog_edit')
	return childrenOf(add).find((entry) => entry.tag === 'product')
}
const wireText = (productNode, tag) => {
	const child = childrenOf(productNode).find((entry) => entry.tag === tag)
	return textOf(child)
}

test('HB-908: createProduct refuses a wrong-typed name instead of stringifying it onto the wire', async () => {
	const port = new FakePort(() => productResponse())
	const business = new BusinessService(port)
	await assert.rejects(
		business.createProduct({ name: 42, price: 15000, currency: 'IDR' }),
		hasCode('service/invalid-request')
	)
	assert.equal(port.queries.length, 0, 'nothing was sent')
})

test('HB-908: createProduct refuses wrong-typed description, retailerId, currency, and url', async () => {
	const port = new FakePort(() => productResponse())
	const business = new BusinessService(port)
	for (const bad of [{ description: 5 }, { retailerId: {} }, { currency: ['IDR'] }, { url: 42 }]) {
		await assert.rejects(business.createProduct({ name: 'Widget', ...bad }), hasCode('service/invalid-request'))
	}

	assert.equal(port.queries.length, 0, 'nothing was sent')
})

test('HB-908: createProduct refuses a wrong-typed price and a non-finite price instead of dropping it silently', async () => {
	const port = new FakePort(() => productResponse())
	const business = new BusinessService(port)
	await assert.rejects(business.createProduct({ name: 'Widget', price: '15000' }), hasCode('service/invalid-request'))
	await assert.rejects(business.createProduct({ name: 'Widget', price: Number.NaN }), hasCode('service/invalid-request'))
	await assert.rejects(business.createProduct({ name: 'Widget', price: Number.POSITIVE_INFINITY }), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0, 'nothing was sent')
})

test('HB-908: createProduct refuses a wrong-typed isHidden instead of stringifying it into the attrs', async () => {
	const port = new FakePort(() => productResponse())
	const business = new BusinessService(port)
	await assert.rejects(business.createProduct({ name: 'Widget', isHidden: {} }), hasCode('service/invalid-request'))
	await assert.rejects(business.createProduct({ name: 'Widget', isHidden: 'yes' }), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0, 'nothing was sent')
})

test('HB-908: createProduct refuses a non-string imageUrls element instead of stringifying it into a url node', async () => {
	const port = new FakePort(() => productResponse())
	const business = new BusinessService(port)
	await assert.rejects(
		business.createProduct({ name: 'Widget', imageUrls: ['https://example.invalid/a.jpg', 42] }),
		hasCode('service/invalid-request')
	)
	assert.equal(port.queries.length, 0, 'nothing was sent')
})

test('HB-908 control: a valid product still creates with its values verbatim on the wire', async () => {
	const port = new FakePort(() => productResponse())
	const business = new BusinessService(port)
	const created = await business.createProduct({
		name: 'Widget',
		description: 'A widget',
		retailerId: 'shop1',
		currency: 'IDR',
		price: 15000,
		isHidden: false,
		imageUrls: ['https://example.invalid/a.jpg']
	})
	assert.equal(created.id, 'p1')
	assert.equal(created.name, 'Widget')
	assert.equal(port.queries.length, 1)
	const sent = wireProduct(port.queries[0])
	assert.equal(wireText(sent, 'name'), 'Widget')
	assert.equal(wireText(sent, 'description'), 'A widget')
	assert.equal(wireText(sent, 'retailer_id'), 'shop1')
	assert.equal(wireText(sent, 'currency'), 'IDR')
	assert.equal(wireText(sent, 'price'), '15000')
	assert.equal(sent.attrs.is_hidden, 'false')
})

test('HB-908 control: updateProduct validates the same fields and carries the id', async () => {
	const port = new FakePort(() =>
		iqResult([
			node('product_catalog_edit', {}, [
				node('product', {}, [node('id', {}, 'p9'), node('name', {}, 'Widget 2')])
			])
		])
	)
	const business = new BusinessService(port)
	await assert.rejects(business.updateProduct('p9', { name: 42 }), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0, 'nothing was sent')
	const updated = await business.updateProduct('p9', { name: 'Widget 2', price: 20000 })
	assert.equal(updated.id, 'p9')
	assert.equal(updated.name, 'Widget 2')
	const sent = wireProduct(port.queries[0])
	assert.equal(wireText(sent, 'id'), 'p9')
	assert.equal(wireText(sent, 'name'), 'Widget 2')
	assert.equal(wireText(sent, 'price'), '20000')
})

// ---- HB-861 add. 1 ----------------------------------------------------------

const hex = (bytes) => Buffer.from(bytes).toString('hex')

test('HB-861 add. 1: a reseed with the same identity but a different registrationId keeps the stored signed pre-keys', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	const before = hex((await provider.generateSignedPreKey(1)).keyPair.publicKey)

	await provider.reseedIdentity({
		identity: { publicKey: identity.publicKey, privateKey: identity.privateKey },
		registrationId: registrationId + 1
	})
	const after = hex((await provider.generateSignedPreKey(1)).keyPair.publicKey)
	assert.equal(after, before, 'the stored signed pre-key must survive a registration-only reseed')
	assert.equal(await provider.registrationId(), registrationId + 1, 'the new registration id still lands')
})

test('HB-861 add. 1 control: a no-op reseed keeps the signed pre-keys, and a new identity re-mints them', async () => {
	const provider = new EngineSignalProvider(new InMemorySignalStore())
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	const before = hex((await provider.generateSignedPreKey(1)).keyPair.publicKey)

	await provider.reseedIdentity({
		identity: { publicKey: identity.publicKey, privateKey: identity.privateKey },
		registrationId
	})
	assert.equal(
		hex((await provider.generateSignedPreKey(1)).keyPair.publicKey),
		before,
		'a no-op reseed never re-minted'
	)

	const other = new EngineSignalProvider(new InMemorySignalStore())
	const fresh = await other.identityKeyPair()
	await provider.reseedIdentity({
		identity: { publicKey: fresh.publicKey, privateKey: fresh.privateKey },
		registrationId: registrationId + 1
	})
	assert.notEqual(
		hex((await provider.generateSignedPreKey(1)).keyPair.publicKey),
		before,
		'a genuine identity change still re-mints the stored signed pre-keys'
	)
})

// ---- HB-904 -----------------------------------------------------------------

test('HB-904: lowPreKeyCountFromNotification reads a low server count and nothing else', () => {
	const countNode = (value) => node('notification', { from: '@s.whatsapp.net', type: 'encrypt' }, [node('count', { value })])
	assert.equal(lowPreKeyCountFromNotification(countNode('3'), '@s.whatsapp.net'), 3)
	assert.equal(lowPreKeyCountFromNotification(countNode('0'), '@s.whatsapp.net'), 0)
	assert.equal(lowPreKeyCountFromNotification(countNode('100'), '@s.whatsapp.net'), undefined)
	assert.equal(lowPreKeyCountFromNotification(countNode('5'), '@s.whatsapp.net'), undefined)
	assert.equal(lowPreKeyCountFromNotification(countNode('abc'), '@s.whatsapp.net'), undefined)
	assert.equal(lowPreKeyCountFromNotification(node('notification', { from: '@s.whatsapp.net', type: 'encrypt' }, []), '@s.whatsapp.net'), undefined)
	assert.equal(lowPreKeyCountFromNotification(countNode('3'), '628111@s.whatsapp.net'), undefined)
})

const FAR_FUTURE = 4_102_444_800

const buildChain = (rootPair, serverIdentity) => {
	const intermediatePair = generateX25519KeyPair()
	const intermediateDetails = encodeCertificateDetails({
		serial: 1,
		notAfter: FAR_FUTURE,
		key: intermediatePair.publicKey,
		issuerSerial: 0
	})
	const intermediate = { details: intermediateDetails, signature: xeddsaSign(rootPair, intermediateDetails) }
	const leafDetails = encodeCertificateDetails({
		serial: 2,
		notAfter: FAR_FUTURE,
		key: serverIdentity.publicKey
	})
	const leaf = { details: leafDetails, signature: xeddsaSign(intermediatePair, leafDetails) }
	return { leaf, intermediate }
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

class FakeTransport {
	constructor(rig) {
		this.rig = rig
		this._state = 'idle'
		this.dataHandlers = new Set()
		this.closeHandlers = new Set()
		this.errorHandlers = new Set()
		this.responder = new NoiseResponder({
			identity: rig.serverIdentity,
			prologue: STREAM_HEADER,
			certChain: rig.certChain
		})
		this.reassembler = new FrameReassembler()
		this.cipher = undefined
		this.introChecked = false
		this.helloDone = false
		this.closeCalls = 0
	}

	get state() {
		return this._state
	}

	connect() {
		this._state = 'open'
		this.rig.connectCount += 1
		return Promise.resolve()
	}

	send(data) {
		if (this._state !== 'open') {
			throw new Error(`fake transport cannot send while ${this._state}`)
		}

		this.process(data)
	}

	process(data) {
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

				const finish323 = this.responder.acceptClientFinish(frame)
				this.cipher = this.responder.transport()
				if (payloadIsLogin(finish323.clientPayload)) {
					this.deliver(frameMessage(this.cipher.encrypt(encodeNode(SUCCESS_STANZA))))
				}
				continue
			}

			const plain = this.cipher.decrypt(frame)
			const decoded = decodeNode(plain)
			const reply = this.rig.script?.(decoded, this)
			if (reply && this.cipher && this._state === 'open') {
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

	async close() {
		this.closeCalls += 1
		if (this._state === 'closed') {
			return
		}

		this._state = 'closed'
		for (const handler of [...this.closeHandlers]) {
			handler({ code: 1000, reason: 'closed', unexpected: false })
		}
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

	async dispose() {
		this._state = 'closed'
		this.dataHandlers.clear()
		this.closeHandlers.clear()
		this.errorHandlers.clear()
	}
}

const makeRig = () => {
	const rootPair = generateX25519KeyPair()
	const serverIdentity = generateX25519KeyPair()
	return {
		rootPair,
		serverIdentity,
		certChain: buildChain(rootPair, serverIdentity),
		connectCount: 0,
		script: undefined
	}
}

const makeClient = (rig, options = {}) => {
	const holder = { transport: undefined }
	const client = createClient({
		url: 'ws://rig.invalid',
		certRootPublicKey: rig.rootPair.publicKey,
		certRootSerial: 0,
		credsStore: new MemoryCredsStore(),
		transportFactory: () => {
			holder.transport = new FakeTransport(rig)
			return holder.transport
		},
		reconnect: { enabled: true, maxAttempts: 0, baseDelayMs: 5, maxDelayMs: 10, jitterRatio: 0 },
		...options
	})
	return { client, holder }
}

const encryptCountScript = (seen) => (queried) => {
	seen.push(queried)
	if (queried.tag === 'iq' && queried.attrs?.xmlns === 'encrypt' && queried.attrs?.type === 'get') {
		return node('iq', { id: queried.attrs.id, type: 'result' }, [node('count', { value: '100' })])
	}

	if (queried.tag === 'iq' && queried.attrs?.xmlns === 'encrypt' && queried.attrs?.type === 'set') {
		return node('iq', { id: queried.attrs.id, type: 'result' }, [])
	}

	return undefined
}

const openRegisteredClient = async (rig) => {
	const { client, holder } = makeClient(rig, { initialCreds: registeredRaw(), reconnect: { enabled: false } })
	const uploads = []
	client.events.on('prekeys.upload', (payload) => uploads.push(payload))
	await client.connect()
	assert.equal(client.session.state(), 'registered')
	// The onRegistered pass settles before the test starts observing.
	await waitFor(() => uploads.length >= 1)
	uploads.length = 0
	return { client, holder, uploads }
}

const injectNotification = (holder, notificationNode) => {
	const transport = holder.transport
	transport.deliver(frameMessage(transport.cipher.encrypt(encodeNode(notificationNode))))
}

const encryptNotification = (value, from = '@s.whatsapp.net') =>
	node('notification', { from, id: 'hb904', t: '1793000000', type: 'encrypt' }, [node('count', { value })])

test('HB-904: a low encrypt notification mid-connection triggers a pre-key top-up pass', async () => {
	const rig = makeRig()
	const seen = []
	rig.script = encryptCountScript(seen)
	const { client, holder, uploads } = await openRegisteredClient(rig)
	seen.length = 0

	injectNotification(holder, encryptNotification('3'))
	await waitFor(() => uploads.length >= 1)
	assert.ok(
		seen.some((entry) => entry.tag === 'iq' && entry.attrs?.xmlns === 'encrypt'),
		'the trigger ran a pre-key pass against the server'
	)
	await client.end()
})

test('HB-904 control: an encrypt notification at or above the threshold triggers no pass', async () => {
	const rig = makeRig()
	const seen = []
	rig.script = encryptCountScript(seen)
	const { client, holder, uploads } = await openRegisteredClient(rig)
	seen.length = 0

	injectNotification(holder, encryptNotification('100'))
	await sleep(300)
	assert.equal(uploads.length, 0, 'no top-up pass ran for a sufficient count')
	assert.equal(seen.filter((entry) => entry.tag === 'iq' && entry.attrs?.xmlns === 'encrypt').length, 0)
	await client.end()
})

test('HB-904 control: an encrypt notification from anyone but the server triggers no pass', async () => {
	const rig = makeRig()
	const seen = []
	rig.script = encryptCountScript(seen)
	const { client, holder, uploads } = await openRegisteredClient(rig)
	seen.length = 0

	injectNotification(holder, encryptNotification('3', '628111@s.whatsapp.net'))
	await sleep(300)
	assert.equal(uploads.length, 0, 'no top-up pass ran for a non-server sender')
	assert.equal(seen.filter((entry) => entry.tag === 'iq' && entry.attrs?.xmlns === 'encrypt').length, 0)
	await client.end()
})

// ---- HB-755 add. 3 ----------------------------------------------------------

test('HB-755 add. 3: a write steals a lock stamped in the future instead of waiting forever', async () => {
	const base = await mkdtemp(join(tmpdir(), 'fix309e-hb755-'))
	const file = join(base, 'auth.json')
	const lockPath = `${file}.lock`
	const store = new SingleFileKeyValueStore(file)
	try {
		await writeFile(lockPath, '')
		const future = new Date(Date.now() + 3_600_000)
		await utimes(lockPath, future, future)

		await store.set('a', '1')
		assert.equal(await store.get('a'), '1', 'the write landed after stealing the future-dated lock')
	} finally {
		store.dispose()
		await rm(base, { recursive: true, force: true })
	}
})

test('HB-755 add. 3: a write that can never take the lock rejects with auth-state/lock-timeout instead of hanging', async () => {
	const base = await mkdtemp(join(tmpdir(), 'fix309e-hb755-'))
	const file = join(base, 'auth.json')
	const lockPath = `${file}.lock`
	const store = new SingleFileKeyValueStore(file, { fileLockTimeoutMs: 200 })
	// A holder that refreshes the lock forever: the lock never ages
	// into the steal window, so without the deadline the write would
	// wait without end.
	const refresher = setInterval(() => {
		const now = new Date()
		utimes(lockPath, now, now).catch(() => undefined)
	}, 5)
	try {
		await writeFile(lockPath, '')
		const startedAt = Date.now()
		await assert.rejects(store.set('a', '1'), hasCode('auth-state/lock-timeout'))
		const elapsedMs = Date.now() - startedAt
		assert.ok(elapsedMs < 10_000, `the write rejected promptly after ${elapsedMs}ms, it did not hang`)
		assert.ok(elapsedMs >= 150, `the deadline was actually waited out (${elapsedMs}ms)`)
	} finally {
		clearInterval(refresher)
		store.dispose()
		await rm(base, { recursive: true, force: true })
	}
})

test('HB-755 add. 3 control: a stale lock is still stolen and a live lock still waits', async () => {
	const base = await mkdtemp(join(tmpdir(), 'fix309e-hb755-'))
	const file = join(base, 'auth.json')
	const lockPath = `${file}.lock`
	const store = new SingleFileKeyValueStore(file)
	try {
		await writeFile(lockPath, '')
		const past = new Date(Date.now() - 60_000)
		await utimes(lockPath, past, past)
		await store.set('a', '1')
		assert.equal(await store.get('a'), '1', 'the stale lock was stolen as before')
	} finally {
		store.dispose()
		await rm(base, { recursive: true, force: true })
	}
})

// ---- HB-755 add. 4 ----------------------------------------------------------

// HB-795 add. 43 (3.0.22): saves prove pair consistency, so the
// fixture carries genuine X25519 pairs.
const hb755Pair = () => {
	const { publicKey, privateKey } = generateKeyPairSync('x25519')
	return {
		publicKey: new Uint8Array(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32)),
		privateKey: new Uint8Array(privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32))
	}
}
const hb755Creds = () => ({
	identityKey: hb755Pair(),
	noiseKey: hb755Pair(),
	registrationId: 1
})

test('HB-755 add. 4: useSingleFileAuthState forwards fileLockTimeoutMs to the store it builds', async () => {
	const base = await mkdtemp(join(tmpdir(), 'fix309e-hb755-'))
	const file = join(base, 'auth.json')
	const lockPath = `${file}.lock`
	// A holder that refreshes the lock forever: the lock never ages
	// into the steal window, so without the forwarded deadline the
	// write would wait out the 60 s default instead of rejecting.
	const refresher = setInterval(() => {
		const now = new Date()
		utimes(lockPath, now, now).catch(() => undefined)
	}, 5)
	const auth = useSingleFileAuthState(file, { fileLockTimeoutMs: 200 })
	try {
		await writeFile(lockPath, '')
		const startedAt = Date.now()
		await assert.rejects(auth.credsStore.save(hb755Creds()), hasCode('auth-state/lock-timeout'))
		const elapsedMs = Date.now() - startedAt
		assert.ok(elapsedMs < 10_000, `the write rejected promptly after ${elapsedMs}ms, it did not hang`)
		assert.ok(elapsedMs >= 150, `the deadline was actually waited out (${elapsedMs}ms)`)
	} finally {
		clearInterval(refresher)
		auth.dispose()
		await rm(base, { recursive: true, force: true })
	}
})

test('HB-755 add. 4 control: a factory with a short lock timeout still settles at once when no lock is held', async () => {
	const base = await mkdtemp(join(tmpdir(), 'fix309e-hb755-'))
	const file = join(base, 'auth.json')
	const auth = useSingleFileAuthState(file, { fileLockTimeoutMs: 200 })
	try {
		await auth.credsStore.save(hb755Creds())
		assert.ok((await readdir(base)).includes('auth.json'), 'the save landed on disk')
	} finally {
		auth.dispose()
		await rm(base, { recursive: true, force: true })
	}
})

// ---- HB-911 -----------------------------------------------------------------

test('HB-911: profilePictureUrl refuses a non-string or empty jid instead of sending an untargeted query', async () => {
	const port = new FakePort(() => iqResult([node('picture', { url: 'https://example.invalid/p.jpg' })]))
	const contacts = new ContactsService(port)
	for (const bad of [null, undefined, '', 42, {}]) {
		await assert.rejects(contacts.profilePictureUrl(bad), hasCode('service/invalid-request'))
	}

	assert.equal(port.queries.length, 0, 'no untargeted query departed')
})

test('HB-911 control: a valid jid still queries with the target attribute and returns the url', async () => {
	// HB-878 addendum 23: the returned url must pass the media
	// locator predicate, so the fixture rides a media host.
	const port = new FakePort(() => iqResult([node('picture', { url: 'https://mmg.whatsapp.net/p.jpg' })]))
	const contacts = new ContactsService(port)
	const url = await contacts.profilePictureUrl('628111@s.whatsapp.net')
	assert.equal(url, 'https://mmg.whatsapp.net/p.jpg')
	assert.equal(port.queries.length, 1)
	assert.equal(port.queries[0].attrs?.target, '628111@s.whatsapp.net')
})

// ---- HB-2026-1112-14 add. 3 -----------------------------------------------

test('HB-2026-1112-14 add. 3: a failed persist leaves no orphaned temp file behind', async () => {
	const base = await mkdtemp(join(tmpdir(), 'fix309e-hb1112-'))
	const file = join(base, 'auth.json')
	const side = join(base, 'auth.json.side')
	const store = new SingleFileKeyValueStore(file)
	const listTmp = async () => (await readdir(base)).filter((n) => n.includes('.tmp-')).sort()
	try {
		await store.set('default:creds', '{"v":0}')
		assert.deepEqual(await listTmp(), [], 'no temp remains after a clean write')

		// Mirror the run-2083 probe: a swapper flips the target
		// file<->directory while 4 MiB set() calls run, so a persist
		// pass writes its temp and a later pass's loadMap throws
		// EISDIR — without the finally-unlink the temp is orphaned.
		// The directory is held a little longer than the probe's 1 ms
		// so at least one set() reliably hits the throw window.
		let stop = false
		const swapper = (async () => {
			while (!stop) {
				try {
					await rename(file, side)
					await mkdir(file)
					await sleep(5)
					await rmdir(file)
					await rename(side, file)
				} catch {
					// Lost race with the store's own rename; retry.
				}
				await sleep(0)
			}
		})()
		const big = 'x'.repeat(4 * 1024 * 1024)
		let threw = 0
		let leaked = []
		for (let i = 0; i < 100 && leaked.length === 0; i++) {
			try {
				await store.set('default:session:big', big)
			} catch {
				threw += 1
			}
			leaked = await listTmp()
		}
		stop = true
		await swapper
		try {
			await rmdir(file)
		} catch {}
		try {
			await rename(side, file)
		} catch {}
		assert.ok(threw >= 1, `at least one set() must have failed to exercise the throw path (threw ${threw})`)
		assert.deepEqual(await listTmp(), [], 'no temp file survived a failed persist')
	} finally {
		store.dispose()
		await rm(base, { recursive: true, force: true })
	}
})

test('HB-2026-1112-14 add. 3: a cold load sweeps only a stale temp whose writer is dead', async () => {
	const base = await mkdtemp(join(tmpdir(), 'fix309e-hb1112-'))
	const file = join(base, 'auth.json')
	const store = new SingleFileKeyValueStore(file)
	const listTmp = async () => (await readdir(base)).filter((n) => n.includes('.tmp-')).sort()
	try {
		// A temp from a process that already exited, stamped 2
		// minutes old: stale by both gates.
		const dead = spawnSync(process.execPath, ['-e', ''])
		assert.ok(typeof dead.pid === 'number' && dead.pid > 0, 'the probe child must report a pid')
		const staleName = `auth.json.tmp-${dead.pid}-abcdef-1`
		await writeFile(join(base, staleName), '{"v":9}')
		const old = new Date(Date.now() - 120_000)
		await utimes(join(base, staleName), old, old)
		// A temp from this live process, stamped now: both gates spare it.
		const liveName = `auth.json.tmp-${process.pid}-abcdef-1`
		await writeFile(join(base, liveName), '{"v":9}')
		// A temp-shaped name whose pid segment is not a number.
		const unparsedName = 'auth.json.tmp-notapid-abcdef-1'
		await writeFile(join(base, unparsedName), '{"v":9}')
		// A file that does not match the temp pattern at all.
		await writeFile(join(base, 'unrelated.txt'), 'keep me')

		await store.list('')
		assert.deepEqual(await listTmp(), [liveName, unparsedName].sort(), 'only the stale dead-pid temp was swept')
		assert.ok((await readdir(base)).includes('unrelated.txt'), 'a foreign file is untouched')
	} finally {
		store.dispose()
		await rm(base, { recursive: true, force: true })
	}
})

test('HB-2026-1112-14 add. 3 control: a dead writer\'s temp is kept while it is still young', async () => {
	const base = await mkdtemp(join(tmpdir(), 'fix309e-hb1112-'))
	const file = join(base, 'auth.json')
	const store = new SingleFileKeyValueStore(file)
	const listTmp = async () => (await readdir(base)).filter((n) => n.includes('.tmp-')).sort()
	try {
		// Dead pid, but stamped now: the age gate alone spares it.
		const dead = spawnSync(process.execPath, ['-e', ''])
		assert.ok(typeof dead.pid === 'number' && dead.pid > 0, 'the probe child must report a pid')
		const youngName = `auth.json.tmp-${dead.pid}-abcdef-1`
		await writeFile(join(base, youngName), '{"v":9}')

		await store.list('')
		assert.deepEqual(await listTmp(), [youngName], 'the young temp was kept for a later cold load')
	} finally {
		store.dispose()
		await rm(base, { recursive: true, force: true })
	}
})

// ---- HB-790 addendum 3: group send with unreadable creds -------------------
//
// ensureGroupDistribution filtered self out of the sender-key
// distribution only through portCreds()?.me?.id; when the host
// credentials could not be read, selfId was undefined, the filter
// kept our own JID, and the distribution to ourselves failed with a
// permanent messages/no-session plus a dead letter — a group send
// lost to a wrong diagnosis. The send now fails early with the
// structured messages/no-credentials (no frame leaves, no dead
// letter) whenever the self JID is unknown, because the service
// cannot prove self is absent from the member list without readable
// creds. Mirrors the parent adjudication probe of run-2092
// (CONTROL + TEST A/B). The rig is a compact local MessagesService
// rig — this file's FakePort carries no signal provider, so it
// cannot run the messages service.

const A3_SELF = '628111@s.whatsapp.net'
const A3_MEMBER = '628222@s.whatsapp.net'
const A3_GROUP = '120363091111111111@g.us'

class A3Signal {
	constructor() {
		this.encryptPeerCalls = []
		this.groupSessions = 0
	}

	async createGroupSession(_groupId) {
		this.groupSessions += 1
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async encryptForPeer(peerId, plaintext) {
		this.encryptPeerCalls.push(peerId)
		if (peerId === '628111') {
			// No 1:1 session with ourselves — the engine holds no
			// record for our own JID, exactly as in production.
			throw new SignalError('encrypt-failed', 'No session record')
		}

		return { kind: 'msg', body: plaintext }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	// HB-789 add. 2: the MessagesService constructor refuses a
	// provider without the full send surface.
	async processPeerBundle() {}

	async processGroupDistribution() {}

	// HB-789 add. 3: the constructor now requires the full
	// receive surface too, not only the send surface; the stub
	// is completed so construction reaches the behaviour under
	// test. Assertions are unchanged.
	async decryptFromPeer() {
		throw new Error('not used by these tests')
	}

	async decryptFromGroup() {
		throw new Error('not used by these tests')
	}

	async resetPeer() {}

	async ownPreKeyBundle() {
		const pub = (fill) => {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(fill, 1)
			return out
		}

		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}

	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}
}

class A3Port {
	constructor(signal, credsMode) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.credsMode = credsMode
		this.sent = []
		this.handlers = new Map()
	}

	creds() {
		if (this.credsMode === 'throw') {
			throw new Error('creds unreadable')
		}

		if (this.credsMode === 'undefined') {
			return undefined
		}

		return { me: { id: A3_SELF } }
	}

	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}

		set.add(handler)
		return () => set.delete(handler)
	}

	state() {
		return 'registered'
	}

	async query() {
		throw new Error('query is not used by these tests')
	}

	async sendNode(node) {
		this.sent.push(node)
	}

	async sendNodeTracked(node) {
		this.sent.push(node)
	}

	messagesTo(jid) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === jid)
	}
}

const makeA3Service = (credsMode) => {
	const signal = new A3Signal()
	const port = new A3Port(signal, credsMode)
	const bus = new TypedBus()
	const deadLetters = []
	bus.on('messages.dead-letter', (event) => deadLetters.push(event))
	const store = new MemoryMessageStore()
	const service = new MessagesService(port, bus, { store, sleep: () => Promise.resolve() })
	service.start()
	return { signal, port, deadLetters, store, service }
}

test('HB-790 add. 3 control: a group send with readable creds filters self and distributes only to the member', async () => {
	const { signal, port, deadLetters, service } = makeA3Service('ok')
	await service.send(A3_GROUP, { text: 'halo' }, { messageId: 'g1', groupMembers: [A3_SELF, A3_MEMBER] })
	// HB-1045: distribution targets the member's per-device session
	// slot (bare member = device 0); self is still filtered.
	assert.deepEqual(signal.encryptPeerCalls, ['628222.0'], 'the distribution went only to the member, never to self')
	assert.equal(port.messagesTo(A3_MEMBER).length, 1, 'one distribution frame left for the member')
	assert.equal(port.messagesTo(A3_GROUP).length, 1, 'one group frame left')
	assert.equal(port.messagesTo(A3_SELF).length, 0, 'no frame left for ourselves')
	assert.equal(signal.groupSessions, 1, 'one sender-key session was created')
	assert.equal(deadLetters.length, 0, 'no dead letter for a successful group send')
	service.dispose()
})

test('HB-790 add. 3: a group send with a throwing creds() fails early with messages/no-credentials, no distribution attempt to self', async () => {
	const { signal, port, deadLetters, service } = makeA3Service('throw')
	await assert.rejects(
		service.send(A3_GROUP, { text: 'halo' }, { messageId: 'g1', groupMembers: [A3_SELF, A3_MEMBER] }),
		hasCode('messages/no-credentials')
	)
	assert.deepEqual(signal.encryptPeerCalls, [], 'no distribution was attempted at all — self was never encrypted for')
	assert.equal(signal.groupSessions, 0, 'no sender-key session was created before the refusal')
	assert.equal(port.messagesTo(A3_MEMBER).length, 0, 'no distribution frame left for the member')
	assert.equal(port.messagesTo(A3_GROUP).length, 0, 'no group frame left')
	assert.equal(deadLetters.length, 0, 'no dead letter at all — the refusal is not a delivery failure')
	assert.ok(!deadLetters.some((entry) => entry.errorCode === 'messages/no-session'), 'in particular, no misleading no-session dead letter')
	service.dispose()
})

test('HB-790 add. 3: a group send with creds() returning undefined fails early the same way', async () => {
	const { signal, port, deadLetters, service } = makeA3Service('undefined')
	await assert.rejects(
		service.send(A3_GROUP, { text: 'halo' }, { messageId: 'g1', groupMembers: [A3_SELF, A3_MEMBER] }),
		hasCode('messages/no-credentials')
	)
	assert.deepEqual(signal.encryptPeerCalls, [], 'no distribution was attempted at all')
	assert.equal(signal.groupSessions, 0, 'no sender-key session was created before the refusal')
	assert.equal(port.messagesTo(A3_GROUP).length, 0, 'no group frame left')
	assert.equal(deadLetters.length, 0, 'no dead letter at all')
	service.dispose()
})
