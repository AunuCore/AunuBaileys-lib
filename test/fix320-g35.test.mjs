// fix320-g35.test.mjs — batch 3.0.20 group G35 (run-2739, focus 4
// groups/chats) regressions: newsletter/privacy constructors
// without slot guards, the client event bridge's partial start
// and leaking dispose, the uncapped privacy-settings category
// scan, chatModify/favorites accepting ghost chat ids, the
// suffix-only notification sender binding, and group/community
// id segments without a digit cap. Fully offline against fake
// ports and buses.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/bus.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { ClientEventBridge } from '../dist/esm/services/event-bridge.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PrivacyService } from '../dist/esm/services/privacy.js'

const n = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const iqOk = (content = []) => ({ tag: 'iq', attrs: { type: 'result' }, content })

const isInvalidRequest = (err) => err instanceof KernelError && err.code === 'service/invalid-request'

const tick = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

// ---- HB-975 addendum 56: newsletter/privacy constructor slot guards ---------

test('HB-975 addendum 56: NewsletterService and PrivacyService refuse missing slots at construction (fix320-newsletter-privacy-constructor-slot-guards)', async () => {
	// A port without query used to construct cleanly and die raw
	// (TypeError) on the first call.
	assert.throws(() => new NewsletterService({}), isInvalidRequest)
	assert.throws(() => new PrivacyService({}), isInvalidRequest)
	assert.throws(() => new NewsletterService(null), isInvalidRequest)
	assert.throws(() => new PrivacyService(null), isInvalidRequest)

	// A throwing port.query getter takes the same structured refusal.
	const evilPort = {}
	Object.defineProperty(evilPort, 'query', {
		get() {
			throw new Error('query getter boom')
		}
	})
	assert.throws(() => new NewsletterService(evilPort), isInvalidRequest)
	assert.throws(() => new PrivacyService(evilPort), isInvalidRequest)

	// A bus whose emit getter throws used to escape construction raw.
	const evilBus = {}
	Object.defineProperty(evilBus, 'emit', {
		get() {
			throw new Error('emit getter boom')
		}
	})
	const okPort = { query: async () => iqOk() }
	assert.throws(() => new NewsletterService(okPort, evilBus), isInvalidRequest)
	assert.throws(() => new PrivacyService(okPort, evilBus), isInvalidRequest)

	// A bus without emit: setPrivacy used to land its query and only
	// then die raw on the emit — the caller saw failure for a write
	// that had already taken effect. Construction refuses it now,
	// so no query ever departs.
	const sent = []
	const recordingPort = {
		query: async (node) => {
			sent.push(node)
			return iqOk()
		}
	}
	assert.throws(() => new PrivacyService(recordingPort, {}), isInvalidRequest)
	assert.throws(() => new NewsletterService(recordingPort, {}), isInvalidRequest)
	assert.equal(sent.length, 0)

	// Controls: healthy construction, and a privacy write resolves
	// and emits.
	const bus = new TypedBus()
	const emits = []
	bus.on('settings.update', (payload) => emits.push(payload))
	const privacy = new PrivacyService(recordingPort, bus)
	await privacy.setPrivacy('last', 'all')
	assert.equal(sent.length, 1)
	assert.deepEqual(emits, [{ category: 'last', value: 'all' }])
	assert.ok(new NewsletterService(okPort, bus) instanceof NewsletterService)
	assert.ok(new NewsletterService(okPort) instanceof NewsletterService)
})

// ---- HB-889 addendum 2: event bridge start rollback + dispose isolation -----

const makeFakeClientBus = () => {
	const subs = new Map()
	const bus = {
		subs,
		failOnCall: -1,
		badHandle: false,
		calls: 0,
		on(event, handler) {
			bus.calls += 1
			if (bus.calls === bus.failOnCall) {
				throw new Error('subscribe boom')
			}

			if (bus.badHandle) {
				return 42
			}

			if (!subs.has(event)) {
				subs.set(event, new Set())
			}

			subs.get(event).add(handler)
			return () => { subs.get(event)?.delete(handler) } // fix1992: void ack; delete() boolean is a refused primitive ack
		},
		emit(event, payload) {
			for (const handler of [...(subs.get(event) ?? [])]) {
				handler(payload)
			}
		},
		count() {
			let total = 0
			for (const set of subs.values()) {
				total += set.size
			}

			return total
		}
	}
	return bus
}

test('HB-889 addendum 2: ClientEventBridge rolls back a partial start and isolates dispose (fix320-event-bridge-start-rollback-dispose-isolation)', () => {
	// Constructor slot reads are pinned under a guard.
	const evilOn = {}
	Object.defineProperty(evilOn, 'on', {
		get() {
			throw new Error('on getter boom')
		}
	})
	assert.throws(() => new ClientEventBridge(evilOn, new TypedBus()), isInvalidRequest)
	const evilEmit = {}
	Object.defineProperty(evilEmit, 'emit', {
		get() {
			throw new Error('emit getter boom')
		}
	})
	assert.throws(() => new ClientEventBridge(makeFakeClientBus(), evilEmit), isInvalidRequest)

	// Partial start: the second on() throws. The first subscription
	// must roll back, the failure is structured, and a retry starts
	// from zero instead of reading the half-started bridge as live.
	{
		const clientBus = makeFakeClientBus()
		clientBus.failOnCall = 2
		const serviceBus = new TypedBus()
		const seen = []
		serviceBus.on('creds.update', () => seen.push('creds'))
		serviceBus.on('connection.update', () => seen.push('conn'))
		const bridge = new ClientEventBridge(clientBus, serviceBus)
		assert.throws(() => bridge.start(), isInvalidRequest)
		assert.equal(clientBus.count(), 0, 'the partial start rolled its first subscription back')
		clientBus.failOnCall = -1
		bridge.start()
		assert.equal(clientBus.count(), 3)
		clientBus.emit('creds', {})
		clientBus.emit('close', {})
		assert.deepEqual(seen, ['creds', 'conn'])
		bridge.dispose()
		assert.equal(clientBus.count(), 0)
	}

	// A non-function unsubscribe handle is refused before commit.
	{
		const clientBus = makeFakeClientBus()
		clientBus.badHandle = true
		const bridge = new ClientEventBridge(clientBus, new TypedBus())
		assert.throws(() => bridge.start(), isInvalidRequest)
		clientBus.badHandle = false
		bridge.start()
		assert.equal(clientBus.count(), 3)
		bridge.dispose()
	}

	// Dispose isolation: the first off() throws. The remaining
	// subscriptions still release, the disposed bridge forwards
	// nothing (the leaked handler is inert), and a second dispose
	// retries the retained handle to zero.
	{
		const subs = new Map()
		let offCalls = 0
		const clientBus = {
			on(event, handler) {
				if (!subs.has(event)) {
					subs.set(event, new Set())
				}

				subs.get(event).add(handler)
				return () => {
					offCalls += 1
					if (offCalls === 1) {
						throw new Error('off boom')
					}

					subs.get(event)?.delete(handler)
				}
			},
			emit(event, payload) {
				for (const handler of [...(subs.get(event) ?? [])]) {
					handler(payload)
				}
			},
			count() {
				let total = 0
				for (const set of subs.values()) {
					total += set.size
				}

				return total
			}
		}
		const serviceBus = new TypedBus()
		const seen = []
		serviceBus.on('creds.update', () => seen.push('creds'))
		serviceBus.on('connection.update', () => seen.push('conn'))
		const bridge = new ClientEventBridge(clientBus, serviceBus)
		bridge.start()
		bridge.dispose()
		clientBus.emit('creds', {})
		clientBus.emit('connection', { state: 'open' })
		assert.deepEqual(seen, [], 'a disposed bridge forwards nothing, even through a leaked handler')
		assert.equal(clientBus.count(), 0, 'the transiently failing handle releases on the bounded retry pass')
		bridge.dispose()
		assert.equal(clientBus.count(), 0)
	}

	// A persistently failing unsubscribe stays recorded (inert)
	// instead of being lost: forwarding stops at dispose, and a
	// later start() reuses the retained subscription rather
	// than stacking a duplicate beside it.
	{
		const subs = new Map()
		const clientBus = {
			on(event, handler) {
				if (!subs.has(event)) {
					subs.set(event, new Set())
				}

				subs.get(event).add(handler)
				return () => {
					if (event === 'connection') {
						throw new Error('off always boom')
					}

					subs.get(event)?.delete(handler)
				}
			},
			emit(event, payload) {
				for (const handler of [...(subs.get(event) ?? [])]) {
					handler(payload)
				}
			},
			count() {
				let total = 0
				for (const set of subs.values()) {
					total += set.size
				}

				return total
			}
		}
		const serviceBus = new TypedBus()
		const seen = []
		serviceBus.on('connection.update', () => seen.push('conn'))
		const bridge = new ClientEventBridge(clientBus, serviceBus)
		bridge.start()
		bridge.dispose()
		assert.equal(clientBus.count(), 1, 'the persistently failing handle is retained, the rest released')
		clientBus.emit('connection', { state: 'open' })
		assert.deepEqual(seen, [], 'the retained handler is inert while disposed')
		bridge.start()
		assert.equal(clientBus.count(), 3, 'restart reuses the retained subscription, no duplicate')
		clientBus.emit('connection', { state: 'open' })
		assert.deepEqual(seen, ['conn'])
	}

	// Control: a healthy bridge forwards once and stops at dispose.
	{
		const clientBus = makeFakeClientBus()
		const serviceBus = new TypedBus()
		const seen = []
		serviceBus.on('creds.update', () => seen.push('creds'))
		const bridge = new ClientEventBridge(clientBus, serviceBus)
		bridge.start()
		bridge.start()
		clientBus.emit('creds', {})
		bridge.dispose()
		clientBus.emit('creds', {})
		assert.deepEqual(seen, ['creds'])
		assert.equal(clientBus.count(), 0)
	}
})

// ---- HB-982 addendum 88: privacy settings category cap ----------------------

test('HB-982 addendum 88: fetchPrivacySettings caps valid-unique categories under an examined budget (fix320-privacy-settings-category-cap)', async () => {
	const categories = (list) => list.map(([name, value]) => n('category', { name, value }))
	const serviceWith = (children) =>
		new PrivacyService({ query: async () => iqOk([n('privacy', {}, children)]) })

	// 20.000 unique categories used to grow the record without bound.
	const many = Array.from({ length: 20_000 }, (_, i) => [`cat${i}`, 'all'])
	const capped = await serviceWith(categories(many)).fetchPrivacySettings()
	assert.equal(Object.keys(capped).length, 256)
	assert.equal(capped['cat255'], 'all')
	assert.equal(capped['cat256'], undefined)

	// Invalid and duplicate entries do not spend the valid-unique cap.
	const mixed = [
		...Array.from({ length: 100 }, () => ['', 'all']),
		...Array.from({ length: 100 }, () => ['cat0', 'all']),
		...Array.from({ length: 256 }, (_, i) => [`cat${i}`, 'contacts'])
	]
	const mixedSettings = await serviceWith(categories(mixed)).fetchPrivacySettings()
	assert.equal(Object.keys(mixedSettings).length, 256)
	assert.equal(mixedSettings['cat0'], 'all', 'first copy still wins')
	assert.equal(mixedSettings['cat255'], 'contacts')

	// The examined budget bounds the raw scan: a valid entry behind
	// 20.000 invalid ones is beyond the scan, not collected.
	const shadowed = [...Array.from({ length: 20_000 }, () => ['', 'all']), ['last', 'all']]
	const shadowedSettings = await serviceWith(categories(shadowed)).fetchPrivacySettings()
	assert.deepEqual(shadowedSettings, {})

	// Control: a small response parses whole.
	const small = await serviceWith(
		categories([
			['last', 'all'],
			['profile', 'contacts'],
			['status', 'none']
		])
	).fetchPrivacySettings()
	assert.deepEqual(small, { last: 'all', profile: 'contacts', status: 'none' })
})

// ---- HB-858 addendum 2: chatModify/favorites chat-domain binding ------------

test('HB-858 addendum 2: chatModify and favorites bind the chat id to a recorded chat domain (fix320-chatmodify-chat-domain-binding)', async () => {
	const patches = []
	const patcher = {
		applyPatch: async (spec) => {
			patches.push(spec)
		}
	}
	const bus = new TypedBus()
	const emits = []
	bus.on('chats.update', (payload) => emits.push(payload))
	const chats = new ChatsService({ query: async () => iqOk() }, bus, patcher)

	const ghosts = [
		'abc',
		'123@evil.example',
		'@g.us',
		'@s.whatsapp.net',
		'abc@g.us',
		'abc@s.whatsapp.net',
		'abc@newsletter',
		'123@g.us@evil.example',
		'123:5@evil.example',
		`${'9'.repeat(33)}@g.us`,
		`${'9'.repeat(33)}@s.whatsapp.net`,
		'999999-628123@s.whatsapp.net'
	]
	for (const ghost of ghosts) {
		patches.length = 0
		emits.length = 0
		await assert.rejects(() => chats.chatModify(ghost, { archive: true }), isInvalidRequest, `${ghost} must refuse`)
		assert.equal(patches.length, 0, `${ghost} applied no patch`)
		assert.equal(emits.length, 0, `${ghost} emitted nothing`)
		await assert.rejects(() => chats.addToFavorites(['628123456789@s.whatsapp.net', ghost]), isInvalidRequest, `favorites ${ghost} must refuse`)
		assert.equal(patches.length, 0, `favorites ${ghost} applied no patch`)
	}

	// Controls: recorded chat domains resolve, and the patch index
	// and emit carry the canonical spelling (device and leading
	// zeros dropped, bare digits keyed as the phone-number chat).
	const controls = [
		['628123456789@s.whatsapp.net', '628123456789@s.whatsapp.net'],
		['120363123456789012@g.us', '120363123456789012@g.us'],
		['628111-1234567890@g.us', '628111-1234567890@g.us'],
		['628123:5@s.whatsapp.net', '628123@s.whatsapp.net'],
		['00628123@s.whatsapp.net', '628123@s.whatsapp.net'],
		['628123456789', '628123456789@s.whatsapp.net'],
		['123456789012345@lid', '123456789012345@lid'],
		['120363123456789012@newsletter', '120363123456789012@newsletter'],
		['status@broadcast', 'status@broadcast'],
		['1-628123@interop', '1-628123@interop']
	]
	for (const [input, canonical] of controls) {
		patches.length = 0
		emits.length = 0
		await chats.chatModify(input, { archive: true })
		assert.deepEqual(patches[0]?.index, ['archive', canonical], `${input} indexes ${canonical}`)
		assert.equal(emits[0]?.chats?.[0]?.id, canonical)
	}

	// Favorites control: canonical spellings dedupe to one entry.
	patches.length = 0
	await chats.addToFavorites(['628123:5@s.whatsapp.net', '628123@s.whatsapp.net'])
	assert.equal(patches.length, 1)
})

// ---- HB-657 addendum 7: notification sender canonical binding ----------------

test('HB-657 addendum 7: notification senders bind canonically per branch before any emit (fix320-notification-sender-canonical-binding)', async () => {
	const run = async (node) => {
		const bus = new TypedBus()
		const events = []
		for (const event of ['groups.update', 'groups.upsert', 'chats.update', 'chats.upsert', 'newsletter.view', 'contacts.update']) {
			bus.on(event, (payload) => events.push([event, payload]))
		}

		let handler
		const port = {
			onNode: (tag, fn) => {
				handler = fn
				return () => {}
			}
		}
		const svc = new NotificationsService(port, bus)
		svc.start()
		handler(node)
		await tick()
		svc.dispose()
		return events
	}
	const notif = (from, type, content, extra = {}) => n('notification', { from, id: 'N1', type, ...extra }, content)
	const subject = [n('subject', { subject: 'New Name' })]

	// Group branch: canonical sender emits; ghost, leading-zero,
	// overlong-segment and ghost-participant senders emit nothing.
	const groupOk = await run(notif('120363123456789012@g.us', 'w:gp2', subject))
	assert.deepEqual(groupOk, [['groups.update', { groups: [{ id: '120363123456789012@g.us', subject: 'New Name' }] }]])
	assert.deepEqual(await run(notif('abc@g.us', 'w:gp2', subject)), [])
	assert.deepEqual(await run(notif('00123@g.us', 'w:gp2', subject)), [])
	assert.deepEqual(await run(notif(`${'9'.repeat(33)}@g.us`, 'w:gp2', subject)), [])
	// A participant outside the user domains is not authoritative
	// for group state; a ghost-spelled user actor is omitted from
	// the event (HB-849 addendum 9), never emitted as a fact,
	// while the group's own statement stands.
	assert.deepEqual(await run(notif('120363123456789012@g.us', 'w:gp2', subject, { participant: '999@g.us' })), [])
	assert.deepEqual(await run(notif('120363123456789012@g.us', 'w:gp2', subject, { participant: 'abc@s.whatsapp.net' })), [
		['groups.update', { groups: [{ id: '120363123456789012@g.us', subject: 'New Name' }] }]
	])
	// A device suffix is stripped to the canonical group id.
	const groupDevice = await run(notif('120363123456789012:5@g.us', 'w:gp2', subject))
	assert.deepEqual(groupDevice, [['groups.update', { groups: [{ id: '120363123456789012@g.us', subject: 'New Name' }] }]])

	// Server-sent create still upserts the embedded group (control).
	const serverCreate = await run(
		notif('@s.whatsapp.net', 'w:gp2', [n('create', {}, [n('group', { id: '120363123456789012', subject: 'Made' }, [])])])
	)
	assert.equal(serverCreate[0]?.[0], 'groups.upsert')
	assert.equal(serverCreate[0]?.[1]?.groups?.[0]?.id, '120363123456789012@g.us')

	// w:chat echoes only a recorded chat address, canonically.
	assert.deepEqual(await run(notif('abc@evil.example', 'w:chat', [])), [])
	assert.deepEqual(await run(notif('abc@s.whatsapp.net', 'w:chat', [])), [])
	assert.deepEqual(await run(notif('628123456789@s.whatsapp.net', 'w:chat', [])), [
		['chats.update', { chats: [{ id: '628123456789@s.whatsapp.net' }] }]
	])
	assert.deepEqual(await run(notif('120363123456789012@g.us', 'w:chat', [])), [
		['chats.update', { chats: [{ id: '120363123456789012@g.us' }] }]
	])

	// Newsletter branch: only a canonical channel id states facts.
	const view = [n('view', {}, '42')]
	assert.deepEqual(await run(notif('abc@newsletter', 'newsletter', view)), [])
	assert.deepEqual(await run(notif('00123@newsletter', 'newsletter', view)), [])
	assert.deepEqual(await run(notif('120363123456789012@newsletter', 'newsletter', view)), [
		['newsletter.view', { jid: '120363123456789012@newsletter', count: 42 }]
	])

	// Picture branch: the sender must be a canonical user/group/
	// channel address; the server and ghosts state nothing.
	const set = [n('set', { id: 'p1' })]
	assert.deepEqual(await run(notif('abc@s.whatsapp.net', 'picture', set)), [])
	assert.deepEqual(await run(notif('abc@g.us', 'picture', set)), [])
	assert.deepEqual(await run(notif('@s.whatsapp.net', 'picture', set)), [])
	assert.deepEqual(await run(notif('628123456789@s.whatsapp.net', 'picture', set)), [
		['contacts.update', { contacts: [{ id: '628123456789@s.whatsapp.net', imgUrl: 'changed' }] }]
	])
	assert.deepEqual(await run(notif('120363123456789012@g.us', 'picture', set)), [
		['contacts.update', { contacts: [{ id: '120363123456789012@g.us', imgUrl: 'changed' }] }],
		['groups.update', { groups: [{ id: '120363123456789012@g.us', pictureId: 'p1' }] }]
	])
})

// ---- HB-849 addendum 10: group/community id segment digit cap ---------------

test('HB-849 addendum 10: group and community id segments cap at 32 digits (fix320-group-id-segment-length-cap)', async () => {
	const seg32 = '9'.repeat(32)
	const seg33 = '9'.repeat(33)

	// Groups: an overlong segment refuses before any query departs.
	{
		const queries = []
		const port = {
			query: async (node) => {
				queries.push(node)
				return iqOk([n('group', { id: node.attrs.to, subject: 'Probe' }, [])])
			},
			onNode: () => () => {},
			sendNode: () => {},
			creds: () => ({})
		}
		const svc = new GroupsService(port)
		await assert.rejects(() => svc.getGroupMetadata(`${'9'.repeat(200)}@g.us`), isInvalidRequest)
		await assert.rejects(() => svc.getGroupMetadata(`${seg33}@g.us`), isInvalidRequest)
		await assert.rejects(() => svc.getGroupMetadata(`${seg32}-${seg33}@g.us`), isInvalidRequest)
		await assert.rejects(() => svc.getGroupMetadata(seg33), isInvalidRequest)
		assert.equal(queries.length, 0)

		// Controls: 32-digit segments (single and the legacy pair)
		// resolve, and a bare canonical phone_number still keys as
		// the PN address on a roster entry.
		const meta = await svc.getGroupMetadata(`${seg32}@g.us`)
		assert.equal(meta.id, `${seg32}@g.us`)
		const pair = await svc.getGroupMetadata(`${seg32}-${seg32}@g.us`)
		assert.equal(pair.id, `${seg32}-${seg32}@g.us`)

		const rosterPort = {
			query: async (node) =>
				iqOk([
					n('group', { id: node.attrs.to, subject: 'Probe' }, [
						n('participant', { jid: '123456789012345@lid', phone_number: '628123456789' })
					])
				]),
			onNode: () => () => {},
			sendNode: () => {},
			creds: () => ({})
		}
		const roster = await new GroupsService(rosterPort).getGroupMetadata('120363123456789012@g.us')
		assert.equal(roster.participants[0]?.phoneNumber, '628123456789@s.whatsapp.net')
	}

	// Communities: the same cap at the community choke point.
	{
		const queries = []
		const port = {
			query: async (node) => {
				queries.push(node)
				return iqOk([n('community', { id: node.attrs.to.replace('@g.us', ''), subject: 'Probe' }, [])])
			},
			onNode: () => () => {},
			sendNode: () => {},
			creds: () => ({})
		}
		const svc = new CommunitiesService(port)
		await assert.rejects(() => svc.communityMetadata(`${'9'.repeat(200)}@g.us`), isInvalidRequest)
		await assert.rejects(() => svc.communityMetadata(`${seg33}@g.us`), isInvalidRequest)
		await assert.rejects(() => svc.communityMetadata(`${seg33}-${seg32}@g.us`), isInvalidRequest)
		assert.equal(queries.length, 0)

		const meta = await svc.communityMetadata(`${seg32}@g.us`)
		assert.equal(meta.id, `${seg32}@g.us`)
		assert.equal(queries.length, 1)
	}
})
