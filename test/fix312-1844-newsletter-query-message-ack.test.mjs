// fix1844 (HB-676 addendum 167): queryMessage returned the
// port answer unjudged and assertIqOk found no error child
// in a false/null ack, so react/edit/revoke resolved (and
// the reaction event emitted) over a send the port refused.
// A non-node answer is now iq/invalid-response, like
// requireIqResult. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'

const JID = '120363000000000001@newsletter'

const makeSvc = (query) => {
	const bus = new TypedBus()
	const reactions = []
	bus.on('newsletter.reaction', (e) => reactions.push(e))
	const svc = new NewsletterService({ query }, bus)
	return { svc, reactions }
}

for (const ack of [false, null]) {
	test(`fix1844: a query ack of ${String(ack)} refuses react/edit/revoke with no event`, async () => {
		const { svc, reactions } = makeSvc(async () => ack)
		const invalid = (err) => err.code === 'iq/invalid-response'
		await assert.rejects(svc.reactToMessage(JID, '42', '👍'), invalid)
		await assert.rejects(svc.editNewsletterPost(JID, '42', { text: 'halo' }), invalid)
		await assert.rejects(svc.deleteNewsletterPost(JID, '42'), invalid)
		assert.equal(reactions.length, 0, 'no reaction event for a refused send')
		svc.dispose()
	})
}

test('fix1844 control: a node answer resolves and emits as before', async () => {
	const { svc, reactions } = makeSvc(async () => ({ tag: 'message', attrs: {} }))
	await svc.reactToMessage(JID, '42', '👍')
	await svc.editNewsletterPost(JID, '42', { text: 'halo' })
	await svc.deleteNewsletterPost(JID, '42')
	assert.equal(reactions.length, 1)
	svc.dispose()
})
