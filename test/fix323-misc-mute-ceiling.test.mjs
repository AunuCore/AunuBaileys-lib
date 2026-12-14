// fix323-misc-mute-ceiling.test.mjs — batch 3.0.23 G2b item 38:
// HB-897 addendum 7 (mute end ceiling).
// Fully offline against fake ports and in-memory buses.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChatsService } from '../dist/esm/services/chats.js'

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

test('HB-897 addendum 7: a mute end past the ceiling is refused before any patch', async () => {
	const patcher = makePatcher()
	const svc = new ChatsService(makePort(() => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })), makeBus(), patcher)
	await expectCode(() => svc.chatModify('628111@s.whatsapp.net', { mute: 8_640_000_000_001 }), 'service/invalid-request')
	await expectCode(() => svc.chatModify('628111@s.whatsapp.net', { mute: Number.MAX_SAFE_INTEGER }), 'service/invalid-request')
	assert.equal(patcher.patches.length, 0)
})

test('HB-897 addendum 7: a mute end at the ceiling still applies', async () => {
	const patcher = makePatcher()
	const svc = new ChatsService(makePort(() => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })), makeBus(), patcher)
	await svc.chatModify('628111@s.whatsapp.net', { mute: 8_640_000_000_000 })
	assert.equal(patcher.patches.length, 1)
})
