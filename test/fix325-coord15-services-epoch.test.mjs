// fix325-coord15-services-epoch.test.mjs — batch 3.0.25
// COORD15 items 411 (HB-631 add. 14), 412 (add. 15),
// 413 (add. 16), 414 (add. 17), 416 (add. 18): a call
// in flight across a dispose -> start cycle must not
// publish into the new lifecycle. Trials fail without
// the epoch pins; controls pin the honest flows.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PresenceService } from '../dist/esm/services/presence.js'
import { RecentMessageStore, ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const flush = () => new Promise((resolve) => setImmediate(resolve))
const deferred = () => {
	let resolve
	let reject
	const promise = new Promise((res, rej) => {
		resolve = res
		reject = rej
	})
	return { promise, resolve, reject }
}
const attempt = async (fn) => {
	try {
		return { ok: true, value: await fn() }
	} catch (err) {
		return { ok: false, code: err && typeof err.code === 'string' ? err.code : `raw:${err && err.name}` }
	}
}

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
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

	creds() {
		return { me: this.me }
	}
}

// ---- item 411: ChatsService epoch ------------------------------------------------

const chatsRig = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	bus.on('chats.update', (payload) => events.push(payload))
	bus.on('chats.delete', (payload) => events.push(payload))
	const patches = []
	let gate = null
	const patcher = {
		applyPatch: async (spec) => {
			patches.push(spec)
			if (gate !== null) {
				const held = gate
				gate = null
				await held.promise
			}
		},
		dispose: () => {}
	}
	const chats = new ChatsService(port, bus, patcher)
	chats.start()
	return {
		chats,
		events,
		patches,
		holdNext: () => {
			gate = deferred()
			return gate
		}
	}
}

test('item 411: a pre-dispose chatModify emits nothing into the new lifecycle', async () => {
	const { chats, events, holdNext } = chatsRig()
	const gate = holdNext()
	const a = attempt(() => chats.chatModify('628222@s.whatsapp.net', { archive: true }))
	await flush()
	chats.dispose()
	chats.start()
	await chats.chatModify('628222@s.whatsapp.net', { archive: false })
	gate.resolve()
	const outcomeA = await a
	// HB-631 addendum 35 (fix1689): a parked apply settles
	// service/disposed at dispose; its late landing emits
	// nothing into the new lifecycle (the events assertion
	// below is the addendum 14 core).
	assert.equal(outcomeA.code, 'service/disposed', 'the parked apply settles disposed at dispose')
	assert.deepEqual(
		events.map((event) => event.chats[0].archived),
		[false],
		'the pre-dispose archive=true emit must not regress the store after the restart'
	)
	chats.dispose()
})

test('item 411: remaining keys of a pre-dispose multi-key call never depart', async () => {
	const { chats, events, patches, holdNext } = chatsRig()
	const gate = holdNext()
	const a = attempt(() => chats.chatModify('628222@s.whatsapp.net', { archive: true, pin: true }))
	await flush()
	chats.dispose()
	chats.start()
	gate.resolve()
	const outcomeA = await a
	assert.equal(outcomeA.code, 'service/disposed')
	assert.equal(patches.length, 1, 'the pin patch must not depart into the new lifecycle')
	assert.deepEqual(events, [])
	chats.dispose()
})

test('item 411 control: sequential chatModify calls emit in order', async () => {
	const { chats, events } = chatsRig()
	await chats.chatModify('628222@s.whatsapp.net', { archive: true })
	await chats.chatModify('628222@s.whatsapp.net', { archive: false })
	assert.deepEqual(
		events.map((event) => event.chats[0].archived),
		[true, false]
	)
	chats.dispose()
})

// ---- item 412: PresenceService epoch ----------------------------------------------

const presenceRig = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const echoes = []
	bus.on('presence.update', (payload) => {
		const entry = Object.values(payload.presences)[0]
		echoes.push(entry.lastKnownPresence)
	})
	let tokenGate = null
	let sendGate = null
	port.buildTcTokenNode = async () => {
		if (tokenGate !== null) {
			const held = tokenGate
			tokenGate = null
			await held.promise
		}

		return undefined
	}
	const rawSend = port.sendNode.bind(port)
	port.sendNode = async (sentNode) => {
		rawSend(sentNode)
		if (sendGate !== null) {
			const held = sendGate
			sendGate = null
			await held.promise
		}
	}
	const presence = new PresenceService(port, bus)
	presence.start()
	return {
		presence,
		port,
		echoes,
		holdToken: () => {
			tokenGate = deferred()
			return tokenGate
		},
		holdSend: () => {
			sendGate = deferred()
			return sendGate
		}
	}
}

test('item 412: a send waiting on its tc-token attach does not depart after dispose', async () => {
	const { presence, port, holdToken } = presenceRig()
	const gate = holdToken()
	const send = attempt(() => presence.sendPresenceUpdate('composing', '628222@s.whatsapp.net'))
	await flush()
	presence.dispose()
	gate.resolve()
	const outcome = await send
	assert.equal(outcome.code, 'service/disposed')
	assert.equal(port.sent.length, 0, 'the chatstate stanza must not depart from the disposed service')
})

test('item 412: a pre-dispose self-echo does not regress presence after a restart', async () => {
	const { presence, echoes, holdSend } = presenceRig()
	const gate = holdSend()
	const a = attempt(() => presence.sendPresenceUpdate('available'))
	await flush()
	presence.dispose()
	presence.start()
	await presence.sendPresenceUpdate('unavailable')
	gate.resolve()
	await a
	assert.deepEqual(echoes, ['unavailable'], 'the pre-dispose available echo must not land after the restart echo')
	presence.dispose()
})

test('item 412 control: sequential presence updates echo in order', async () => {
	const { presence, echoes } = presenceRig()
	await presence.sendPresenceUpdate('available')
	await presence.sendPresenceUpdate('unavailable')
	assert.deepEqual(echoes, ['available', 'unavailable'])
	presence.dispose()
})

// ---- item 413: NewsletterService epoch ---------------------------------------------

const FOLLOW_ID = '24404358912487870'
const UNFOLLOW_ID = '9767147403369991'

const newsletterRig = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const actions = []
	bus.on('newsletter-participants.update', (payload) => actions.push(payload.action))
	let followGate = null
	port.responder = (queryNode) => {
		const queryId = queryNode.content[0].attrs.query_id
		const answer = (data) => node('iq', { type: 'result' }, [node('result', {}, JSON.stringify({ data }))])
		if (queryId === FOLLOW_ID && followGate !== null) {
			const held = followGate
			followGate = null
			return held.promise.then(() => answer({ xwa2_newsletter_join_v2: { id: '999@newsletter' } }))
		}

		if (queryId === FOLLOW_ID) {
			return answer({ xwa2_newsletter_join_v2: { id: '999@newsletter' } })
		}

		return answer({ xwa2_newsletter_leave_v2: { id: '999@newsletter' } })
	}
	const newsletter = new NewsletterService(port, bus)
	newsletter.start()
	return {
		newsletter,
		port,
		actions,
		holdFollow: () => {
			followGate = deferred()
			return followGate
		}
	}
}

test('item 413: a pre-dispose follow emits nothing after a restart unfollow', async () => {
	const { newsletter, actions, holdFollow } = newsletterRig()
	const gate = holdFollow()
	const a = attempt(() => newsletter.followNewsletter('999@newsletter'))
	await flush()
	newsletter.dispose()
	newsletter.start()
	await newsletter.unfollowNewsletter('999@newsletter')
	gate.resolve()
	const outcomeA = await a
	assert.ok(outcomeA.ok, 'the landed follow stays its caller\'s result')
	assert.deepEqual(actions, ['unfollow'], 'the pre-dispose follow emit must not regress the store')
	newsletter.dispose()
})

test('item 413: a batch stops at the lifecycle boundary', async () => {
	const { newsletter, port, actions } = newsletterRig()
	const sleepGate = deferred()
	const batch = attempt(() =>
		newsletter.newsletterBatchAction('follow', ['999@newsletter', '888@newsletter'], {
			delayMs: 5,
			sleep: () => sleepGate.promise
		})
	)
	await flush()
	await flush()
	newsletter.dispose()
	newsletter.start()
	sleepGate.resolve()
	const outcome = await batch
	assert.ok(outcome.ok)
	assert.deepEqual(
		outcome.value.map((entry) => (entry.ok ? 'ok' : entry.errorCode)),
		['ok', 'service/disposed']
	)
	assert.equal(port.queries.length, 1, 'the second channel must not be followed in the new lifecycle')
	assert.deepEqual(actions, ['follow'])
	newsletter.dispose()
})

test('item 413 control: follow then unfollow emit in order', async () => {
	const { newsletter, actions } = newsletterRig()
	await newsletter.followNewsletter('999@newsletter')
	await newsletter.unfollowNewsletter('999@newsletter')
	assert.deepEqual(actions, ['follow', 'unfollow'])
	newsletter.dispose()
})

// ---- item 414: NotificationsService parse generation -------------------------------

test('item 414: a reentrant restart silences the rest of the stanza', async () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	let service
	bus.on('groups.update', (payload) => {
		events.push(payload.groups[0])
		if (events.length === 1) {
			service.dispose()
			service.start()
		}
	})
	service = new NotificationsService(port, bus)
	service.start()
	port.emitNode(
		'notification',
		node('notification', { from: '120363001@g.us', id: 'N1', t: '1700000000', type: 'w:gp2', participant: '628111@s.whatsapp.net' }, [
			node('subject', { subject: 'New Subject' }),
			node('announcement', {})
		])
	)
	await flush()
	assert.equal(events.length, 1, 'the announcement child of the pre-restart stanza must not publish')
	assert.equal(events[0].subject, 'New Subject')
	service.dispose()
})

test('item 414 control: both children emit without a restart', async () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	bus.on('groups.update', (payload) => events.push(payload.groups[0]))
	const service = new NotificationsService(port, bus)
	service.start()
	port.emitNode(
		'notification',
		node('notification', { from: '120363001@g.us', id: 'N2', t: '1700000000', type: 'w:gp2', participant: '628111@s.whatsapp.net' }, [
			node('subject', { subject: 'New Subject' }),
			node('announcement', {})
		])
	)
	await flush()
	assert.equal(events.length, 2)
	assert.equal(events[1].announce, true)
	service.dispose()
})

// ---- item 416: RecentMessageStore / downloader epoch --------------------------------

const storedMessage = () => ({
	id: 'M1',
	chatId: '628222@s.whatsapp.net',
	from: '628222@s.whatsapp.net',
	fromMe: false,
	timestamp: 1_700_000_000,
	viewOnce: 'v2',
	content: { image: { mediaKey: new Uint8Array(32).fill(3), url: 'https://mmg.whatsapp.net/x', directPath: '/x' } }
})

test('item 416: a remember whose clock restarts the store does not resurrect credentials', async () => {
	let store
	let armed = true
	store = new RecentMessageStore({
		now: () => {
			if (armed) {
				armed = false
				store.dispose()
				store.start()
			}

			return 1_700_000_000_000
		}
	})
	const outcome = await attempt(() => store.remember(storedMessage()))
	assert.equal(outcome.code, 'runtime/recent-store-disposed')
	assert.equal(store.get('628222@s.whatsapp.net', 'M1'), undefined, 'the entry must not land in the new lifecycle')
	store.dispose()
})

test('item 416 control: a plain remember lands and is served back', async () => {
	const store = new RecentMessageStore({ now: () => 1_700_000_000_000 })
	store.remember(storedMessage())
	assert.equal(store.get('628222@s.whatsapp.net', 'M1')?.id, 'M1')
	store.dispose()
	assert.equal(store.get('628222@s.whatsapp.net', 'M1'), undefined)
})

test('item 416: a download whose entry remember restarts the downloader rejects disposed', async () => {
	let downloader
	let armed = true
	const store = new RecentMessageStore({
		now: () => {
			if (armed) {
				armed = false
				downloader.dispose()
				downloader.start()
			}

			return 1_700_000_000_000
		}
	})
	downloader = new ViewOnceDownloader(async () => new Uint8Array([1, 2, 3]), { recentMessages: store })
	const outcome = await attempt(() => downloader.downloadViewOnce(storedMessage()))
	assert.equal(outcome.code, 'runtime/view-once-disposed')
	assert.equal(store.get('628222@s.whatsapp.net', 'M1'), undefined)
	downloader.dispose()
})
