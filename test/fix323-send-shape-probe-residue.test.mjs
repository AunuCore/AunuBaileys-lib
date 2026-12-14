// HB-1004 addendum 225 (residue sites closed at batch adjudication):
// revoked-proxy shape probes in send-queue, rich-message, poll,
// scheduled, and newsletter must answer the site's structured
// refusal, never a raw TypeError.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SendQueue } from '../dist/esm/services/send-queue.js'
import { compileRichMessage } from '../dist/esm/services/rich-message.js'
import { PollManager } from '../dist/esm/services/poll.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'

const revoked = () => {
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	return proxy
}

const revokedFn = () => {
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	revoke()
	return proxy
}

test('HB-1004 add. 225: SendQueue revoked options/content/port refuse structured', async () => {
	assert.throws(() => new SendQueue(async () => {}, revoked()), (e) => e.code === 'runtime/send-queue-invalid-options')
	assert.throws(() => new SendQueue(revokedFn()), (e) => e.code === 'runtime/send-queue-invalid-options')
	const queue = new SendQueue(async () => {})
	// The guarded probe lets the revoked content reach the content
	// boundary, which refuses it structured — never a raw TypeError.
	await assert.rejects(queue.send('628111@s.whatsapp.net', revoked()), (e) => e.code === 'content/invalid-shape')
})

test('HB-1004 add. 225: compileRichMessage revoked primitives refuse structured', () => {
	assert.throws(() => compileRichMessage(revoked()), (e) => e.code === 'content/rich-invalid-primitives')
})

test('HB-1004 add. 225: poll revoked messages/options refuse structured', async () => {
	assert.throws(() => new PollManager(revoked()), (e) => e.code === 'service/invalid-request')
	const manager = new PollManager({ onContent: () => () => {}, send: async () => ({}) })
	await assert.rejects(manager.createPoll('628111@s.whatsapp.net', 'p', revoked()), (e) => e.code === 'messages/invalid-poll')
	assert.throws(
		() => manager.ingestDecodedVote({ pollId: 'x', voter: '628111@s.whatsapp.net', selectedHashes: revoked() }),
		(e) => e.code === 'messages/invalid-vote'
	)
})

test('HB-1004 add. 225: NewsletterService revoked port/query refuse structured', () => {
	assert.throws(() => new NewsletterService(revoked()), (e) => e.code === 'service/invalid-request')
	assert.throws(() => new NewsletterService({ query: revokedFn() }), (e) => e.code === 'service/invalid-request')
})
