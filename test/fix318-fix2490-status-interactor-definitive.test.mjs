// fix2490 (HB-676 addendum 275): a lawful status port
// record / sendNode function carrying a definitive
// refusal field still installed the status interactor
// over the refused port. They now refuse
// status-interactions/invalid-port, the error-only
// verdict; empty refusal fields stay lawful. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { makeUserStatusInteractor } from '../dist/esm/services/status-interactions.js'

const hasCode = (code) => (err) => err && err.code === code
const withFields = (value, refusal) => Object.assign(value, refusal)
const viewInput = { id: 'STATUS1', author: '628222@s.whatsapp.net', timestampSeconds: 1700000000 }

test('fix2490 control: clean and empty-refusal ports view a status', async () => {
	for (const refusal of [{}, { error: '', errors: [], acknowledged: true }, { error: 0 }]) {
		const sent = []
		const sendNode = withFields(async (node) => {
			sent.push(node)
		}, refusal)
		const interactor = makeUserStatusInteractor(withFields({ sendNode }, refusal))
		const node = await interactor.viewStatus(viewInput)
		assert.equal(node.tag, 'receipt')
		assert.equal(sent.length, 1)
	}
})

test('fix2490: a definitive port or sendNode refuses invalid-port', () => {
	for (const refusal of [{ error: 'port read failed' }, { acknowledged: false }, { errors: [{ message: 'port read failed' }] }]) {
		assert.throws(() => makeUserStatusInteractor({ sendNode: async () => {}, ...refusal }), hasCode('status-interactions/invalid-port'))
		assert.throws(
			() => makeUserStatusInteractor({ sendNode: withFields(async () => {}, refusal) }),
			hasCode('status-interactions/invalid-port')
		)
	}
})

test('fix2490 contrast: an error-only port keeps the invalid-port verdict', () => {
	assert.throws(() => makeUserStatusInteractor({ error: 'port read failed' }), hasCode('status-interactions/invalid-port'))
})
