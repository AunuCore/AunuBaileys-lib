// fix323-misc-slot-snapshot.test.mjs — batch 3.0.23 G2b item 22:
// HB-1004 addendum 211 (port slots snapshotted and bound at construction).
// Fully offline against fake ports and in-memory buses.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IqClient } from '../dist/esm/services/iq.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PresenceService } from '../dist/esm/services/presence.js'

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

const codeOf = (error) => (error && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'NONE')

async function expectCode(fn, code) {
	try {
		await fn()
	} catch (error) {
		assert.equal(codeOf(error), code)
		return
	}

	assert.fail(`expected throw with code ${code}`)
}

function expectThrow(fn, code) {
	try {
		fn()
	} catch (error) {
		assert.equal(codeOf(error), code)
		return
	}

	assert.fail(`expected throw with code ${code}`)
}

const iqResult = (content) => ({ tag: 'iq', attrs: { type: 'result' }, content })

test('HB-1004 addendum 211: a presence sendNode slot flipped after construction cannot break the send', async () => {
	const sent = []
	const port = {
		async query() {
			return iqResult([])
		},
		onNode() {
			return () => {}
		},
		sendNode(node) {
			sent.push(node)
		},
		state() {
			return 'open'
		},
		creds() {
			return { me: { id: '628999@s.whatsapp.net', name: 'Me' } }
		},
		signal: {},
		identity: {}
	}
	const svc = new PresenceService(port, makeBus())
	port.sendNode = () => {
		throw new Error('flipped slot')
	}
	await svc.sendPresenceUpdate('available')
	assert.equal(sent.length, 1)
})

test('HB-1004 addendum 211: a presence sendNode throwing at call time takes the structured send verdict', async () => {
	const port = {
		async query() {
			return iqResult([])
		},
		onNode() {
			return () => {}
		},
		sendNode() {
			throw new Error('host exploded')
		},
		state() {
			return 'open'
		},
		creds() {
			return { me: { id: '628999@s.whatsapp.net', name: 'Me' } }
		},
		signal: {},
		identity: {}
	}
	const svc = new PresenceService(port, makeBus())
	await expectCode(() => svc.sendPresenceUpdate('available'), 'service/send-failed')
})

test('HB-1004 addendum 211: an IqClient query slot flipped after construction cannot break the query', async () => {
	const port = {
		async query() {
			return iqResult([])
		},
		onNode() {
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
	const iq = new IqClient(port)
	port.query = () => {
		throw new Error('flipped slot')
	}
	const result = await iq.queryIq({ to: 's.whatsapp.net', xmlns: 'w:test', type: 'get' })
	assert.equal(result.tag, 'iq')
})

test('HB-1004 addendum 211: a query throwing synchronously takes the structured iq verdict', async () => {
	const port = {
		query() {
			throw new Error('host exploded')
		},
		onNode() {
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
	const iq = new IqClient(port)
	await expectCode(() => iq.queryIq({ to: 's.whatsapp.net', xmlns: 'w:test', type: 'get' }), 'iq/query-failed')
})

test('HB-1004 addendum 211: a notifications onNode slot flipped after construction cannot break start', () => {
	const subscribed = []
	const port = {
		async query() {
			return iqResult([])
		},
		onNode(tag) {
			subscribed.push(tag)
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
	const svc = new NotificationsService(port, makeBus())
	port.onNode = () => {
		throw new Error('flipped slot')
	}
	svc.start()
	assert.deepEqual(subscribed, ['notification'])
	svc.dispose()
})

test('HB-1004 addendum 211: an onNode throwing at subscribe time takes the structured refusal', () => {
	const port = {
		async query() {
			return iqResult([])
		},
		onNode() {
			throw new Error('host exploded')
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
	const svc = new NotificationsService(port, makeBus())
	expectThrow(() => svc.start(), 'service/invalid-request')
})
