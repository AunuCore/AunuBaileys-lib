// fix323-presence-revoked-unsubscribe-handles.test.mjs — batch
// 3.0.23 item 98 (HB-899 addendum 11): a revoked callable
// unsubscribe handle passed the typeof verdict at start(), so
// dispose() could never release the subscription — presence
// stacked a second listener on restart and a disposed
// notifications service kept processing. Dead handles now take
// the non-function refusal before commit, and a subscription
// that cannot be released stays inert. Trials fail without the
// fix; controls pin healthy lifecycles.

import assert from 'node:assert/strict'
import test from 'node:test'

import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PresenceService } from '../dist/esm/services/presence.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const GROUP = '120363000000000002@g.us'
const hasCode = (code) => (err) => err && err.code === code

const revokedCallable = () => {
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	revoke()
	return proxy
}

const presenceNode = { tag: 'presence', attrs: { from: PEER, type: 'available' } }
const notificationNode = {
	tag: 'notification',
	attrs: { from: GROUP, id: 'n1', type: 'w:gp2' },
	content: [{ tag: 'announcement', attrs: {} }]
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 10))

test('item 98: presence refuses a revoked presence handle and the orphaned listener stays inert', () => {
	const captured = {}
	const events = []
	const port = {
		onNode(tag, fn) {
			captured[tag] = fn
			return tag === 'presence' ? revokedCallable() : () => {}
		},
		sendNode() {},
		creds() {
			return { me: { id: ME, name: 'Tester' } }
		}
	}
	const service = new PresenceService(port, { emit: (name, payload) => events.push([name, payload]) })
	assert.throws(() => service.start(), hasCode('service/invalid-request'))
	captured.presence(presenceNode)
	assert.equal(events.length, 0, 'a service that never started emits nothing')
})

test('item 98: presence rolls the first subscription back when the chatstate handle is revoked', () => {
	const captured = {}
	const events = []
	let presenceReleases = 0
	const port = {
		onNode(tag, fn) {
			captured[tag] = fn
			return tag === 'presence'
				? () => {
						presenceReleases += 1
					}
				: revokedCallable()
		},
		sendNode() {},
		creds() {
			return { me: { id: ME, name: 'Tester' } }
		}
	}
	const service = new PresenceService(port, { emit: (name, payload) => events.push([name, payload]) })
	assert.throws(() => service.start(), hasCode('service/invalid-request'))
	assert.equal(presenceReleases, 1, 'the first subscription is rolled back')
	captured.presence(presenceNode)
	assert.equal(events.length, 0)
})

test('item 98: notifications refuses a revoked off handle and stays inert', async () => {
	const captured = {}
	const events = []
	const port = {
		onNode(tag, fn) {
			captured[tag] = fn
			return revokedCallable()
		}
	}
	const service = new NotificationsService(port, { emit: (name, payload) => events.push([name, payload]) })
	assert.throws(() => service.start(), hasCode('service/invalid-request'))
	captured.notification(notificationNode)
	await settle()
	assert.equal(events.length, 0)
})

test('item 98: a handle revoked after start leaves the disposed service inert, and restart refuses until released', async () => {
	const captured = {}
	const events = []
	const { proxy: handle, revoke } = Proxy.revocable(() => {}, {})
	const port = {
		onNode(tag, fn) {
			captured[tag] = fn
			return handle
		}
	}
	const service = new NotificationsService(port, { emit: (name, payload) => events.push([name, payload]) })
	service.start()
	captured.notification(notificationNode)
	await settle()
	assert.equal(events.length, 1, 'the live service processes')
	revoke()
	service.dispose()
	captured.notification(notificationNode)
	await settle()
	assert.equal(events.length, 1, 'the disposed service processes nothing even though its handle is dead')
	assert.throws(() => service.start(), hasCode('service/invalid-request'), 'restart refuses while the dead subscription cannot be released')
})

test('item 98 control: healthy handles start, emit once per stanza, and release on dispose', async () => {
	const captured = {}
	const events = []
	const port = {
		onNode(tag, fn) {
			captured[tag] = fn
			return () => {}
		}
	}
	const presence = new PresenceService(
		{
			...port,
			sendNode() {},
			creds() {
				return { me: { id: ME, name: 'Tester' } }
			}
		},
		{ emit: (name, payload) => events.push([name, payload]) }
	)
	presence.start()
	presence.start()
	captured.presence(presenceNode)
	assert.equal(events.length, 1)
	presence.dispose()
	captured.presence(presenceNode)
	assert.equal(events.length, 1, 'no emit after dispose')

	const notifications = new NotificationsService(port, { emit: (name, payload) => events.push([name, payload]) })
	notifications.start()
	captured.notification(notificationNode)
	await settle()
	assert.equal(events.length, 2)
	notifications.dispose()
	captured.notification(notificationNode)
	await settle()
	assert.equal(events.length, 2, 'no emit after dispose')
	notifications.start()
	captured.notification(notificationNode)
	await settle()
	assert.equal(events.length, 3, 'a released service restarts cleanly')
	notifications.dispose()
})
