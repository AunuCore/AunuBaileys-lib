// fix2006 (HB-676 addendum 217): a primitive/array setKept ack
// read as applied. It now refuses keep-in-chat-port-failed;
// void/object acks stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KeepInChat } from '../dist/esm/services/relay-extras.js'

const KEY = { chat: '628222@s.whatsapp.net', id: 'M1' }

for (const ack of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix2006: a setKept ack of ${String(ack)} refuses keep-in-chat-port-failed`, async () => {
		const keep = new KeepInChat({ setKept: async () => ack })
		await assert.rejects(keep.keepMessage(KEY), (err) => err.code === 'service/keep-in-chat-port-failed')
		await assert.rejects(keep.unkeepMessage(KEY), (err) => err.code === 'service/keep-in-chat-port-failed')
	})
}

test('fix2006 control: void and object acks still apply', async () => {
	for (const ack of [undefined, { id: 'x' }]) {
		const keep = new KeepInChat({ setKept: async () => ack })
		assert.deepEqual(await keep.keepMessage(KEY), { key: KEY, keep: true })
	}
})
