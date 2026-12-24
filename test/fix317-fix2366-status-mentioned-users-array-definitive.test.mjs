// fix2366 (HB-1082 addendum 10): a status mentions array
// carrying the definitive failure fields still built the
// mentioned_users meta although the mentions read was
// stated failed. It now refuses invalid-status-mention,
// the verdict the error-only form already earns. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { buildStatusMentionedUsersNode } from '../dist/esm/services/content.js'

const withFields = (value, fields) => Object.assign(value, fields)
const jidOf = (node) => node.content[0].content[0].attrs.jid

test('fix2366 control: a lawful mentions array builds the meta', () => {
	assert.equal(jidOf(buildStatusMentionedUsersNode(['628222@s.whatsapp.net'])), '628222@s.whatsapp.net')
	assert.equal(jidOf(buildStatusMentionedUsersNode(withFields(['628222@s.whatsapp.net'], { error: '' }))), '628222@s.whatsapp.net')
})

for (const [label, mentions] of [
	['mentions array with an error field', withFields(['628222@s.whatsapp.net'], { error: 'mentions read failed' })],
	['mentions array with acknowledged false', withFields(['628222@s.whatsapp.net'], { acknowledged: false })]
]) {
	test(`fix2366: ${label} refuses invalid-status-mention`, () => {
		assert.throws(() => buildStatusMentionedUsersNode(mentions), (err) => err.code === 'content/invalid-status-mention')
	})
}

test('fix2366 contrast: an error-only mentions value refuses invalid-status-mention', () => {
	assert.throws(() => buildStatusMentionedUsersNode({ error: 'mentions read failed' }), (err) => err.code === 'content/invalid-status-mention')
})
