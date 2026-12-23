// fix1885 (HB-676 addendum 178): the newsletter status
// sender's handoff helper discarded the sendNode ack on all
// three send surfaces, so a port answering false/null
// resolved each node as sent. A false/null ack now takes
// the throw path (newsletter-status/send-failed); a void
// ack stays lawful and the reactToStatus query answer is
// still judged by its ack parser. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeNewsletterStatusSender } from '../dist/esm/services/newsletter-status.js'

const CHANNEL = '120363000000000001@newsletter'

const makeSender = (ack) =>
	makeNewsletterStatusSender({
		sendNode: async () => ack,
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	})

for (const ack of [false, null]) {
	test(`fix1885: a sendNode ack of ${String(ack)} refuses all three send surfaces`, async () => {
		const sender = makeSender(ack)
		const refused = (err) => err.code === 'newsletter-status/send-failed'
		await assert.rejects(sender.sendStatus({ jid: CHANNEL, content: { text: 'halo' } }), refused)
		await assert.rejects(sender.revokeStatus({ jid: CHANNEL, serverId: 'S1' }), refused)
		await assert.rejects(sender.publishChannelStatus({ jid: CHANNEL, id: 'M1', content: { text: 'halo' } }), refused)
	})
}

test('fix1885 control: a void sendNode ack still resolves each node', async () => {
	const sender = makeSender(undefined)
	assert.equal((await sender.sendStatus({ jid: CHANNEL, content: { text: 'halo' } })).tag, 'message')
	assert.equal((await sender.revokeStatus({ jid: CHANNEL, serverId: 'S1' })).tag, 'message')
	assert.equal((await sender.publishChannelStatus({ jid: CHANNEL, id: 'M1', content: { text: 'halo' } })).tag, 'status')
})
