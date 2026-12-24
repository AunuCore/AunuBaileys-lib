// fix2502 (HB-743 addendum 3): lawful interactive
// content, its buttons array, or a button entry carrying
// definitive failure fields still produced the <biz>
// companion node with its flow child. They now refuse
// content/invalid-content; empty refusal fields stay
// lawful. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildBizCompanionNode } from '../dist/esm/services/messages.js'

const hasCode = (code) => (err) => err && err.code === code
const withFields = (value, refusal) => Object.assign(value, refusal)
const TS = '1700000000'

const contentOf = (refusal, at) => {
	const button = { name: 'send_location', paramsJson: '{}', ...(at === 'button' ? refusal : {}) }
	const buttons = at === 'buttons' ? withFields([button], refusal) : [button]
	const interactive = { bodyText: 'halo', buttons, ...(at === 'interactive' ? refusal : {}) }
	return { interactive, ...(at === 'content' ? refusal : {}) }
}

test('fix2502 control: clean and empty-refusal content builds the biz node', () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		for (const at of ['content', 'interactive', 'buttons', 'button']) {
			const node = buildBizCompanionNode(contentOf(refusal, at), TS)
			assert.equal(node.tag, 'biz', at)
			assert.equal(node.content[1].attrs.native_flow_name, 'send_location', at)
		}
	}
})

test('fix2502: definitive content, interactive, buttons, or button refuses content/invalid-content', () => {
	for (const refusal of [{ error: 'content read failed' }, { acknowledged: false }, { errors: [{ message: 'content read failed' }] }]) {
		for (const at of ['content', 'interactive', 'buttons', 'button']) {
			assert.throws(() => buildBizCompanionNode(contentOf(refusal, at), TS), hasCode('content/invalid-content'), at)
		}

		assert.throws(
			() => buildBizCompanionNode({ forward: { content: contentOf(refusal, 'content') } }, TS),
			hasCode('content/invalid-content'),
			'forward inner'
		)
	}
})

test('fix2502 contrast: error-only content refuses content/invalid-content', () => {
	assert.throws(() => buildBizCompanionNode({ error: 'content read failed' }, TS), hasCode('content/invalid-content'))
})
