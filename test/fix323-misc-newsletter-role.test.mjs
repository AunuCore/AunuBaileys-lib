// fix323-misc-newsletter-role.test.mjs — batch 3.0.23 G2b item 36:
// HB-849 addendum 24 (newsletter participant role canonicalised).
// Fully offline against fake ports and in-memory buses.

import assert from 'node:assert/strict'
import test from 'node:test'

import { NotificationsService } from '../dist/esm/services/notifications.js'

function makePort() {
	const nodeHandlers = new Map()
	return {
		nodeHandlers,
		async query() {
			return { tag: 'iq', attrs: { type: 'result' }, content: [] }
		},
		onNode(tag, handlerFn) {
			nodeHandlers.set(tag, handlerFn)
			return () => {}
		},
		sendNode() {},
		state() {
			return 'open'
		},
		creds() {
			return { me: { id: '628999@s.whatsapp.net', name: 'Me' } }
		},
		signal: {},
		identity: {}
	}
}

function makeBus() {
	const events = []
	return {
		events,
		emit(event, payload) {
			events.push([event, payload])
		},
		on() {
			return () => {}
		}
	}
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 15))

test('HB-849 addendum 24: an uppercase newsletter role emits in canonical lowercase', async () => {
	const port = makePort()
	const bus = makeBus()
	const svc = new NotificationsService(port, bus)
	svc.start()
	const handler = port.nodeHandlers.get('notification')
	handler({
		tag: 'notification',
		attrs: { type: 'newsletter', from: '120363000@newsletter', id: 'n1' },
		content: [{ tag: 'participant', attrs: { action: 'promote', jid: '628111@s.whatsapp.net', role: 'ADMIN' } }]
	})
	await tick()
	const updates = bus.events.filter(([event]) => event === 'newsletter-participants.update')
	assert.equal(updates.length, 1)
	assert.equal(updates[0][1].new_role, 'admin')
	svc.dispose()
})

test('HB-849 addendum 24: an unrecorded role is still omitted, not emitted', async () => {
	const port = makePort()
	const bus = makeBus()
	const svc = new NotificationsService(port, bus)
	svc.start()
	const handler = port.nodeHandlers.get('notification')
	handler({
		tag: 'notification',
		attrs: { type: 'newsletter', from: '120363000@newsletter', id: 'n1' },
		content: [{ tag: 'participant', attrs: { action: 'promote', jid: '628111@s.whatsapp.net', role: 'SUPERUSER' } }]
	})
	await tick()
	const updates = bus.events.filter(([event]) => event === 'newsletter-participants.update')
	assert.equal(updates.length, 1)
	assert.equal(updates[0][1].new_role, undefined)
	svc.dispose()
})
