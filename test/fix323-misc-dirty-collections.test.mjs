// fix323-misc-dirty-collections.test.mjs — batch 3.0.23 G2b item 43:
// HB-657 addendum 9 (dirty collections bound to the recorded set).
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

test('HB-657 addendum 9: an unrecorded dirty collection name never fires the callback', async () => {
	const port = makePort()
	const dirtied = []
	const svc = new NotificationsService(port, makeBus(), {
		onAppStateDirty: (name) => dirtied.push(name)
	})
	svc.start()
	const handler = port.nodeHandlers.get('notification')
	handler({
		tag: 'notification',
		attrs: { type: 'account_sync', from: 's.whatsapp.net', id: 'n1' },
		content: [{ tag: 'collection', attrs: { type: 'dirty', name: 'totally_made_up' } }]
	})
	await tick()
	assert.deepEqual(dirtied, [])
	svc.dispose()
})

test('HB-657 addendum 9: a recorded dirty collection still fires, on both routes', async () => {
	const port = makePort()
	const dirtied = []
	const svc = new NotificationsService(port, makeBus(), {
		onAppStateDirty: (name) => dirtied.push(name)
	})
	svc.start()
	const handler = port.nodeHandlers.get('notification')
	handler({
		tag: 'notification',
		attrs: { type: 'account_sync', from: 's.whatsapp.net', id: 'n1' },
		content: [{ tag: 'collection', attrs: { type: 'dirty', name: 'critical_unblock_low' } }]
	})
	handler({
		tag: 'notification',
		attrs: { type: 'server_sync', from: 's.whatsapp.net', id: 'n2' },
		content: [{ tag: 'collection', attrs: { name: 'regular_low' } }]
	})
	await tick()
	assert.deepEqual(dirtied, ['critical_unblock_low', 'regular_low'])
	svc.dispose()
})
