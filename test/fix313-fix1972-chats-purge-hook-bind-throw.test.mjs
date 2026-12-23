// fix1972 (HB-775 addendum 34): ChatsService bound the
// purgeChatSecrets hook without a guard, so a bind that
// throws escaped construction as a raw host Error. It now
// refuses service/invalid-request, like applyPatch. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChatsService } from '../dist/esm/services/chats.js'

const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })
const port = { query: async () => node('iq', { type: 'result' }, []) }
const bindThrowing = () => {
	const fn = () => {}
	fn.bind = () => {
		throw new Error('bind boom')
	}
	return fn
}

test('fix1972: a purgeChatSecrets bind that throws refuses structured', () => {
	assert.throws(
		() => new ChatsService(port, undefined, undefined, { purgeChatSecrets: bindThrowing() }),
		(err) => err.code === 'service/invalid-request' && /could not be bound/.test(err.message)
	)
})

test('fix1972 control: a normal hook constructs, a non-function hook refuses structured', () => {
	const chats = new ChatsService(port, undefined, undefined, { purgeChatSecrets: async () => {} })
	chats.dispose()
	assert.throws(
		() => new ChatsService(port, undefined, undefined, { purgeChatSecrets: 42 }),
		(err) => err.code === 'service/invalid-request'
	)
})
