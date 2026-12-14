// fix323-misc-firstname-blank.test.mjs — batch 3.0.23 G2b item 40:
// HB-1018 addendum 94 (blank firstName refused).
// Fully offline against fake ports and in-memory buses.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ContactsService } from '../dist/esm/services/contacts.js'

function makePort(handler) {
	const queries = []
	return {
		queries,
		async query(node) {
			queries.push(node)
			return handler(node, queries)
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

function makePatcher() {
	const patches = []
	return {
		patches,
		async applyPatch(spec) {
			patches.push(spec)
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

test('HB-1018 addendum 94: a trim-empty firstName is refused before any patch', async () => {
	const patcher = makePatcher()
	const svc = new ContactsService(makePort(() => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })), makeBus(), patcher)
	await expectCode(() => svc.addOrEditContact('628111@s.whatsapp.net', { fullName: 'Ada Lovelace', firstName: '   ' }), 'service/invalid-request')
	await expectCode(() => svc.addOrEditContact('628111@s.whatsapp.net', { fullName: 'Ada Lovelace', firstName: '' }), 'service/invalid-request')
	assert.equal(patcher.patches.length, 0)
})

test('HB-1018 addendum 94: a stated firstName still applies and emits', async () => {
	const patcher = makePatcher()
	const bus = makeBus()
	const svc = new ContactsService(makePort(() => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })), bus, patcher)
	await svc.addOrEditContact('628111@s.whatsapp.net', { fullName: 'Ada Lovelace', firstName: 'Ada' })
	assert.equal(patcher.patches.length, 1)
	assert.deepEqual(bus.events, [['contacts.upsert', { contacts: [{ jid: '628111@s.whatsapp.net', name: 'Ada Lovelace', firstName: 'Ada' }] }]])
})
