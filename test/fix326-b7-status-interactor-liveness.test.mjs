// fix326-b7-status-interactor-liveness — batch 3.0.26
// item 116 (HB-975 addendum 73): makeUserStatusInteractor
// accepted a revoked sendNode at construction. The
// liveness probe now binds it. Trials fail without
// the fix; controls pin live ports.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { makeUserStatusInteractor } from '../dist/esm/services/status-interactions.js'

const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

test('item 116: a revoked sendNode refuses at construction', () => {
	const { proxy, revoke } = Proxy.revocable(() => {}, {})
	revoke()
	assert.throws(() => makeUserStatusInteractor({ sendNode: proxy }), hasCode('status-interactions/invalid-port'))
})

test('item 116: controls — live and non-function ports judge as before', async () => {
	assert.throws(() => makeUserStatusInteractor({ sendNode: 42 }), hasCode('status-interactions/invalid-port'))
	const sent = []
	const interactor = makeUserStatusInteractor({
		sendNode: (node) => {
			sent.push(node)
		}
	})
	const receipt = await interactor.viewStatus({ id: 'm1', author: '628222@s.whatsapp.net', own: '628111@s.whatsapp.net' })
	assert.equal(receipt.tag, 'receipt')
	assert.equal(sent.length, 1)
})
