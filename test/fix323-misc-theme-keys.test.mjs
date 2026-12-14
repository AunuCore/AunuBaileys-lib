// fix323-misc-theme-keys.test.mjs — batch 3.0.23 G2b item 42:
// HB-729 addendum 15 (unknown chat theme keys refused, both layers).
// Fully offline against fake ports and the proto builder.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChatsService } from '../dist/esm/services/chats.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'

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
	return {
		async applyPatch() {}
	}
}

const codeOf = (error) => (error && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'NONE')

function expectThrow(fn, code) {
	try {
		fn()
	} catch (error) {
		assert.equal(codeOf(error), code)
		return error
	}

	assert.fail(`expected throw with code ${code}`)
}

test('HB-729 addendum 15: the service layer refuses an unknown theme key by name', () => {
	const svc = new ChatsService(makePort(() => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })), makeBus(), makePatcher())
	const error = expectThrow(() => svc.buildDirectChatThemeContent({ clearTheme: true, bogusKey: 1 }), 'service/invalid-request')
	assert.equal(error.context.key, 'bogusKey')
})

test('HB-729 addendum 15: the service layer refuses an unknown wallpaper key', () => {
	const svc = new ChatsService(makePort(() => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })), makeBus(), makePatcher())
	const error = expectThrow(
		() => svc.buildDirectChatThemeContent({ wallpaper: { kind: 'default', isDoodleEnabled: true, mystery: 2 } }),
		'service/invalid-request'
	)
	assert.equal(error.context.key, 'mystery')
})

test('HB-729 addendum 15: the proto builder refuses unknown keys on its own', () => {
	expectThrow(() => buildMessageProto({ chatTheme: { colorSchemeId: 'blue', extra: true } }), 'content/invalid-chat-theme')
	expectThrow(
		() => buildMessageProto({ chatTheme: { wallpaper: { kind: 'default', isDoodleEnabled: false, stray: 'x' } } }),
		'content/invalid-chat-theme'
	)
})

test('HB-729 addendum 15: a fully-known theme still builds at both layers', () => {
	const svc = new ChatsService(makePort(() => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })), makeBus(), makePatcher())
	const content = svc.buildDirectChatThemeContent({ colorSchemeId: 'blue', wallpaper: { kind: 'default', isDoodleEnabled: true } })
	assert.equal(content.chatTheme.colorSchemeId, 'blue')
	const bytes = buildMessageProto(content)
	assert.ok(bytes.length > 0)
})
