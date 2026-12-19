// fix332-fix1594 — batch 3.0.32 item 26 (HB-882 addendum 2,
// run-3072): createNewsletter attached its possiblyCreated
// recovery context only to a parse failure after the answer
// arrived — a query timeout after the create frame left carried
// no context, inviting a blind retry that creates a second
// channel. Ambiguous post-send failures (timeout, transport
// close, an unusable answer) now carry the same context with
// the original verdict preserved. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError, SessionError } from '../dist/esm/kernel/errors.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) built.content = content
	return built
}
const iqResult = (content) => node('iq', { type: 'result' }, content)

class FakePort {
	constructor() {
		this.queries = []
		this.responder = null
	}
	sendNode() {}
	async query(q) {
		this.queries.push(q)
		return this.responder(q)
	}
	onNode() { return () => {} }
	state() { return 'registered' }
	creds() { return { me: { id: '628111@s.whatsapp.net' }, registrationId: 42 } }
	get signal() { return undefined }
	get identity() { return undefined }
}

const makeNewsletter = (responder) => {
	const port = new FakePort()
	port.responder = responder
	const newsletter = new NewsletterService(port)
	newsletter.start()
	return newsletter
}

const capture = async (promise) => {
	try {
		await promise
		return undefined
	} catch (err) {
		return err
	}
}

test('fix1594: a query timeout after the create carries the recovery context', async () => {
	const newsletter = makeNewsletter(() => { throw new SessionError('query-timeout', 'mex query timed out') })
	const err = await capture(newsletter.createNewsletter('Kanal'))
	assert.ok(err instanceof KernelError)
	assert.equal(err.code, 'session/query-timeout', 'the original verdict is preserved')
	assert.equal(err.context?.possiblyCreated, true, 'the channel may already exist')
	assert.equal(err.context?.recovery, 'fetchSubscribedNewsletters')
	assert.equal(err.context?.cause, 'session/query-timeout')
})

test('fix1594: a transport close after the create carries the recovery context', async () => {
	const newsletter = makeNewsletter(() => { throw new SessionError('transport-closed', 'the transport closed with queries still pending') })
	const err = await capture(newsletter.createNewsletter('Kanal'))
	assert.equal(err.code, 'session/transport-closed')
	assert.equal(err.context?.possiblyCreated, true)
	assert.equal(err.context?.recovery, 'fetchSubscribedNewsletters')
})

test('fix1594: an unusable mex answer carries the recovery context', async () => {
	const newsletter = makeNewsletter(() => iqResult([node('result', {}, new TextEncoder().encode('bukan json'))]))
	const err = await capture(newsletter.createNewsletter('Kanal'))
	assert.equal(err.code, 'service/invalid-response')
	assert.equal(err.context?.possiblyCreated, true)
})

test('fix1594 control: a definitive mex refusal carries no possiblyCreated', async () => {
	const newsletter = makeNewsletter(() => iqResult([node('result', {}, new TextEncoder().encode(JSON.stringify({ errors: [{ message: 'name taken' }] })))]))
	const err = await capture(newsletter.createNewsletter('Kanal'))
	assert.equal(err.code, 'iq/error', 'the server answered: the create was refused, not lost')
	assert.equal(err.context?.possiblyCreated, undefined)
})

test('fix1594 control: a metadata parse failure keeps its existing context', async () => {
	const newsletter = makeNewsletter(() => iqResult([node('result', {}, new TextEncoder().encode(JSON.stringify({ data: { xwa2_newsletter_create: { bogus: true } } })))]))
	const err = await capture(newsletter.createNewsletter('Kanal'))
	assert.equal(err.code, 'service/invalid-response')
	assert.equal(err.context?.possiblyCreated, true)
	assert.equal(err.context?.recovery, 'fetchSubscribedNewsletters')
})
