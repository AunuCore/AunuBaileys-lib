// fix325-g1-bare-phone-digit-mining.test.mjs — batch 3.0.25 G1
// item 105 (HB-849 addendum 25): the notifications dedupe mined a PN out of letters in a bare phone_number and suppressed the legitimate participant; wire contact text in onWhatsApp was credited the same way
// Trials fail without the fix; controls pin healthy input.


import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'

import { ContactsService } from '../dist/esm/services/contacts.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const GROUP = '120363000000000111@g.us'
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
	const participants = []
	bus.on('group-participants.update', (payload) => participants.push(payload))
	const service = new NotificationsService(port, bus)
	service.start()
	const emit = async (children) => {
		handlers.get('notification')?.(node('notification', { type: 'w:gp2', from: GROUP, id: 'N1', t: '1700000002' }, children))
		await tick()
	}
	return { service, participants, emit }
}

const addChild = (entries) => node('add', {}, entries.map((attrs) => node('participant', attrs)))

test('item 105: letters in a bare phone_number mint no dedupe identity', async () => {
	const { service, participants, emit } = makeNotifications()
	await emit([addChild([{ jid: '628999@lid', phone_number: 'abc628111def' }, { jid: '628111@s.whatsapp.net' }])])
	assert.equal(participants.length, 1)
	assert.deepEqual(participants[0].participants, ['628999@lid', '628111@s.whatsapp.net'], 'both participants emit — the mined identity suppresses nobody')
	service.dispose()
})

test('item 105 control: a legitimate spaced pairing still dedupes cross-form', async () => {
	const { service, participants, emit } = makeNotifications()
	await emit([addChild([{ jid: '628999@lid', phone_number: '+62 8111' }, { jid: '628111@s.whatsapp.net' }])])
	assert.equal(participants.length, 1)
	assert.deepEqual(participants[0].participants, ['628999@lid'], 'one person in two forms emits once')
	service.dispose()
})

test('item 105: wire contact text with letters earns no onWhatsApp credit', async () => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () =>
			node('iq', { type: 'result' }, [
				node('usync', {}, [
					node('list', {}, [node('user', { jid: '628999@lid' }, [node('contact', { type: 'in' }, 'x628111y')])])
				])
			])
	}
	const contacts = new ContactsService(port, new TypedBus(), { applyPatch: async () => {} })
	const results = await contacts.onWhatsApp(['628111'])
	assert.deepEqual(results, [{ jid: '628111@s.whatsapp.net', exists: false, verified: false }], 'the requested number falls to the unverified fallback')
	contacts.dispose()
})

test('item 105 control: a formatted wire contact text still credits its number', async () => {
	const port = {
		onNode: () => () => {},
		sendNode: () => {},
		query: async () =>
			node('iq', { type: 'result' }, [
				node('usync', {}, [
					node('list', {}, [node('user', { jid: '628999@lid' }, [node('contact', { type: 'in' }, '+62 8111')])])
				])
			])
	}
	const contacts = new ContactsService(port, new TypedBus(), { applyPatch: async () => {} })
	const results = await contacts.onWhatsApp(['628111'])
	assert.deepEqual(results, [{ jid: '628999@lid', exists: true }])
	contacts.dispose()
})
