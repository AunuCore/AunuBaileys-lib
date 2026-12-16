// fix319-d-groups.test.mjs — 3.0.19 regression tests
// (groups/chats/notifications/newsletter cluster):
// - HB-1007 add. 3: USync contact answers were not bound to the
//   requested user (status/business/sidelist/feature parsed the
//   first <user> unchecked; onWhatsApp minted verdicts for
//   unrequested numbers).
// - HB-1018 add. 24: C0/DEL control bytes passed every whitespace
//   identifier guard; participantIdOf also passed internal
//   whitespace into rosters and events.
// - HB-982 add. 8: childrenOf/childrenNamed filtered the whole
//   content before callers sliced to a cap, and parsers rescanned
//   per childOf tag.
// - HB-982 add. 9: caller arrays were spread + fully validated
//   before the encode-side cap was checked.
// - HB-982 add. 10: nested caps multiplied (groups x participants,
//   notification children x participants) with no total budget.
// - HB-1004 add. 60: content/insights getters were read twice in
//   the iq helpers and newsletter list parsers.
// - HB-982 add. 17: focus-4 identifiers had no length cap and
//   fetchInsights mapped an unbounded metrics array.
// - HB-676 add. 37: bus emit orphaned thenable listener results.
// - HB-1004 add. 67: newsletter metric/picture getters read twice.
// Fully offline: fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { CommunitiesService } from '../dist/esm/services/communities.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { GroupsService, parseGroupNode } from '../dist/esm/services/groups.js'
import { childrenNamed, childrenOf, textOf } from '../dist/esm/services/iq.js'
import {
	NewsletterService,
	extractNewsletterInviteCode,
	parseNewsletterInsights,
	parseNewsletterMetadata,
	parseNewsletterPendingInvites,
	parseNewsletterSubscribedList
} from '../dist/esm/services/newsletter.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PresenceService } from '../dist/esm/services/presence.js'

const hasCode = (code) => (err) => err && err.code === code
const USER = '6281234567890@s.whatsapp.net'
const GROUP = '120363000000000002@g.us'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}
const iq = (content, attrs = {}) => node('iq', { type: 'result', ...attrs }, content)

const makeBus = () => {
	const events = []
	const listeners = new Map()
	return {
		events,
		emit(name, payload) {
			events.push([name, payload])
			for (const fn of listeners.get(name) ?? []) {
				fn(payload)
			}
		},
		on(name, fn) {
			if (!listeners.has(name)) {
				listeners.set(name, new Set())
			}

			listeners.get(name).add(fn)
			return () => listeners.get(name).delete(fn)
		}
	}
}

const makePort = (responder = () => iq([])) => {
	const port = {
		sent: [],
		queries: [],
		handlers: new Map(),
		sendNode(sent) {
			port.sent.push(sent)
		},
		async query(sent) {
			port.queries.push(sent)
			return responder(sent)
		},
		onNode(tag, fn) {
			port.handlers.set(tag, fn)
			return () => port.handlers.delete(tag)
		},
		state() {
			return 'open'
		},
		creds() {
			return { me: { id: USER, name: 'Tester' } }
		}
	}
	return port
}

const usyncIq = (users) => iq([node('usync', {}, [node('list', {}, users)])])
const userNode = (jid, children) => node('user', { jid }, children)

// ---- HB-1007 add. 3: USync identity binding ----

test('HB-1007 add. 3: fetchStatus/business/sidelist/feature refuse another user, matching user parses', async () => {
	const status = new ContactsService(
		makePort(() => usyncIq([userNode('628999@s.whatsapp.net', [node('status', { t: '1700000000' }, 'orang lain')])]))
	)
	await assert.rejects(() => status.fetchStatus(USER), hasCode('service/invalid-response'))

	const business = new ContactsService(
		makePort(() =>
			usyncIq([
				userNode('628999@s.whatsapp.net', [
					node('business', {}, [node('verified_name', { level: 'high' }, 'Bisnis Lain')])
				])
			])
		)
	)
	await assert.rejects(() => business.fetchBusinessInfo(USER), hasCode('service/invalid-response'))

	const sidelist = new ContactsService(
		makePort(() => usyncIq([userNode('628999@lid', [node('sidelist', { type: 'contact' })])]))
	)
	await assert.rejects(() => sidelist.fetchSidelistInfo('6281234567890@lid'), hasCode('service/invalid-response'))

	const feature = new ContactsService(
		makePort(() => usyncIq([userNode('628999@s.whatsapp.net', [node('feature', {}, [node('document', { value: '1' })])])]))
	)
	await assert.rejects(() => feature.fetchDeviceFeatures(USER), hasCode('service/invalid-response'))

	// Control: the requested user's own answer still parses.
	const own = new ContactsService(
		makePort(() => usyncIq([userNode(USER, [node('status', { t: '1700000000' }, 'punya sendiri')])]))
	)
	const result = await own.fetchStatus(USER)
	assert.equal(result.jid, USER)
	assert.equal(result.status, 'punya sendiri')
})

test('HB-1007 add. 3: onWhatsApp drops unrequested verdicts, requested number falls back unverified', async () => {
	const contacts = new ContactsService(
		makePort(() => usyncIq([userNode('628999@s.whatsapp.net', [node('contact', { type: 'in' }, '+999')])]))
	)
	assert.deepEqual(await contacts.onWhatsApp(['6281234567890']), [{ jid: USER, exists: false, verified: false }])

	const own = new ContactsService(
		makePort(() => usyncIq([userNode(USER, [node('contact', { type: 'in' }, '+6281234567890')])]))
	)
	assert.deepEqual(await own.onWhatsApp(['6281234567890']), [{ jid: USER, exists: true }])
})

// ---- HB-1018 add. 24: control bytes in identifiers ----

test('HB-1018 add. 24: control-byte and internal-whitespace identifiers refused or dropped', async () => {
	// Parser: a control-byte group id is malformed, a participant
	// with internal whitespace/control names nobody.
	assert.throws(
		() => parseGroupNode(node('group', { id: '120\u0001@g.us', subject: 'S' }, [])),
		hasCode('groups/invalid-response')
	)
	const meta = parseGroupNode(
		node('group', { id: '120363000000000002', subject: 'S', creator: '6281\u0001@s.whatsapp.net' }, [
			node('participant', { jid: '6281 628011@s.whatsapp.net' }),
			node('participant', { jid: '6282\u007f@s.whatsapp.net' }),
			node('participant', { jid: USER })
		])
	)
	assert.deepEqual(meta.participants, [{ id: USER }])
	assert.equal(meta.owner, undefined)

	// Outbound: nothing departs with a control byte.
	const groupPort = makePort()
	const groups = new GroupsService(groupPort, makeBus())
	await assert.rejects(() => groups.createGroup('S', ['6281\u0001@s.whatsapp.net']), hasCode('service/invalid-request'))
	await assert.rejects(() => groups.acceptInvite('CODE\u0001X'), hasCode('service/invalid-request'))
	assert.equal(groupPort.queries.length, 0)

	const communityPort = makePort()
	const communities = new CommunitiesService(communityPort, makeBus())
	await assert.rejects(
		() => communities.communityParticipantsUpdate(GROUP, ['6281\u0001@s.whatsapp.net'], 'add'),
		hasCode('service/invalid-request')
	)
	assert.equal(communityPort.queries.length, 0)

	const patches = []
	const chats = new ChatsService(makePort(), makeBus(), {
		applyPatch: async (spec) => patches.push(spec)
	})
	await assert.rejects(() => chats.chatModify('6281\u0001@s.whatsapp.net', { archive: true }), hasCode('service/invalid-request'))
	await assert.rejects(
		() => chats.chatModify(USER, { star: { messageId: 'MSG\u0001', starred: true } }),
		hasCode('service/invalid-request')
	)
	assert.equal(patches.length, 0)

	const presencePort = makePort()
	const presence = new PresenceService(presencePort, makeBus())
	await assert.rejects(() => presence.presenceSubscribe('6281\u0001@s.whatsapp.net'), hasCode('service/invalid-request'))
	assert.equal(presencePort.sent.length, 0)

	const contacts = new ContactsService(makePort())
	await assert.rejects(() => contacts.fetchStatus('6281\u0001@s.whatsapp.net'), hasCode('service/invalid-request'))

	// Inbound: a notification from a control-byte address is
	// neither emitted nor acked.
	const bus = makeBus()
	const notifPort = makePort()
	const notifications = new NotificationsService(notifPort, bus)
	notifications.start()
	const handler = notifPort.handlers.get('notification')
	handler(
		node('notification', { from: '120\u0001@g.us', id: 'N1', type: 'w:gp2' }, [
			node('add', {}, [node('participant', { jid: USER })])
		])
	)
	await new Promise((resolve) => setTimeout(resolve, 10))
	assert.equal(bus.events.length, 0)
	assert.equal(notifPort.sent.length, 0)
	notifications.dispose()
})

// ---- HB-982 add. 8: bounded child scans ----

test('HB-982 add. 8: parseGroupNode scans a huge roster once, childrenNamed stops at its cap', () => {
	let tagReads = 0
	const entries = Array.from({ length: 20_000 }, (_, index) => {
		const entry = { attrs: { jid: `6281${index}@s.whatsapp.net` } }
		Object.defineProperty(entry, 'tag', {
			get() {
				tagReads += 1
				return 'participant'
			}
		})
		return entry
	})
	const meta = parseGroupNode(node('group', { id: '120363000000000002', subject: 'S' }, entries))
	assert.equal(meta.participants.length, 1024)
	// One pass over 20k entries; the old rescans read ~400k tags.
	assert.ok(tagReads <= 20_000, `tagReads=${tagReads}`)

	tagReads = 0
	const named = childrenNamed(node('group', {}, entries), 'participant', 10)
	assert.equal(named.length, 10)
	assert.ok(tagReads <= 10, `tagReads=${tagReads}`)
})

// ---- HB-982 add. 9: cap before spread/validation ----

const countingArray = (length) => {
	let yields = 0
	const proxy = new Proxy([], {
		get(target, prop, receiver) {
			if (prop === 'length') {
				return length
			}

			if (typeof prop === 'string' && /^\d+$/.test(prop)) {
				yields += 1
				return USER
			}

			return Reflect.get(target, prop, receiver)
		}
	})
	return { proxy, yields: () => yields }
}

test('HB-982 add. 9: oversize caller arrays refused on length before any element is read', async () => {
	const groupPort = makePort()
	const groups = new GroupsService(groupPort, makeBus())
	const create = countingArray(100_000)
	await assert.rejects(() => groups.createGroup('S', create.proxy), hasCode('service/invalid-request'))
	assert.equal(create.yields(), 0)
	assert.equal(groupPort.queries.length, 0)

	const communities = new CommunitiesService(makePort(), makeBus())
	const community = countingArray(100_000)
	await assert.rejects(
		() => communities.communityCreateGroup('S', community.proxy, GROUP),
		hasCode('service/invalid-request')
	)
	assert.equal(community.yields(), 0)

	const newsletter = new NewsletterService(makePort(), makeBus())
	const batch = countingArray(100_000)
	await assert.rejects(() => newsletter.newsletterBatchAction('follow', batch.proxy), hasCode('service/invalid-request'))
	assert.equal(batch.yields(), 0)
})

// ---- HB-982 add. 10: total participant budget ----

const groupWithParticipants = (groupIndex, count) =>
	node(
		'group',
		{ id: `12036300000000${String(groupIndex).padStart(4, '0')}`, subject: 'S' },
		Array.from({ length: count }, (_, index) => node('participant', { jid: `6281${index}@s.whatsapp.net` }))
	)

test('HB-982 add. 10: bulk fetches and notifications share one total participant budget', async () => {
	const bus = makeBus()
	const groups = new GroupsService(
		makePort(() =>
			iq([node('groups', {}, Array.from({ length: 80 }, (_, index) => groupWithParticipants(index, 1024)))])
		),
		bus
	)
	const data = await groups.fetchAllParticipating()
	const total = Object.values(data).reduce((sum, meta) => sum + meta.participants.length, 0)
	assert.ok(total <= 65_536, `total=${total}`)
	const emitted = bus.events
		.filter(([name]) => name === 'groups.update')
		.flatMap(([, payload]) => payload.groups)
		.reduce((sum, meta) => sum + meta.participants.length, 0)
	assert.ok(emitted <= 65_536, `emitted=${emitted}`)

	// Control: a small bulk answer is untouched.
	const small = new GroupsService(
		makePort(() => iq([node('groups', {}, [groupWithParticipants(1, 3), groupWithParticipants(2, 3)])])),
		makeBus()
	)
	const smallData = await small.fetchAllParticipating()
	assert.equal(
		Object.values(smallData).reduce((sum, meta) => sum + meta.participants.length, 0),
		6
	)

	// Notifications: 80 add-children x 1024 participants.
	const notifBus = makeBus()
	const notifPort = makePort()
	const notifications = new NotificationsService(notifPort, notifBus)
	notifications.start()
	const children = Array.from({ length: 80 }, () =>
		node(
			'add',
			{},
			Array.from({ length: 1024 }, (_, index) => node('participant', { jid: `6281${index}@s.whatsapp.net` }))
		)
	)
	notifPort.handlers.get('notification')(node('notification', { from: GROUP, id: 'N1', type: 'w:gp2' }, children))
	await new Promise((resolve) => setTimeout(resolve, 10))
	const notified = notifBus.events
		.filter(([name]) => name === 'group-participants.update')
		.reduce((sum, [, payload]) => sum + payload.participants.length, 0)
	assert.ok(notified <= 65_536, `notified=${notified}`)
	notifications.dispose()
})

// ---- HB-1004 add. 60: getter snapshot in iq helpers + newsletter lists ----

test('HB-1004 add. 60: content/insights getters are read exactly once', () => {
	let contentReads = 0
	const flipping = { tag: 'group', attrs: {} }
	Object.defineProperty(flipping, 'content', {
		get() {
			contentReads += 1
			return contentReads === 1 ? [node('participant', { jid: USER })] : null
		}
	})
	assert.equal(childrenOf(flipping).length, 1)
	assert.equal(contentReads, 1)

	let textReads = 0
	const textNode = { tag: 'body', attrs: {} }
	Object.defineProperty(textNode, 'content', {
		get() {
			textReads += 1
			return textReads === 1 ? 'hello' : { flipped: true }
		}
	})
	assert.equal(textOf(textNode), 'hello')
	assert.equal(textReads, 1)

	let insightReads = 0
	const insightsRaw = {}
	Object.defineProperty(insightsRaw, 'insights', {
		get() {
			insightReads += 1
			return insightReads === 1 ? [{ metric: 'views', value: 3 }] : null
		}
	})
	assert.deepEqual(parseNewsletterInsights(insightsRaw), [{ metric: 'views', value: 3 }])
	assert.equal(insightReads, 1)

	let inviteReads = 0
	const invitesRaw = {}
	Object.defineProperty(invitesRaw, 'invites', {
		get() {
			inviteReads += 1
			return inviteReads === 1 ? [{ jid: '120363@newsletter', state: 'pending' }] : null
		}
	})
	assert.equal(parseNewsletterPendingInvites(invitesRaw).length, 1)
	assert.equal(inviteReads, 1)

	let listReads = 0
	const subscribedRaw = {}
	Object.defineProperty(subscribedRaw, 'newsletters', {
		get() {
			listReads += 1
			return listReads === 1 ? [{ id: '120363@newsletter', name: 'Channel' }] : null
		}
	})
	assert.equal(parseNewsletterSubscribedList(subscribedRaw).length, 1)
	assert.equal(listReads, 1)
})

// ---- HB-982 add. 17: identifier length caps + metrics cap ----

test('HB-982 add. 17: overlong identifiers and metric lists refused before departure', async () => {
	const long = '1'.repeat(100_000)
	const groupPort = makePort()
	const groups = new GroupsService(groupPort, makeBus())
	await assert.rejects(() => groups.leaveGroup(long), hasCode('service/invalid-request'))
	await assert.rejects(() => groups.createGroup('S', [`${long}@s.whatsapp.net`]), hasCode('service/invalid-request'))
	assert.equal(groupPort.queries.length, 0)

	assert.throws(() => extractNewsletterInviteCode(` ${'A'.repeat(100_000)}`), hasCode('service/invalid-request'))
	assert.equal(extractNewsletterInviteCode('https://example.com/channel/AbC_123-xyz'), 'AbC_123-xyz')

	const presencePort = makePort()
	const presence = new PresenceService(presencePort, makeBus())
	await assert.rejects(() => presence.presenceSubscribe(`${long}@s.whatsapp.net`), hasCode('service/invalid-request'))
	assert.equal(presencePort.sent.length, 0)

	const newsletterPort = makePort()
	const newsletter = new NewsletterService(newsletterPort, makeBus())
	await assert.rejects(
		() => newsletter.fetchInsights('120363@newsletter', Array.from({ length: 100_000 }, (_, index) => index)),
		hasCode('service/invalid-request')
	)
	assert.equal(newsletterPort.queries.length, 0)
})

// ---- HB-676 add. 37: bus emit thenable isolation ----

test('HB-676 add. 37: thenable listener results cannot orphan a rejection', async () => {
	let unhandled = 0
	const onUnhandled = () => {
		unhandled += 1
	}
	process.on('unhandledRejection', onUnhandled)
	try {
		const errors = []
		const bus = new TypedBus((error) => errors.push(error))
		// Thenable without .catch.
		bus.on('ping', () => ({
			then: (_resolve, reject) => reject(new Error('thenable failure'))
		}))
		// Object whose .catch returns a rejected promise.
		bus.on('pong', () => ({
			catch: () => Promise.reject(new Error('catch-return failure'))
		}))
		// Control: native async listener rejection is reported too.
		bus.on('native', async () => {
			throw new Error('native failure')
		})
		bus.emit('ping', {})
		bus.emit('pong', {})
		bus.emit('native', {})
		await new Promise((resolve) => setTimeout(resolve, 30))
		assert.equal(unhandled, 0)
		assert.deepEqual(
			errors.map((error) => error.message).sort(),
			['native failure', 'thenable failure']
		)
		bus.dispose()
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}
})

// ---- HB-1004 add. 67: metric/picture getter snapshot ----

test('HB-1004 add. 67: newsletter metric and picture getters are read exactly once', () => {
	let metricReads = 0
	const entry = { value: 7 }
	Object.defineProperty(entry, 'metric', {
		get() {
			metricReads += 1
			return metricReads === 1 ? 'views' : undefined
		}
	})
	assert.deepEqual(parseNewsletterInsights([entry]), [{ metric: 'views', value: 7 }])
	assert.equal(metricReads, 1)

	let pictureReads = 0
	const thread = { name: { text: 'Channel' } }
	Object.defineProperty(thread, 'picture', {
		get() {
			pictureReads += 1
			return pictureReads === 1 ? { direct_path: '/pic.jpg', id: 'PIC1' } : undefined
		}
	})
	const metadata = parseNewsletterMetadata({ id: '120363@newsletter', thread_metadata: thread })
	assert.equal(metadata.pictureDirectPath, '/pic.jpg')
	assert.equal(metadata.pictureId, 'PIC1')
	assert.equal(pictureReads, 1)
})
