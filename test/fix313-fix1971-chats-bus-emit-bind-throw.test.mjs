// fix1971 (HB-775 addendum 33): ChatsService bound bus.emit
// without a guard, so a bind that throws escaped construction
// as a raw host Error. It now refuses service/invalid-request,
// like the sibling services. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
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

test('fix1971: a bus.emit bind that throws refuses structured', () => {
	assert.throws(
		() => new ChatsService(port, { emit: bindThrowing() }),
		(err) => err.code === 'service/invalid-request' && /could not be bound/.test(err.message)
	)
})

test('fix1971 control: a normal bus constructs, a non-function emit refuses structured', () => {
	const chats = new ChatsService(port, new TypedBus())
	chats.dispose()
	assert.throws(() => new ChatsService(port, { emit: 42 }), (err) => err.code === 'service/invalid-request')
})
