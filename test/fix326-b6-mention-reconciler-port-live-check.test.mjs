// Fix 3.0.26 regression tests, cluster B6-content item 125
// (HB-1004 addendum 316): the MentionReconciler ports were
// only typeof-checked — a revoked refresh callback or clock
// answered 'function' at construction and failed (or
// silently degraded) at first use. Both ports now take the
// live verdict the media ports take.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IdentityMap } from '../dist/esm/identity/identity.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { MentionReconciler } from '../dist/esm/services/content.js'

const revoked = () => {
	const revocable = Proxy.revocable(() => {}, {})
	revocable.revoke()
	return revocable.proxy
}

test('HB-1004 add.316: revoked reconciler ports are refused at construction', () => {
	const identity = new IdentityMap()
	for (const options of [
		{ identity, refreshGroupParticipants: revoked() },
		{ identity, now: revoked() },
		{ identity, refreshGroupParticipants: 42 },
		{ identity, now: 'clock' }
	]) {
		assert.throws(
			() => new MentionReconciler(options),
			(error) => error instanceof KernelError && error.code === 'config/invalid-mention-reconciler'
		)
	}
})

test('HB-1004 add.316: live ports construct and reconcile', () => {
	const identity = new IdentityMap()
	identity.link('628222@s.whatsapp.net', '999888@lid')
	const reconciler = new MentionReconciler({ identity, refreshGroupParticipants: () => {}, now: () => Date.now() })
	const reconciled = reconciler.reconcile({ extendedText: { text: 'halo @999888', mentions: ['999888@lid'] } }, undefined, 'pn')
	assert.equal(reconciled.extendedText.text, 'halo @628222')
	reconciler.dispose()
})
