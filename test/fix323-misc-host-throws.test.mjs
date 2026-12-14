// fix323-misc-host-throws.test.mjs — batch 3.0.23 G2b item 20:
// HB-1004 addendum 209 (synchronous host throws are wrapped or isolated).
// Fully offline against fake ports and in-memory buses.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChatsService } from '../dist/esm/services/chats.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { PresenceService } from '../dist/esm/services/presence.js'

function makePort(handler) {
	const queries = []
	const nodeHandlers = new Map()
	const sent = []
	return {
		queries,
		nodeHandlers,
		sent,
		async query(node) {
			queries.push(node)
			return handler(node, queries)
		},
		onNode(tag, handlerFn) {
			nodeHandlers.set(tag, handlerFn)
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

const tick = () => new Promise((resolve) => setTimeout(resolve, 15))
const iqResult = (content) => ({ tag: 'iq', attrs: { type: 'result' }, content })

test('HB-1004 addendum 209: a patcher throwing synchronously takes the structured provider verdict', async () => {
	const patcher = {
		applyPatch() {
			throw new Error('host exploded')
		}
	}
	const svc = new ContactsService(makePort(() => iqResult([])), undefined, patcher)
	await expectCode(() => svc.addOrEditContact('628111@s.whatsapp.net', { fullName: 'Ada' }), 'service/app-state-provider-failed')
})

test('HB-1004 addendum 209: a throwing bus emit loses the event only, the landed patch still resolves', async () => {
	const bus = {
		emit() {
			throw new Error('bus exploded')
		},
		on() {
			return () => {}
		}
	}
	const patches = []
	const patcher = {
		async applyPatch(spec) {
			patches.push(spec)
		}
	}
	const svc = new ChatsService(makePort(() => iqResult([])), bus, patcher)
	await svc.chatModify('628111@s.whatsapp.net', { archive: true })
	assert.equal(patches.length, 1)
})

test('HB-1004 addendum 209: a throwing emit does not drop the stanza children behind it', async () => {
	const port = makePort(() => iqResult([]))
	const seen = []
	const bus = {
		emit(event, payload) {
			if (event === 'groups.update' && payload.groups[0].subject === 'first') {
				throw new Error('bus exploded')
			}

			seen.push([event, payload])
		},
		on() {
			return () => {}
		}
	}
	const svc = new NotificationsService(port, bus)
	svc.start()
	const handler = port.nodeHandlers.get('notification')
	handler({
		tag: 'notification',
		attrs: { type: 'w:gp2', from: '120363000@g.us', id: 'n1' },
		content: [
			{ tag: 'subject', attrs: { subject: 'first' } },
			{ tag: 'subject', attrs: { subject: 'second' } }
		]
	})
	await tick()
	const subjects = seen.filter(([event]) => event === 'groups.update').map(([, payload]) => payload.groups[0].subject)
	assert.deepEqual(subjects, ['second'])
	svc.dispose()
})

test('HB-1004 addendum 209: a throwing presence emit does not fail a send that already departed', async () => {
	const port = makePort(() => iqResult([]))
	const bus = {
		emit() {
			throw new Error('bus exploded')
		},
		on() {
			return () => {}
		}
	}
	const svc = new PresenceService(port, bus)
	await svc.sendPresenceUpdate('available')
	assert.equal(port.sent.length, 1)
})
