// fix2284 (HB-1004 addendum 399): an app-state index array
// carrying a definitive refusal field beside lawful entries
// still encoded into index bytes. It now takes the
// service/invalid-request verdict an error-only array
// takes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChatsService } from '../dist/esm/services/chats.js'

const invalidRequest = (err) => err.code === 'service/invalid-request'
const decode = (bytes) => JSON.parse(new TextDecoder().decode(bytes))

test('fix2284 control: a lawful index encodes', () => {
	assert.deepEqual(decode(ChatsService.encodeIndex(['archive', '628111@s.whatsapp.net'])), ['archive', '628111@s.whatsapp.net'])
})

test('fix2284 control: an empty error field states nothing', () => {
	const index = Object.assign(['archive'], { error: 0 })
	assert.deepEqual(decode(ChatsService.encodeIndex(index)), ['archive'])
})

test('fix2284: a definitive index array refuses', () => {
	assert.throws(() => ChatsService.encodeIndex(Object.assign(['archive'], { error: 'not issued' })), invalidRequest)
	assert.throws(() => ChatsService.encodeIndex(Object.assign(['archive'], { acknowledged: false })), invalidRequest)
	assert.throws(() => ChatsService.encodeIndex(Object.assign(['archive'], { errors: ['not issued'] })), invalidRequest)
})

test('fix2284 contrast: an error-only index array refuses the same way', () => {
	assert.throws(() => ChatsService.encodeIndex(Object.assign([], { error: 'not issued' })), invalidRequest)
})
