// fix2312 (HB-975 addendum 105): a lawful KeepInChat port
// object or setKept function carrying definitive failure
// fields was accepted and applied. It now refuses
// keep-in-chat-no-port before any port call. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KeepInChat } from '../dist/esm/services/relay-extras.js'

const KEY = { chat: '628111@s.whatsapp.net', id: 'M1' }
const withFields = (value, fields) => Object.assign(value, fields)

test('fix2312 control: a lawful port keeps', async () => {
	const result = await new KeepInChat({ setKept: async () => {} }).keepMessage({ ...KEY })
	assert.equal(result.keep, true)
})

test('fix2312: a port object with an error field refuses keep-in-chat-no-port', async () => {
	let calls = 0
	const port = withFields({ setKept: async () => { calls += 1 } }, { error: 'port read failed' })
	await assert.rejects(
		new KeepInChat(port).keepMessage({ ...KEY }),
		(err) => err.code === 'service/keep-in-chat-no-port'
	)
	assert.equal(calls, 0)
})

test('fix2312: a setKept function with acknowledged false refuses keep-in-chat-no-port', async () => {
	let calls = 0
	const setKept = withFields(async () => { calls += 1 }, { acknowledged: false })
	await assert.rejects(
		new KeepInChat({ setKept }).keepMessage({ ...KEY }),
		(err) => err.code === 'service/keep-in-chat-no-port'
	)
	assert.equal(calls, 0)
})
