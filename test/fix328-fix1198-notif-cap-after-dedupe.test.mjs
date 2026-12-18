// fix328-fix1198 — HB-982 addendum 164: the notification
// child cap rose before dedupe in the group, newsletter
// and disappearing/blocklist branches, so 1025 identical
// children (1024 of them deduped to nothing) spent the
// cap and shadowed a distinct statement at the tail. The
// cap now counts statements that survive dedupe, like
// the account-sync collection branch (addendum 80); the
// examined budget still bounds the raw scan.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const enc = new TextEncoder()
const GROUP = '120363000000000001@g.us'
const CHANNEL = '120363000000000002@newsletter'
const SERVER = '@s.whatsapp.net'

const makeNotifications = () => {
	const events = []
	const callbacks = []
	const bus = new TypedBus()
	for (const name of ['groups.update', 'groups.upsert', 'chats.upsert', 'blocklist.update', 'newsletter.reaction', 'newsletter.view', 'message-capping.update', 'creds.update']) {
		bus.on(name, (payload) => events.push({ name, payload: JSON.parse(JSON.stringify(payload)) }))
	}

	let handler
	const port = {
		onNode: (tag, h) => {
			handler = h
			return () => {}
		}
	}
	const svc = new NotificationsService(port, bus, {
		onDisappearingMode: (d, t) => callbacks.push(`disappearing:${d}:${t}`),
		onAppStateDirty: (c) => callbacks.push(`dirty:${c}`)
	})
	svc.start()
	return { events, callbacks, push: (node) => handler(node), svc }
}

const notif = (from, type, children, id = 'n1') => ({ tag: 'notification', attrs: { from, id, type }, content: children })
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('HB-982 add. 164: duplicate subjects do not shadow a tail description (group branch)', async () => {
	const { events, push, svc } = makeNotifications()
	try {
		const children = []
		for (let i = 0; i < 1025; i += 1) {
			children.push({ tag: 'subject', attrs: { subject: 'Sama' } })
		}

		children.push({ tag: 'description', attrs: {}, content: [{ tag: 'body', attrs: {}, content: enc.encode('Deskripsi ekor') }] })
		push(notif(GROUP, 'w:gp2', children))
		await sleep(10)
		const subjects = events.filter((e) => e.name === 'groups.update' && e.payload.groups[0].subject !== undefined).length
		const descriptions = events.filter((e) => e.name === 'groups.update' && e.payload.groups[0].description !== undefined).length
		assert.equal(subjects, 1, 'the duplicate subject still emits once')
		assert.equal(descriptions, 1, 'the distinct tail description is not shadowed by duplicates')
	} finally {
		svc.dispose?.()
	}
})

test('HB-982 add. 164: duplicate disappearing_mode children do not shadow a tail blocklist', async () => {
	const { events, callbacks, push, svc } = makeNotifications()
	try {
		const children = []
		for (let i = 0; i < 1025; i += 1) {
			children.push({ tag: 'disappearing_mode', attrs: { duration: '86400', t: '1700000000' } })
		}

		children.push({ tag: 'blocklist', attrs: {}, content: [{ tag: 'item', attrs: { jid: '628111@s.whatsapp.net', action: 'block' } }] })
		push(notif(SERVER, 'account_sync', children))
		await sleep(10)
		assert.equal(callbacks.length, 1, 'the duplicate disappearing statement fires once')
		assert.equal(events.filter((e) => e.name === 'blocklist.update').length, 1, 'the tail blocklist statement survives')
	} finally {
		svc.dispose?.()
	}
})

test('HB-982 add. 164: duplicate views do not shadow a tail reaction (newsletter branch)', async () => {
	const { events, push, svc } = makeNotifications()
	try {
		const children = []
		for (let i = 0; i < 1025; i += 1) {
			children.push({ tag: 'view', attrs: {}, content: enc.encode('5') })
		}

		children.push({ tag: 'reaction', attrs: { message_id: 'M1' }, content: [{ tag: 'reaction', attrs: { code: 'x' } }] })
		push(notif(CHANNEL, 'newsletter', children))
		await sleep(10)
		assert.equal(events.filter((e) => e.name === 'newsletter.view').length, 1)
		assert.equal(events.filter((e) => e.name === 'newsletter.reaction').length, 1, 'the tail reaction survives the duplicate views')
	} finally {
		svc.dispose?.()
	}
})

test('HB-982 add. 164 control: the cap still bounds distinct statements', async () => {
	const { events, push, svc } = makeNotifications()
	try {
		const children = []
		for (let i = 0; i < 1100; i += 1) {
			children.push({ tag: 'subject', attrs: { subject: `Subjek ${i}` } })
		}

		push(notif(GROUP, 'w:gp2', children))
		await sleep(10)
		const subjects = events.filter((e) => e.name === 'groups.update' && e.payload.groups[0].subject !== undefined).length
		assert.equal(subjects, 1024, 'distinct statements still stop at the cap')
	} finally {
		svc.dispose?.()
	}
})
