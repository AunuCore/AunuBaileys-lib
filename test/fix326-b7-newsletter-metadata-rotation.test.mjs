// fix326-b7-newsletter-metadata-rotation — batch 3.0.26
// item 101 (HB-631 addendum 21): the metadata query-id
// rotation sent the next query after a dispose landed
// mid-rotation. The rotation now pins the lifecycle
// epoch and refuses before each query. Trials fail
// without the fix; the control rotates normally.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code
const CHANNEL = '120363999999999999@newsletter'
const node = (tag, attrs = {}, content) => ({ tag, attrs, ...(content !== undefined ? { content } : {}) })

class FakePort {
	constructor() {
		this.queries = []
		this.responder = null
	}

	sendNode() {}

	onNode() {
		return () => {}
	}

	async query(queried) {
		this.queries.push(queried)
		return this.responder(queried)
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net' } }
	}
}

const mexOk = () => node('iq', { type: 'result' }, [node('result', {}, JSON.stringify({ data: { xwa2_newsletter: { id: CHANNEL, name: 'Kanal' } } }))])

test('item 101: dispose during the first rotation query stops the second', async () => {
	const port = new FakePort()
	const newsletter = new NewsletterService(port)
	port.responder = () => {
		newsletter.dispose()
		throw new Error('query id retired')
	}

	await assert.rejects(() => newsletter.getNewsletterMetadata(CHANNEL), hasCode('service/disposed'))
	assert.equal(port.queries.length, 1)
})

test('item 101: control — a live rotation still falls back to the second id', async () => {
	const port = new FakePort()
	const newsletter = new NewsletterService(port)
	let calls = 0
	port.responder = () => {
		calls += 1
		if (calls === 1) {
			throw new Error('query id retired')
		}

		return mexOk()
	}

	const metadata = await newsletter.getNewsletterMetadata(CHANNEL)
	assert.equal(metadata.id, CHANNEL)
	assert.equal(port.queries.length, 2)
	newsletter.dispose()
})
