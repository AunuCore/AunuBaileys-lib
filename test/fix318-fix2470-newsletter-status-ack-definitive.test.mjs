// fix2470 (HB-982 addendum 268): a lawful status ack
// carrying a definitive failure field — node, attrs,
// content array, echo child, or echo attrs — read as a
// sent confirmation. Each layer now takes the
// newsletter-status/invalid-ack verdict an error-only
// ack takes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseNewsletterStatusAck } from '../dist/esm/services/newsletter-status.js'

const invalidAck = (err) => err && err.code === 'newsletter-status/invalid-ack'
const definitive = [{ error: 'ack failed' }, { acknowledged: false }, { errors: ['ack failed'] }]

const makeAck = () => {
	const echo = { tag: 'status', attrs: { server_id: 'SR1' } }
	return { ack: { tag: 'ack', attrs: { id: 'A1', server_id: 'SR1' }, content: [echo] }, echo }
}

test('fix2470 control: empty refusal spellings still parse the ack', () => {
	const { ack, echo } = makeAck()
	ack.error = 0
	ack.attrs.errors = []
	ack.content.error = ''
	echo.acknowledged = true
	echo.attrs.errors = []
	assert.deepEqual(parseNewsletterStatusAck(ack), { id: 'A1', serverId: 'SR1', echoedServerId: 'SR1' })
})

test('fix2470: a definitive layer refuses as an invalid ack', () => {
	const layers = [
		({ ack }, extra) => Object.assign(ack, extra),
		({ ack }, extra) => Object.assign(ack.attrs, extra),
		({ ack }, extra) => Object.assign(ack.content, extra),
		({ echo }, extra) => Object.assign(echo, extra),
		({ echo }, extra) => Object.assign(echo.attrs, extra)
	]
	for (const apply of layers) {
		for (const extra of definitive) {
			const fixture = makeAck()
			apply(fixture, extra)
			assert.throws(() => parseNewsletterStatusAck(fixture.ack), invalidAck, JSON.stringify(extra))
		}
	}
})

test('fix2470 contrast: an error-only ack refuses the same way', () => {
	assert.throws(() => parseNewsletterStatusAck({ error: 'ack failed' }), invalidAck)
})
