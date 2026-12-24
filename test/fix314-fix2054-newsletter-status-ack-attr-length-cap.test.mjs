// fix2054 (HB-982 addendum 232): the status ack parser surfaced
// overlong id/server_id/echo/application-code attrs whole and
// echoed them whole in the ack-error context. Overlong now
// counts as absent under the clean-identifier cap. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseNewsletterStatusAck } from '../dist/esm/services/newsletter-status.js'

const HUGE = 'x'.repeat(1_000_000)
const node = (attrs, content) => ({ tag: 'iq', attrs, ...(content !== undefined ? { content } : {}) })
const hasCode = (code) => (err) => err && err.code === code

test('fix2054: overlong ack identity attrs count as absent', () => {
	assert.throws(() => parseNewsletterStatusAck(node({ id: HUGE, server_id: HUGE })), hasCode('newsletter-status/invalid-ack'))
	assert.deepEqual(parseNewsletterStatusAck(node({ id: HUGE, server_id: 'S1' })), { serverId: 'S1' })
	assert.deepEqual(
		parseNewsletterStatusAck(node({ id: 'A1' }, [{ tag: 'status', attrs: { server_id: HUGE } }])),
		{ id: 'A1' }
	)
})

test('fix2054: an ack error does not echo overlong serverId/code whole', () => {
	let caught
	try {
		parseNewsletterStatusAck(node({ server_id: HUGE }, [{ tag: 'application_error', attrs: { code: HUGE, text: 'no' } }]))
	} catch (err) {
		caught = err
	}

	assert.equal(caught?.code, 'newsletter-status/ack-error')
	assert.equal(caught.context.serverId, undefined)
	assert.equal(caught.context.applicationCode, undefined)
})

test('fix2054 control: short ack attrs still surface', () => {
	assert.deepEqual(parseNewsletterStatusAck(node({ id: 'A1', server_id: 'S1' })), { id: 'A1', serverId: 'S1' })
	assert.deepEqual(
		parseNewsletterStatusAck(node({ id: 'A1' }, [{ tag: 'status', attrs: { server_id: 'S2' } }])),
		{ id: 'A1', echoedServerId: 'S2' }
	)
})
