// fix2468 (HB-982 addendum 266): a lawful channel
// status stanza carrying a definitive failure field at
// any layer — node, attrs, content array, plaintext
// child, or its bytes — decoded and surfaced. Each
// layer now takes the
// newsletter-status/invalid-status-node verdict an
// error-only node takes. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { parseChannelStatusNode } from '../dist/esm/services/newsletter-status.js'

const invalidNode = (err) => err && err.code === 'newsletter-status/invalid-status-node'
const definitive = [{ error: 'status failed' }, { acknowledged: false }, { errors: ['status failed'] }]

const makeNode = () => {
	const bytes = new Uint8Array(buildMessageProto({ text: 'hello channel' }))
	const child = { tag: 'plaintext', attrs: {}, content: bytes }
	return {
		node: {
			tag: 'status',
			attrs: { from: '12345@newsletter', id: 'ABC123', type: 'text', t: '1700000000' },
			content: [child]
		},
		child,
		bytes
	}
}

test('fix2468 control: empty refusal spellings at every layer still parse', () => {
	const { node, child, bytes } = makeNode()
	node.error = 0
	node.attrs.errors = []
	node.content.error = ''
	child.acknowledged = true
	bytes.errors = []
	const parsed = parseChannelStatusNode(node)
	assert.equal(parsed.id, 'ABC123')
	assert.equal(parsed.channelJid, '12345@newsletter')
	assert.deepEqual(parsed.content, { text: 'hello channel' })
})

test('fix2468: a definitive layer refuses as an invalid status node', () => {
	const layers = [
		({ node }, extra) => Object.assign(node, extra),
		({ node }, extra) => Object.assign(node.attrs, extra),
		({ node }, extra) => Object.assign(node.content, extra),
		({ child }, extra) => Object.assign(child, extra),
		({ child }, extra) => Object.assign(child.attrs, extra),
		({ bytes }, extra) => Object.assign(bytes, extra)
	]
	for (const apply of layers) {
		for (const extra of definitive) {
			const fixture = makeNode()
			apply(fixture, extra)
			assert.throws(() => parseChannelStatusNode(fixture.node), invalidNode, JSON.stringify(extra))
		}
	}
})

test('fix2468 contrast: an error-only node refuses the same way', () => {
	assert.throws(() => parseChannelStatusNode({ error: 'status failed' }), invalidNode)
})
