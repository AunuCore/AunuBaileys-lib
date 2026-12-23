// fix1882 (HB-676 addendum 175): KeepInChat.apply discarded
// the setKept ack, so a port answering false/null (its
// definitive "not applied" verdict) resolved as kept/unkept.
// A false/null ack now takes the throw path
// (service/keep-in-chat-port-failed); a void ack stays
// lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KeepInChat } from '../dist/esm/services/relay-extras.js'

const KEY = { chat: '628222@s.whatsapp.net', id: 'M1' }

for (const ack of [false, null]) {
	test(`fix1882: a setKept ack of ${String(ack)} refuses keep-in-chat-port-failed`, async () => {
		const keep = new KeepInChat({ setKept: async () => ack })
		await assert.rejects(keep.keepMessage(KEY), (err) => err.code === 'service/keep-in-chat-port-failed')
		await assert.rejects(keep.unkeepMessage(KEY), (err) => err.code === 'service/keep-in-chat-port-failed')
	})
}

test('fix1882 control: a void setKept ack still applies', async () => {
	const seen = []
	const keep = new KeepInChat({
		setKept: async (input) => {
			seen.push(input.keep)
		}
	})
	assert.deepEqual(await keep.keepMessage(KEY), { key: KEY, keep: true })
	assert.deepEqual(await keep.unkeepMessage(KEY), { key: KEY, keep: false })
	assert.deepEqual(seen, [true, false])
})
