// fix325-g1b-newsletter-participant-author-only.test.mjs — batch 3.0.25 G1b
// item 268 (HB-672 addendum 9): the newsletter-participants guard counted the stanza author as a subject — a bare <participant/> plus the actor emitted a change naming neither who changed nor what happened
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { NotificationsService } from '../dist/esm/services/notifications.js'

const CHANNEL = '120363000000000333@newsletter'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

const makeNotifications = () => {
	const handlers = new Map()
	const port = {
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode: () => {}
	}
	const bus = new TypedBus()
	const events = []
	bus.on('newsletter-participants.update', (payload) => events.push(payload))
	const service = new NotificationsService(port, bus)
	service.start()
	const emit = async (stanzaAttrs, childAttrs) => {
		handlers.get('notification')?.(
			node('notification', { type: 'newsletter', from: CHANNEL, id: 'NL1', t: '1700000002', ...stanzaAttrs }, [
				node('participant', childAttrs)
			])
		)
		await tick()
	}
	return { service, events, emit }
}

test('item 268: an author-only participant change emits nothing', async () => {
	const { service, events, emit } = makeNotifications()
	await emit({ participant: '628111@s.whatsapp.net' }, {})
	assert.deepEqual(events, [], 'the actor alone names no subject')
	service.dispose()
})

test('item 268 control: a subject field emits, with the author riding as attribution', async () => {
	const { service, events, emit } = makeNotifications()
	await emit({ participant: '628111@s.whatsapp.net' }, { jid: '628222@s.whatsapp.net', action: 'add' })
	assert.deepEqual(events, [{ jid: CHANNEL, action: 'add', user: '628222@s.whatsapp.net', author: '628111@s.whatsapp.net' }])
	service.dispose()
})

test('item 268 control: a role-only subject emits without an author', async () => {
	const { service, events, emit } = makeNotifications()
	await emit({}, { role: 'admin' })
	assert.deepEqual(events, [{ jid: CHANNEL, new_role: 'admin' }])
	service.dispose()
})

test('item 268 control: a bare participant without an author still emits nothing', async () => {
	const { service, events, emit } = makeNotifications()
	await emit({}, {})
	assert.deepEqual(events, [])
	service.dispose()
})
