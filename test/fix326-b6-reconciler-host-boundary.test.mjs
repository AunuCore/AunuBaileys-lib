// Fix 3.0.26 regression tests, cluster B6-content item 46
// (HB-1004 addendum 308): the mention reconciler's host
// boundary leaked in both directions — a throwing accessor
// on host content escaped the public reconcileMentions as
// the raw host error, and a host reconciler answering a
// thenable became the effective content (refused instead of
// fail-open, its rejection orphaned). Non-structured faults
// now take the unreadable-content verdict, and thenable or
// non-record reconciler answers fail open.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IdentityMap } from '../dist/esm/identity/identity.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing, reconcileMentions } from '../dist/esm/services/content.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'

const identity = () => {
	const map = new IdentityMap()
	map.link('628222@s.whatsapp.net', '999888@lid')
	return map
}

const imageContent = () => ({
	image: {
		url: 'https://mmg.whatsapp.net/v/t62.7118-24/abc',
		mimetype: 'image/jpeg',
		fileSha256: new Uint8Array(32).fill(1),
		mediaKey: new Uint8Array(32).fill(2),
		mentions: ['999888@lid']
	}
})

test('HB-1004 add.308: a throwing content accessor takes the structured verdict, not the raw host error', () => {
	const content = imageContent()
	Object.defineProperty(content.image, 'caption', {
		enumerable: true,
		get() {
			throw new Error('host boom')
		}
	})
	assert.throws(
		() => reconcileMentions(content, identity(), 'pn'),
		(error) => error instanceof KernelError && error.code === 'content/invalid-content'
	)
})

test('HB-1004 add.308: a thenable reconciler answer fails open and its rejection is observed', async () => {
	const unhandled = []
	const listener = (reason) => unhandled.push(reason)
	process.on('unhandledRejection', listener)
	try {
		const reconciler = { reconcile: () => Promise.reject(new Error('async host boom')) }
		const built = buildOutgoing({ text: 'halo' }, { mentionReconciler: reconciler })
		assert.equal(parseMessageProto(built.protoBytes).content.text, 'halo')
		await new Promise((resolve) => setTimeout(resolve, 50))
		assert.deepEqual(unhandled, [], 'the thenable rejection was adopted, not orphaned')
	} finally {
		process.off('unhandledRejection', listener)
	}
})

test('HB-1004 add.308: non-record and throwing reconciler answers fail open', () => {
	const nonRecord = { reconcile: () => 42 }
	assert.equal(parseMessageProto(buildOutgoing({ text: 'halo' }, { mentionReconciler: nonRecord }).protoBytes).content.text, 'halo')

	const throwing = {
		reconcile: () => {
			throw new Error('sync host boom')
		}
	}
	assert.equal(parseMessageProto(buildOutgoing({ text: 'halo' }, { mentionReconciler: throwing }).protoBytes).content.text, 'halo')
})

test('HB-1004 add.308: the structured invalid-format verdict still propagates', () => {
	const reconciler = {
		reconcile: () => {
			throw new KernelError('content/invalid-mention-format', 'mention format must be "pn", "lid" or "keep"')
		}
	}
	assert.throws(
		() => buildOutgoing({ text: 'halo' }, { mentionReconciler: reconciler }),
		(error) => error instanceof KernelError && error.code === 'content/invalid-mention-format'
	)
})
