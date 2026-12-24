// fix2432 (HB-862 addendum 2): a lawful NACK 419 stanza
// carrying definitive failure fields on the node, attrs,
// content, error child or child attrs still translated to
// scheduled/nack-419. It now answers scheduled/invalid-nack.
// Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { scheduledErrorFromNack } from '../dist/esm/services/scheduled.js'

const nack = () => ({
	tag: 'message',
	attrs: { type: 'error' },
	content: [{ tag: 'error', attrs: { code: '419', text: 'scheduled rejected' } }]
})
const withFields = (value, fields) => Object.assign(value, fields)

test('fix2432 control: lawful 419 stanza translates to nack-419', () => {
	assert.equal(scheduledErrorFromNack(nack()).code, 'scheduled/nack-419')
	assert.equal(scheduledErrorFromNack({ ...nack(), error: 0 }).code, 'scheduled/nack-419')
})

for (const [label, mutate] of [
	['node with an error field', (n) => ({ ...n, error: 'read failed' })],
	['node with acknowledged false', (n) => ({ ...n, acknowledged: false })],
	['attrs with an error field', (n) => { n.attrs = { ...n.attrs, error: 'read failed' }; return n }],
	['content list with an error field', (n) => { n.content = withFields([...n.content], { error: 'read failed' }); return n }],
	['error child with an error field', (n) => { n.content = [{ ...n.content[0], error: 'read failed' }]; return n }],
	['error child attrs with an errors list', (n) => { n.content = [{ tag: 'error', attrs: { code: '419', errors: ['read failed'] } }]; return n }]
]) {
	test(`fix2432: ${label} answers scheduled/invalid-nack`, () => {
		assert.equal(scheduledErrorFromNack(mutate(nack())).code, 'scheduled/invalid-nack')
	})
}

test('fix2432 contrast: error-only stanza answers scheduled/invalid-nack', () => {
	assert.equal(scheduledErrorFromNack({ error: 'read failed' }).code, 'scheduled/invalid-nack')
})
