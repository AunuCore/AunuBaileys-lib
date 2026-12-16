// Fix 3.0.26 regression tests, cluster B6-content item 127
// (HB-729 addendum 43): MentionReconciler ignored unknown
// option keys, so a typo'd refresh key
// (refreshGroupParticipant) constructed cleanly with group
// refresh silently absent. The option set is now closed,
// like the tree's other option records.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IdentityMap } from '../dist/esm/identity/identity.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { MentionReconciler } from '../dist/esm/services/content.js'

test('HB-729 add.43: unknown option keys are refused by name', () => {
	const identity = new IdentityMap()
	for (const options of [
		{ identity, refreshGroupParticipant: () => {} },
		{ identity, bogusKey: true },
		{ identity, refreshGroupParticipants: () => {}, clock: () => 0 }
	]) {
		assert.throws(
			() => new MentionReconciler(options),
			(error) => error instanceof KernelError && error.code === 'config/invalid-mention-reconciler'
		)
	}
})

test('HB-729 add.43: unreadable options take the same structured refusal', () => {
	const identity = new IdentityMap()
	const unreadable = new Proxy(
		{ identity },
		{
			ownKeys() {
				throw new Error('host boom')
			}
		}
	)
	assert.throws(
		() => new MentionReconciler(unreadable),
		(error) => error instanceof KernelError && error.code === 'config/invalid-mention-reconciler'
	)
})

test('HB-729 add.43: exactly the recorded option keys construct', () => {
	const identity = new IdentityMap()
	const reconciler = new MentionReconciler({ identity, refreshGroupParticipants: () => {}, now: () => Date.now() })
	reconciler.dispose()
	assert.ok(new MentionReconciler({ identity }))
})
