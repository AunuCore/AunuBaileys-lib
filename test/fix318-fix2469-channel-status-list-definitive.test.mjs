// fix2469 (HB-982 addendum 267): a lawful channel
// status list reply carrying a definitive failure field
// parsed in full. A definitive reply, container, or
// entries array now takes
// newsletter-status/invalid-response; a definitive
// entry, its attrs, its content array, or its plaintext
// child (or the child's attrs) is skipped like an entry
// stating no status. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { parseChannelStatusList } from '../dist/esm/services/newsletter-status.js'

const invalidResponse = (err) => err && err.code === 'newsletter-status/invalid-response'
const definitive = [{ error: 'list failed' }, { acknowledged: false }, { errors: ['list failed'] }]

const makeEntry = (id) => ({
	tag: 'status',
	attrs: { id, server_id: `SR-${id}`, t: '1700000000', type: 'text', is_sender: 'true' },
	content: [{ tag: 'plaintext', attrs: { mediatype: 'image' } }]
})

const makeReply = () => {
	const first = makeEntry('S1')
	const second = makeEntry('S2')
	const container = { tag: 'statuses', attrs: {}, content: [first, second] }
	return { reply: { tag: 'iq', attrs: {}, content: [container] }, container, first, second }
}

test('fix2469 control: empty refusal spellings parse both entries', () => {
	const { reply, container, first } = makeReply()
	reply.error = 0
	container.errors = []
	container.content.error = ''
	first.acknowledged = true
	first.attrs.errors = []
	const entries = parseChannelStatusList(reply)
	assert.deepEqual(
		entries.map((entry) => entry.id),
		['S1', 'S2']
	)
	assert.equal(entries[0].mediaType, 'image')
})

test('fix2469: a definitive reply, container, or entries array refuses invalid-response', () => {
	const layers = [
		({ reply }, extra) => Object.assign(reply, extra),
		({ container }, extra) => Object.assign(container, extra),
		({ container }, extra) => Object.assign(container.content, extra)
	]
	for (const apply of layers) {
		for (const extra of definitive) {
			const fixture = makeReply()
			apply(fixture, extra)
			assert.throws(() => parseChannelStatusList(fixture.reply), invalidResponse, JSON.stringify(extra))
		}
	}
})

test('fix2469: a definitive entry layer skips that entry only', () => {
	const layers = [
		({ first }, extra) => Object.assign(first, extra),
		({ first }, extra) => Object.assign(first.attrs, extra),
		({ first }, extra) => Object.assign(first.content, extra),
		({ first }, extra) => Object.assign(first.content[0], extra),
		({ first }, extra) => Object.assign(first.content[0].attrs, extra)
	]
	for (const apply of layers) {
		for (const extra of definitive) {
			const fixture = makeReply()
			apply(fixture, extra)
			assert.deepEqual(
				parseChannelStatusList(fixture.reply).map((entry) => entry.id),
				['S2'],
				JSON.stringify(extra)
			)
		}
	}
})

test('fix2469 contrast: an error-only reply refuses the same way', () => {
	assert.throws(() => parseChannelStatusList({ error: 'list failed' }), invalidResponse)
})
