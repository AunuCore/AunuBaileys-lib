// fix325-g2-notifications.test.mjs — batch 3.0.25 G2 item 34
// (HB-795 addendum 53): duplicate newsletter children in one
// stanza emitted their statement twice, and a duplicated
// disappearing_mode announced twice.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'

const CHANNEL = '120363000000000111@newsletter'
const USER = '628111@s.whatsapp.net'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

const makeService = () => {
	const handlers = new Map()
	const port = {
		handlers,
		onNode(tag, handler) {
			handlers.set(tag, handler)
			return () => handlers.delete(tag)
		},
		sendNode: () => {}
	}
	const bus = new TypedBus()
	const events = { reactions: [], views: [], participants: [], settings: [], creds: [] }
	bus.on('newsletter.reaction', (payload) => events.reactions.push(payload))
	bus.on('newsletter.view', (payload) => events.views.push(payload))
	bus.on('newsletter-participants.update', (payload) => events.participants.push(payload))
	bus.on('newsletter-settings.update', (payload) => events.settings.push(payload))
	bus.on('creds.update', (payload) => events.creds.push(payload))
	const service = new NotificationsService(port, bus)
	service.start()
	const emit = async (stanza) => {
		handlers.get('notification')?.(stanza)
		await tick()
	}
	return { service, events, emit }
}

const newsletterNotification = (children, attrs = {}) =>
	node('notification', { type: 'newsletter', from: CHANNEL, id: 'N1', ...attrs }, children)

test('item 34: duplicate reaction children in one stanza emit once', async () => {
	const { service, events, emit } = makeService()
	const reaction = () => node('reaction', { message_id: 'm1' }, [node('reaction', { code: '👍' })])
	await emit(newsletterNotification([reaction(), reaction()]))
	assert.equal(events.reactions.length, 1)
	const other = () => node('reaction', { message_id: 'm2' }, [node('reaction', { code: '❤️' })])
	await emit(newsletterNotification([other(), other()]))
	assert.equal(events.reactions.length, 2, 'control: a distinct reaction in a new stanza still emits')
	service.dispose()
})

test('item 34: duplicate view, participant and settings children emit once each', async () => {
	const { service, events, emit } = makeService()
	const view = () => node('view', {}, '42')
	const participant = () => node('participant', { action: 'add', jid: USER, role: 'admin' })
	const update = () => node('update', {}, [node('settings', {}, [node('name', {}, 'Nama Baru')])])
	await emit(newsletterNotification([view(), view(), participant(), participant(), update(), update()]))
	assert.equal(events.views.length, 1)
	assert.equal(events.participants.length, 1)
	assert.equal(events.settings.length, 1)
	service.dispose()
})

test('item 34: a duplicated disappearing_mode announces once per stanza', async () => {
	const { service, events, emit } = makeService()
	const mode = () => node('disappearing_mode', { duration: '86400', t: '1700000002' })
	await emit(node('notification', { type: 'account_sync', from: 's.whatsapp.net', id: 'A1' }, [mode(), mode()]))
	assert.equal(events.creds.length, 1)
	const other = () => node('disappearing_mode', { duration: '604800', t: '1700000002' })
	await emit(node('notification', { type: 'account_sync', from: 's.whatsapp.net', id: 'A2' }, [other(), other()]))
	assert.equal(events.creds.length, 2, 'control: a distinct duration in a new stanza still announces')
	service.dispose()
})
