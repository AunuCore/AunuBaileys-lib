// fix2471 (HB-676 addendum 274): channel metadata
// carrying a definitive failure field beside a matching
// id and an OWNER role passed the admin gate and the
// status sent. Definitive metadata now refuses
// newsletter-status/metadata-mismatch — the error-only
// metadata verdict — before the role gate, and nothing
// sends. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { ChannelStatusService } from '../dist/esm/services/newsletter-status.js'

const mismatch = (err) => err && err.code === 'newsletter-status/metadata-mismatch'
const jid = '12345@newsletter'

const makeService = (metadata) => {
	let sent = 0
	const service = new ChannelStatusService(
		{
			sendNode: async () => {
				sent += 1
			}
		},
		async () => metadata
	)
	return { service, sent: () => sent }
}

test('fix2471 control: empty refusal spellings pass the gate and send', async () => {
	const { service, sent } = makeService({ id: jid, viewerRole: 'OWNER', error: 0, errors: [], acknowledged: true })
	const result = await service.postStatus({ jid, content: { text: 'hi' } })
	assert.equal(result.jid, jid)
	assert.equal(sent(), 1)
})

test('fix2471: definitive metadata refuses before the role gate, nothing sent', async () => {
	for (const extra of [{ error: 'metadata failed' }, { acknowledged: false }, { errors: ['metadata failed'] }]) {
		const { service, sent } = makeService(Object.assign({ id: jid, viewerRole: 'OWNER' }, extra))
		await assert.rejects(service.postStatus({ jid, content: { text: 'hi' } }), mismatch, JSON.stringify(extra))
		assert.equal(sent(), 0)
	}
})

test('fix2471 contrast: error-only metadata refuses the same way', async () => {
	const { service, sent } = makeService({ error: 'metadata failed' })
	await assert.rejects(service.postStatus({ jid, content: { text: 'hi' } }), mismatch)
	assert.equal(sent(), 0)
})
