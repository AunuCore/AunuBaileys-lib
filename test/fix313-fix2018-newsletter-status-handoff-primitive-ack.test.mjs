// fix2018 (HB-676 addendum 223): the newsletter status
// sender's handoff helper judged only a false/null ack on
// its three send surfaces — a primitive/array ack resolved
// each node as sent. Only a void or non-array object ack
// is lawful now; the reactToStatus query answer is still
// judged by its ack parser. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeNewsletterStatusSender } from '../dist/esm/services/newsletter-status.js'

const CHANNEL = '120363000000000001@newsletter'
const label = (ack) => (Array.isArray(ack) ? 'array' : `${typeof ack}:${String(ack)}`)

const makeSender = (ack) =>
	makeNewsletterStatusSender({
		sendNode: async () => ack,
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	})

for (const ack of [0, '', 'ERR', true, Number.NaN, []]) {
	test(`fix2018: a sendNode ack of ${label(ack)} refuses all three send surfaces`, async () => {
		const sender = makeSender(ack)
		const refused = (err) => err.code === 'newsletter-status/send-failed'
		await assert.rejects(sender.sendStatus({ jid: CHANNEL, content: { text: 'halo' } }), refused)
		await assert.rejects(sender.revokeStatus({ jid: CHANNEL, serverId: 'S1' }), refused)
		await assert.rejects(sender.publishChannelStatus({ jid: CHANNEL, id: 'M1', content: { text: 'halo' } }), refused)
	})
}

test('fix2018 control: void and object sendNode acks still resolve each node', async () => {
	for (const ack of [undefined, { id: 'M1' }]) {
		const sender = makeSender(ack)
		assert.equal((await sender.sendStatus({ jid: CHANNEL, content: { text: 'halo' } })).tag, 'message')
		assert.equal((await sender.revokeStatus({ jid: CHANNEL, serverId: 'S1' })).tag, 'message')
		assert.equal((await sender.publishChannelStatus({ jid: CHANNEL, id: 'M1', content: { text: 'halo' } })).tag, 'status')
	}
})
