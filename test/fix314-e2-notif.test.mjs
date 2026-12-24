// fix314-e2-notif.test.mjs — Batch E2 regression tests for release
// 3.0.14 (notifications / newsletter / chats / appstate / username /
// status-store / business / presence):
// - HB-874 add. 1 / HB-888 add. 2: strictNonNegativeInt accepted
//   hex/fraction/exponent forms and fabricated values.
// - HB-631 add. 2: a patch queued at dispose() still computed and
//   sent from a reset version-0 state.
// - HB-591 add. 9: duplicated <user> entries made queryUsernames
//   (last-wins) contradict queryUsername (first-wins).
// - HB-997: UsernameService null options / non-function or
//   throwing sidGenerator escaped as raw TypeErrors.
// - HB-858 add. 1: whitespace-only jids passed chatModify and
//   favoritesPatch.
// - HB-963 add. 1: newsletterBatchAction delayMs overflowed the
//   32-bit timer ceiling to ~1 ms.
// - HB-775 add. 1: non-function notification callbacks were stored
//   verbatim and dropped the rest of the stanza.
// - HB-1004 add. 7: notification options were read live after
//   construction (chatModify/applyPatch facets landed in wave 1).
// - HB-988 add. 2: SYNC_ACTION_FIELD / SERVICE_EVENT_NAMES exports
//   were mutable and read live.
// - HB-657 add. 1: non-group notification sender authority was
//   never checked.
// - HB-676 add. 27: async notification callbacks that reject became
//   unhandled rejections at five sites.
// - HB-1004 add. 20: newsletterBatchAction options and
//   normalizeForwardedNewsletterInfo re-read getter fields.
// - HB-1004 add. 25: appstate key material and channel-status
//   viewerRole were re-read after their gates.
// - HB-1004 add. 37: business product fields / deleteProduct ids /
//   presence identity were re-read after validation.
// - HB-593 add. 1 / add. 2: indexValueMap values and the version
//   cap were not validated in assertValidCollectionState.
// - Residue HB-1004 add. 30: newsletterBatchAction element getters.
// - Residue HB-672 add. 5: picture delete emitted a bare { id }
//   groups.update.
// - Residue HB-1004 add. 12: StatusStore maxEntries getter.
// - Residue HB-1004 add. 32: appstate spec.index / spec.operation
//   getters (snapshotSpec from wave 1 — verified here).
// Fully offline, against fake SessionPorts.

import assert from 'node:assert/strict'
import test from 'node:test'
import { hkdfSync } from 'node:crypto'

import { TypedBus } from '../dist/esm/bus/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { AppStatePatcher, SYNC_ACTION_FIELD } from '../dist/esm/services/appstate.js'
import { BusinessService } from '../dist/esm/services/business.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { SERVICE_EVENT_NAMES } from '../dist/esm/services/events-config.js'
import { NewsletterService, normalizeForwardedNewsletterInfo, parseNewsletterInsights, parseNewsletterMetadata } from '../dist/esm/services/newsletter.js'
import { ChannelStatusService } from '../dist/esm/services/newsletter-status.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PresenceService } from '../dist/esm/services/presence.js'
import { makeStatusStore } from '../dist/esm/services/status-store.js'
import { UsernameService, buildUsernameQueryNode, parseUsernameList } from '../dist/esm/services/username.js'


// HB-593 add. 9 (3.0.28): resync adoption judges hash/index-map
// coherence, so fixtures carrying entries must fold their hash
// the way the patcher does. HB-1035 add. 49 (3.0.29): the fold
// is the donor construction — HKDF-SHA256 expansion (info
// 'WhatsApp Patch Integrity') with little-endian limb sums.
const foldHash = (macs) => {
	const hash = Buffer.alloc(128)
	for (const mac of macs) {
		const expanded = Buffer.from(hkdfSync('sha256', mac, new Uint8Array(0), Buffer.from('WhatsApp Patch Integrity', 'utf8'), 128))
		for (let at = 0; at < 128; at += 2) {
			hash.writeUInt16LE((hash.readUInt16LE(at) + expanded.readUInt16LE(at)) & 0xffff, at)
		}
	}
	return new Uint8Array(hash)
}

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const flush = () => new Promise((resolve) => setImmediate(resolve))
const getter = (values) => {
	let reads = 0
	return {
		get value() {
			const current = values[Math.min(reads, values.length - 1)]
			reads += 1
			return current
		}
	}
}

class FakePort {
	constructor(responder) {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = responder
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		return this.responder(queriedNode, this.queries.length)
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag)?.delete(handler)
	}

	emitNode(tag, stanza) {
		for (const handler of this.handlers.get(tag) ?? []) {
			handler(stanza)
		}
	}

	creds() {
		return { me: this.me }
	}
}

const makeNotifications = (options) => {
	const port = new FakePort(() => node('iq', { type: 'result' }))
	const bus = new TypedBus()
	const events = []
	for (const name of SERVICE_EVENT_NAMES) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const service = new NotificationsService(port, bus, options)
	service.start()
	return { port, events, service }
}

const notif = (id, from, type, content) => node('notification', { id, from, type }, content)
const mexResult = (dataPath, payload) =>
	node('iq', { type: 'result' }, [node('result', {}, JSON.stringify({ data: { [dataPath]: payload } }))])

const keyMaterial = () => ({
	keyId: new Uint8Array([1, 2, 3]),
	indexKey: new Uint8Array(32).fill(1),
	valueEncryptionKey: new Uint8Array(32).fill(2),
	valueMacKey: new Uint8Array(32).fill(3),
	snapshotMacKey: new Uint8Array(32).fill(4),
	patchMacKey: new Uint8Array(32).fill(5)
})
const patchSpec = (overrides = {}) => ({
	collection: 'regular_low',
	index: ['archive', '628111@s.whatsapp.net'],
	apiVersion: 3,
	operation: 'SET',
	actionField: 17,
	actionInner: new Uint8Array([8, 1]),
	...overrides
})
const makePatcher = (responder, provider) => {
	const port = new FakePort(responder ?? (() => node('iq', { type: 'result' })))
	const patcher = new AppStatePatcher(port, provider ?? { keys: () => keyMaterial() })
	return { port, patcher }
}

// ---- HB-874 add. 1 / HB-888 add. 2 -------------------------------------------

test('HB-874 add. 1: non-decimal ephemeral/view/pre-key values fabricate nothing', async () => {
	const low = []
	const { port, events } = makeNotifications({ onPreKeyCountLow: (count) => low.push(count) })
	port.emitNode('notification', notif('n1', '111@g.us', 'w:gp2', [node('ephemeral', { expiration: '0x10' })]))
	port.emitNode('notification', notif('n2', '111@g.us', 'w:gp2', [node('ephemeral', { expiration: '1.5' })]))
	port.emitNode('notification', notif('n3', '111@g.us', 'w:gp2', [node('ephemeral', { expiration: '86400' })]))
	port.emitNode('notification', notif('n4', '222@newsletter', 'newsletter', [node('view', {}, '0x10')]))
	port.emitNode('notification', notif('n5', 's.whatsapp.net', 'encrypt', [node('count', { value: '0x2' })]))
	port.emitNode('notification', notif('n6', 's.whatsapp.net', 'encrypt', [node('count', { value: '2' })]))
	await flush()
	assert.deepEqual(events, [
		{ name: 'groups.update', payload: { groups: [{ id: '111@g.us', ephemeralDuration: 86400 }] } },
		{ name: 'newsletter.view', payload: { jid: '222@newsletter' } }
	])
	assert.deepEqual(low, [2])
})

test('HB-888 add. 2: non-decimal metadata/insight counts refuse the payload', () => {
	for (const bad of ['0x10', '1.5', '1e3', 1.5, ' 16']) {
		assert.throws(
			() => parseNewsletterMetadata({ id: '111@newsletter', subscribers: bad }),
			hasCode('service/invalid-response'),
			`subscribers=${String(bad)}`
		)
		assert.throws(
			() => parseNewsletterMetadata({ id: '111@newsletter', creation_time: bad }),
			hasCode('service/invalid-response'),
			`creation=${String(bad)}`
		)
		assert.throws(() => parseNewsletterInsights([{ metric: 'views', value: bad }]), hasCode('service/invalid-response'))
	}

	const ok = parseNewsletterMetadata({ id: '111@newsletter', subscribers: '16', creation_time: 1700000000 })
	assert.equal(ok.subscribers, 16)
	assert.equal(ok.creationTime, 1700000000)
})

// ---- HB-775 add. 1 / HB-1004 add. 7 / HB-676 add. 27 -------------------------

test('HB-775 add. 1: non-function notification callbacks refuse at construction', () => {
	const port = new FakePort(() => node('iq', { type: 'result' }))
	for (const options of [{ onAppStateDirty: 'x' }, { onDevicesUpdate: 42 }, { onPreKeyCountLow: {} }, { onDisappearingMode: true }]) {
		assert.throws(() => new NotificationsService(port, new TypedBus(), options), hasCode('service/invalid-request'))
	}
})

test('HB-1004 add. 7: mutating notification options after construction changes nothing', async () => {
	const dirty = []
	const options = { onAppStateDirty: (name) => dirty.push(name) }
	const { port } = makeNotifications(options)
	options.onAppStateDirty = 'bogus'
	port.emitNode(
		'notification',
		notif('n1', 's.whatsapp.net', 'account_sync', [
			node('collection', { type: 'dirty', name: 'regular_low' }),
			node('blocklist', {}, [node('item', { jid: '628999@s.whatsapp.net', action: 'block' })])
		])
	)
	await flush()
	assert.deepEqual(dirty, ['regular_low'])
})

test('HB-676 add. 27: rejecting async callbacks never become unhandled rejections', async () => {
	let unhandled = 0
	const onUnhandled = () => {
		unhandled += 1
	}
	process.on('unhandledRejection', onUnhandled)
	try {
		const reject = async () => {
			throw new Error('host failure')
		}
		const { port, events } = makeNotifications({
			onAppStateDirty: reject,
			onDevicesUpdate: reject,
			onPreKeyCountLow: reject,
			onDisappearingMode: reject
		})
		port.emitNode(
			'notification',
			notif('n1', 's.whatsapp.net', 'account_sync', [
				node('collection', { type: 'dirty', name: 'regular_low' }),
				node('disappearing_mode', { duration: '86400', t: '1700000000' }),
				node('blocklist', {}, [node('item', { jid: '628999@s.whatsapp.net', action: 'block' })])
			])
		)
		port.emitNode('notification', notif('n2', 's.whatsapp.net', 'server_sync', [node('collection', { name: 'regular_high' })]))
		port.emitNode(
			'notification',
			notif('n3', '628999@s.whatsapp.net', 'devices', [node('add', {}, [node('device', { jid: '628999:1@s.whatsapp.net' })])])
		)
		port.emitNode('notification', notif('n4', 's.whatsapp.net', 'encrypt', [node('count', { value: '2' })]))
		await flush()
		await flush()
		assert.equal(unhandled, 0)
		// Later children still parse after a rejecting callback.
		assert.ok(events.some((event) => event.name === 'blocklist.update'))
		assert.equal(port.sent.filter((sent) => sent.tag === 'ack').length, 0, 'no service ack; the core owns it')
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})

// ---- HB-657 add. 1 / HB-672 add. 5 residue ------------------------------------

test('HB-657 add. 1: non-group notifications from the wrong sender fabricate nothing', async () => {
	const dirty = []
	const devices = []
	const { port, events } = makeNotifications({
		onAppStateDirty: (name) => dirty.push(name),
		onDevicesUpdate: (update) => devices.push(update)
	})
	const user = '628999@s.whatsapp.net'
	port.emitNode('notification', notif('a', user, 'account_sync', [node('collection', { type: 'dirty', name: 'regular_low' })]))
	port.emitNode('notification', notif('b', user, 'server_sync', [node('collection', { name: 'regular_low' })]))
	port.emitNode(
		'notification',
		notif('c', user, 'mex', [
			node('update', { op_name: 'MessageCappingInfoNotification' }, JSON.stringify({ data: { xwa2_notify_new_chat_messages_capping_info_update: { total_quota: 5 } } }))
		])
	)
	port.emitNode('notification', notif('d', user, 'newsletter', [node('reaction', { message_id: 'm1' }, [node('reaction', { code: 'x' })])]))
	port.emitNode('notification', notif('e', '123@g.us', 'devices', [node('add', {}, [node('device', { jid: '628123:1@s.whatsapp.net' })])]))
	port.emitNode('notification', notif('f', 's.whatsapp.net', 'picture', [node('set', { id: 'pic1' })]))
	await flush()
	assert.deepEqual(dirty, [])
	assert.deepEqual(devices, [])
	assert.deepEqual(events, [])
	// HB-1035 add. 1 (F3): the client core owns the notification
	// ack; the service sends none, so this count is 0.
	assert.equal(port.sent.filter((sent) => sent.tag === 'ack').length, 0, 'no service ack; the core owns it')
	// Controls: the right senders still route.
	port.emitNode('notification', notif('g', 's.whatsapp.net', 'server_sync', [node('collection', { name: 'regular_low' })]))
	port.emitNode('notification', notif('h', '222@newsletter', 'newsletter', [node('view', {}, '7')]))
	await flush()
	assert.deepEqual(dirty, ['regular_low'])
	assert.deepEqual(events, [{ name: 'newsletter.view', payload: { jid: '222@newsletter', count: 7 } }])
})

test('HB-672 add. 5 (residue): picture delete emits no bare groups.update', async () => {
	const { port, events } = makeNotifications()
	port.emitNode('notification', notif('p1', '111@g.us', 'picture', [node('delete', { hash: 'abc' })]))
	port.emitNode('notification', notif('p2', '111@g.us', 'picture', [node('set', { id: 'pic1' })]))
	await flush()
	assert.deepEqual(events, [
		{ name: 'contacts.update', payload: { contacts: [{ id: '111@g.us', imgUrl: 'removed' }] } },
		{ name: 'contacts.update', payload: { contacts: [{ id: '111@g.us', imgUrl: 'changed' }] } },
		{ name: 'groups.update', payload: { groups: [{ id: '111@g.us', pictureId: 'pic1' }] } }
	])
})

// ---- HB-631 add. 2 / HB-593 add. 1+2 / HB-988 add. 2 / add. 25 / add. 32 ------

test('HB-631 add. 2: a patch queued at dispose refuses instead of sending from reset state', async () => {
	let releaseFirst
	const firstGate = new Promise((resolve) => {
		releaseFirst = resolve
	})
	const { port, patcher } = makePatcher(async (queried, count) => {
		if (count === 1) {
			await firstGate
		}

		return node('iq', { type: 'result' })
	})
	const first = patcher.applyPatch(patchSpec())
	const second = patcher.applyPatch(patchSpec({ index: ['pin_v1', '628111@s.whatsapp.net'] }))
	await flush()
	assert.equal(port.queries.length, 1)
	patcher.dispose()
	releaseFirst()
	// The in-flight patch also refuses: disposed during its
	// send, it must not commit from the reset state either.
	await assert.rejects(first, hasCode('service/disposed'))
	await assert.rejects(second, hasCode('service/disposed'))
	assert.equal(port.queries.length, 1)
	assert.equal(patcher.collectionState('regular_low'), undefined)
	// A call made after dispose captures the new generation and works.
	await patcher.applyPatch(patchSpec())
	assert.equal(port.queries.length, 2)
	assert.equal(patcher.collectionState('regular_low').version, 1)
})

test('HB-593 add. 1: indexValueMap entries must name full 32-byte MACs', () => {
	const { patcher } = makePatcher()
	const base = { version: 3, hash: new Uint8Array(128) }
	for (const bad of ['x', null, 42, new Uint8Array(3), new Uint8Array(33)]) {
		assert.throws(
			() => patcher.resyncCollection('regular_low', { ...base, indexValueMap: new Map([['k', bad]]) }),
			hasCode('service/invalid-request')
		)
	}

	assert.throws(
		() => patcher.resyncCollection('regular_low', { ...base, indexValueMap: new Map([['', new Uint8Array(32)]]) }),
		hasCode('service/invalid-request')
	)
	patcher.resyncCollection('regular_low', { version: 3, hash: foldHash([new Uint8Array(32).fill(9)]), indexValueMap: new Map([['k', new Uint8Array(32).fill(9)]]) })
	assert.equal(patcher.collectionState('regular_low').indexValueMap.get('k').length, 32)
})

test('HB-593 add. 2: collection versions at the uint32 wrap refuse', () => {
	const { patcher } = makePatcher()
	const state = (version) => ({ version, hash: new Uint8Array(128), indexValueMap: new Map() })
	assert.throws(() => patcher.resyncCollection('regular_low', state(4294967295)), hasCode('service/invalid-request'))
	assert.throws(() => patcher.resyncCollection('regular_low', state(4294967296)), hasCode('service/invalid-request'))
	patcher.resyncCollection('regular_low', state(4294967294))
	assert.equal(patcher.collectionState('regular_low').version, 4294967294)
})

test('HB-988 add. 2: SYNC_ACTION_FIELD and SERVICE_EVENT_NAMES are frozen', () => {
	assert.ok(Object.isFrozen(SYNC_ACTION_FIELD))
	assert.ok(Object.isFrozen(SERVICE_EVENT_NAMES))
	assert.throws(() => {
		SYNC_ACTION_FIELD.archive = 2
	}, TypeError)
	assert.equal(SYNC_ACTION_FIELD.archive, 17)
	assert.throws(() => SERVICE_EVENT_NAMES.splice(0, 1), TypeError)
	assert.ok(SERVICE_EVENT_NAMES.includes('chats.update'))
})

test('HB-1004 add. 25: a flipping valueEncryptionKey getter cannot reach the cipher', () => {
	const flip = getter([new Uint8Array(32).fill(2), new Uint8Array(16).fill(2)])
	const keys = keyMaterial()
	Object.defineProperty(keys, 'valueEncryptionKey', { get: () => flip.value })
	const { patcher } = makePatcher(undefined, { keys: () => keys })
	const built = patcher.buildPatchNode(patchSpec())
	assert.equal(built.tag, 'iq')
})

test('HB-1004 add. 32 (residue): spec.index element and spec.operation getters are read once', async () => {
	const { port, patcher } = makePatcher()
	const element = getter(['archive', 42])
	const operation = getter(['SET', 'REMOVE'])
	await patcher.applyPatch(patchSpec({ index: ['archive', element.value === 'archive' ? '628111@s.whatsapp.net' : element.value], operation: operation.value }))
	assert.equal(port.queries.length, 1)
	assert.equal(patcher.collectionState('regular_low').indexValueMap.size, 1)
	// Direct getter forms: element flips to 42 on a second read,
	// operation flips to REMOVE; the snapshot must keep the first.
	const element2 = getter(['628111@s.whatsapp.net', 42])
	const index = ['archive']
	Object.defineProperty(index, '1', { get: () => element2.value, enumerable: true })
	index.length = 2
	const operation2 = getter(['SET', 'REMOVE'])
	const spec = patchSpec({ index })
	Object.defineProperty(spec, 'operation', { get: () => operation2.value, enumerable: true })
	await patcher.applyPatch(spec)
	assert.equal(port.queries.length, 2)
	assert.equal(patcher.collectionState('regular_low').version, 2)
	assert.equal(patcher.collectionState('regular_low').indexValueMap.size, 1)
})

// ---- HB-858 add. 1 / HB-1004 add. 7 (chatModify facet, wave 1) ----------------

test('HB-858 add. 1: whitespace-only jids refuse in chatModify and favorites', async () => {
	const port = new FakePort(() => node('iq', { type: 'result' }))
	const chats = new ChatsService(port, new TypedBus())
	await assert.rejects(chats.chatModify(' ', { archive: true }), hasCode('service/invalid-request'))
	await assert.rejects(chats.addToFavorites([' ']), hasCode('service/invalid-request'))
	await assert.rejects(chats.removeFromFavorites(['\t\n']), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0)
})

// ---- HB-591 add. 9 / HB-997 ----------------------------------------------------

const usernameReply = (entries) =>
	node('iq', { type: 'result' }, [
		node('usync', {}, [node('list', {}, entries.map(([jid, name]) => node('user', { jid }, [node('username', {}, name)])))])
	])

test('HB-591 add. 9: duplicated <user> entries answer first-wins on both surfaces', async () => {
	const entries = [
		['628111@s.whatsapp.net', 'first.name'],
		['628111@s.whatsapp.net', 'second.name']
	]
	assert.deepEqual(parseUsernameList(usernameReply(entries).content[0].content[0]), [{ jid: '628111@s.whatsapp.net', username: 'first.name' }])
	const port = new FakePort(() => usernameReply(entries))
	const service = new UsernameService(port)
	assert.deepEqual(await service.queryUsernames(['628111@s.whatsapp.net']), [{ jid: '628111@s.whatsapp.net', username: 'first.name' }])
	assert.deepEqual(await service.queryUsername('628111@s.whatsapp.net'), { jid: '628111@s.whatsapp.net', username: 'first.name' })
})

test('HB-997: null options and bad sidGenerator refuse structured', async () => {
	const port = new FakePort(() => usernameReply([['628111@s.whatsapp.net', 'alice']]))
	assert.throws(() => new UsernameService(port, null), hasCode('username/invalid-input'))
	assert.throws(() => new UsernameService(port, 42), hasCode('username/invalid-input'))
	assert.throws(() => new UsernameService(port, { sidGenerator: 42 }), hasCode('username/invalid-input'))
	assert.throws(() => buildUsernameQueryNode(['628111@s.whatsapp.net'], null), hasCode('username/invalid-input'))
	const throwing = new UsernameService(port, {
		sidGenerator: () => {
			throw new Error('host boom')
		}
	})
	await assert.rejects(throwing.queryUsername('628111@s.whatsapp.net'), hasCode('username/sid-generator-failed'))
	const ok = new UsernameService(port, { sidGenerator: () => 'fixed-sid' })
	assert.deepEqual(await ok.queryUsername('628111@s.whatsapp.net'), { jid: '628111@s.whatsapp.net', username: 'alice' })
})

// ---- HB-963 add. 1 / HB-1004 add. 20 / add. 30 residue -------------------------

const makeNewsletter = () => {
	const port = new FakePort((queried) => {
		const queryId = queried.content[0].attrs.query_id
		const paths = { '24404358912487870': 'xwa2_newsletter_join_v2' }
		return mexResult(paths[queryId] ?? 'xwa2_newsletter_join_v2', {})
	})
	return { port, service: new NewsletterService(port, new TypedBus()) }
}
const batchTargets = (port) =>
	port.queries.map((queried) => JSON.parse(new TextDecoder().decode(queried.content[0].content)).variables.newsletter_id)

test('HB-963 add. 1: batch delayMs clamps to the 32-bit timer ceiling', async () => {
	const { service } = makeNewsletter()
	const sleeps = []
	const outcomes = await service.newsletterBatchAction('follow', ['111@newsletter', '222@newsletter'], {
		delayMs: 3000000000,
		// fix2048 (HB-676 addendum 236): only a void sleep ack proves
		// the pacing wait, so the fixture must not return push's count.
		sleep: async (ms) => {
			sleeps.push(ms)
		}
	})
	assert.deepEqual(sleeps, [2147483647])
	assert.deepEqual(outcomes, [
		{ jid: '111@newsletter', ok: true },
		{ jid: '222@newsletter', ok: true }
	])
})

test('HB-1004 add. 20: batch options getters are read once', async () => {
	const { port, service } = makeNewsletter()
	const sleeps = []
	// fix2048 (HB-676 addendum 236): void ack only, as above.
	const sleepFlip = getter([
		async (ms) => {
			sleeps.push(ms)
		},
		'bogus'
	])
	const delayFlip = getter([5, -100])
	const options = {}
	Object.defineProperty(options, 'sleep', { get: () => sleepFlip.value, enumerable: true })
	Object.defineProperty(options, 'delayMs', { get: () => delayFlip.value, enumerable: true })
	const outcomes = await service.newsletterBatchAction('follow', ['111@newsletter', '222@newsletter'], options)
	assert.deepEqual(sleeps, [5])
	assert.deepEqual(outcomes.map((outcome) => outcome.ok), [true, true])
	assert.deepEqual(batchTargets(port), ['111@newsletter', '222@newsletter'])
})

test('HB-1004 add. 20: forwarded-info getter fields are read once', () => {
	const jidFlip = getter(['111@newsletter', '628999@s.whatsapp.net'])
	const typeFlip = getter(['text', 42])
	const info = { newsletterName: 'Chan' }
	Object.defineProperty(info, 'newsletterJid', { get: () => jidFlip.value, enumerable: true })
	Object.defineProperty(info, 'contentType', { get: () => typeFlip.value, enumerable: true })
	const normalized = normalizeForwardedNewsletterInfo(info)
	assert.equal(normalized.newsletterJid, '111@newsletter')
	assert.equal(normalized.contentType, 'text')
})

test('HB-1004 add. 30 (residue): batch element getters cannot retarget a follow', async () => {
	const { port, service } = makeNewsletter()
	const flip = getter(['222@newsletter', '628999@s.whatsapp.net'])
	const jids = ['111@newsletter']
	Object.defineProperty(jids, '1', { get: () => flip.value, enumerable: true })
	jids.length = 2
	const outcomes = await service.newsletterBatchAction('follow', jids, { delayMs: 0 })
	assert.deepEqual(batchTargets(port), ['111@newsletter', '222@newsletter'])
	assert.deepEqual(outcomes.map((outcome) => outcome.ok), [true, true])
	// Mid-flight mutation of the caller's array changes nothing.
	const live = ['111@newsletter', '222@newsletter']
	const pending = service.newsletterBatchAction('follow', live, {
		delayMs: 1,
		sleep: async () => {
			live[1] = '628999@s.whatsapp.net'
		}
	})
	await pending
	assert.deepEqual(batchTargets(port).slice(2), ['111@newsletter', '222@newsletter'])
})

// ---- HB-1004 add. 25 (newsletter-status) / add. 12 residue ---------------------

test('HB-1004 add. 25: a flipping viewerRole getter cannot pass the admin gate', async () => {
	const port = new FakePort(() => node('iq', { type: 'result' }))
	const roleFlip = getter(['GUEST', 'OWNER'])
	const metadata = { id: '111@newsletter', name: 'Chan' }
	Object.defineProperty(metadata, 'viewerRole', { get: () => roleFlip.value, enumerable: true })
	const service = new ChannelStatusService(port, async () => metadata, new TypedBus())
	await assert.rejects(service.postTextStatus('111@newsletter', 'hello'), hasCode('newsletter-status/not-admin'))
	assert.equal(port.sent.length, 0)
	const owner = new ChannelStatusService(port, async () => ({ id: '111@newsletter', name: 'Chan', viewerRole: 'OWNER' }), new TypedBus())
	await owner.postTextStatus('111@newsletter', 'hello')
	assert.equal(port.sent.length, 1)
})

test('HB-1004 add. 12 (residue): StatusStore maxEntries getter is read once', () => {
	const flip = getter([2, Number.NaN])
	const options = {}
	Object.defineProperty(options, 'maxEntries', { get: () => flip.value, enumerable: true })
	const store = makeStatusStore(options)
	for (let index = 0; index < 10; index++) {
		store.saveStatus({
			id: `s${index}`,
			author: '628111@s.whatsapp.net',
			timestamp: index,
			content: { text: 'x' }
		})
	}

	assert.equal(store.size, 2)
})

// ---- HB-1004 add. 37 ------------------------------------------------------------

const productReply = (childTag) =>
	node('iq', { type: 'result' }, [
		node(childTag, {}, [node('product', {}, [node('id', {}, 'p1'), node('name', {}, 'Kopi')])])
	])
const wireText = (queried, tag) => {
	const find = (entry) => {
		if (!entry || typeof entry !== 'object') {
			return undefined
		}

		if (entry.tag === tag && entry.content instanceof Uint8Array) {
			return new TextDecoder().decode(entry.content)
		}

		for (const child of Array.isArray(entry.content) ? entry.content : []) {
			const found = find(child)
			if (found !== undefined) {
				return found
			}
		}

		return undefined
	}
	return find(queried)
}

test('HB-1004 add. 37: product field getters cannot ride the wire coerced', async () => {
	const port = new FakePort(() => productReply('product_catalog_edit'))
	const business = new BusinessService(port, new TypedBus())
	const nameFlip = getter(['Kopi', {}])
	const priceFlip = getter([15000, Number.POSITIVE_INFINITY])
	const hiddenFlip = getter([false, 1])
	const urlFlip = getter(['https://example.invalid/a.jpg', 42])
	const product = {}
	Object.defineProperty(product, 'name', { get: () => nameFlip.value, enumerable: true })
	Object.defineProperty(product, 'price', { get: () => priceFlip.value, enumerable: true })
	Object.defineProperty(product, 'isHidden', { get: () => hiddenFlip.value, enumerable: true })
	const imageUrls = []
	Object.defineProperty(imageUrls, '0', { get: () => urlFlip.value, enumerable: true })
	imageUrls.length = 1
	product.imageUrls = imageUrls
	await business.updateProduct('p1', product)
	assert.equal(wireText(port.queries[0], 'name'), 'Kopi')
	assert.equal(wireText(port.queries[0], 'price'), '15000')
	assert.equal(wireText(port.queries[0], 'url'), 'https://example.invalid/a.jpg')
	const productNode = port.queries[0].content[0].content[0]
	assert.equal(productNode.attrs.is_hidden, 'false')
})

test('HB-1004 add. 37: deleteProduct id getters and mid-flight mutation send only validated ids', async () => {
	const port = new FakePort(() => node('iq', { type: 'result' }, [node('product_catalog_delete', { deleted_count: '1' })]))
	const business = new BusinessService(port, new TypedBus())
	const flip = getter(['id1', ''])
	const ids = []
	Object.defineProperty(ids, '0', { get: () => flip.value, enumerable: true })
	ids.length = 1
	assert.deepEqual(await business.deleteProduct(ids), { deleted: 1 })
	assert.equal(wireText(port.queries[0], 'id'), 'id1')
})

test('HB-1004 add. 37: a flipping presence identity emits no empty-id update', async () => {
	const port = new FakePort(() => node('iq', { type: 'result' }))
	const bus = new TypedBus()
	const events = []
	bus.on('presence.update', (payload) => events.push(payload))
	const idFlip = getter(['628628@s.whatsapp.net', ''])
	const me = { name: 'Tester' }
	Object.defineProperty(me, 'id', { get: () => idFlip.value, enumerable: true })
	port.me = me
	const presence = new PresenceService(port, bus)
	await presence.sendPresenceUpdate('available')
	// HB-795 addendum 38 (G49): the self-echo now carries
	// its state under the canonical id, like the inbound shape.
	assert.equal(events.length, 1)
	assert.equal(events[0].id, '628628@s.whatsapp.net')
	assert.equal(events[0].presences['628628@s.whatsapp.net'].lastKnownPresence, 'available')
	assert.equal(typeof events[0].presences['628628@s.whatsapp.net'].lastSeen, 'number')
	assert.equal(port.sent.length, 1)
})
