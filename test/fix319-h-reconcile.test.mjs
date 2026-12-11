// fix319-h-reconcile.test.mjs — 3.0.19 run-2624 residue batch:
// HB-982 add. 21, HB-1004 add. 71, HB-676 add. 41.
//
// reconcileOnce scanned a caller-sized mentions list whole before
// the encoder's 256 cap could bite, a shadowed typed-array length
// lied to the snapshot budget and the exact-32 byte guards, and a
// host thenable whose then() returned a rejected promise orphaned
// that rejection at the reconciler refresh and the poll hook.

import assert from 'node:assert/strict'
import test from 'node:test'

import { IdentityMap } from '../dist/esm/identity/index.js'
import {
	buildOutgoing,
	MentionReconciler,
	reconcileMentions,
	snapshotPlainValue
} from '../dist/esm/services/content.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { PollManager } from '../dist/esm/services/poll.js'

const hasCode = (code) => (error) => error && error.code === code
const GROUP = '120363001@g.us'
const LID = '111222333@lid'

/** Uint8Array whose own length property claims a different size. */
const shadowLength = (bytes, claimed) => {
	Object.defineProperty(bytes, 'length', { value: claimed })
	return bytes
}

/** Thenable whose then() returns a rejected promise (HB-676 add. 41). */
const thenReturnReject = () => ({
	then() {
		return Promise.reject(new Error('then-return rejection'))
	}
})

const collectUnhandled = async (run) => {
	let unhandled = 0
	const onUnhandled = () => {
		unhandled += 1
	}

	process.on('unhandledRejection', onUnhandled)
	try {
		run()
		await new Promise((resolve) => setTimeout(resolve, 30))
	} finally {
		process.off('unhandledRejection', onUnhandled)
	}

	return unhandled
}

// ---- HB-982 addendum 21: reconcileOnce mentions cap -------------------------

test('HB-982 add. 21: reconcileMentions refuses past 256 mentions after at most cap+1 element reads', () => {
	let reads = 0
	const mentions = new Array(100_000)
	for (let index = 0; index < mentions.length; index += 1) {
		Object.defineProperty(mentions, index, {
			enumerable: true,
			get() {
				reads += 1
				return `${628000000 + index}@s.whatsapp.net`
			}
		})
	}

	const content = { extendedText: { text: 'halo', mentions } }
	assert.throws(
		() => reconcileMentions(content, new IdentityMap()),
		hasCode('content/invalid-mentions')
	)
	assert.ok(reads <= 257, `element reads stay bounded by cap+1, got ${reads}`)
})

test('HB-982 add. 21: 256 mentions still reconcile and a small list is untouched', () => {
	const mentions = Array.from({ length: 256 }, (_, index) => `${628000000 + index}@s.whatsapp.net`)
	const content = { extendedText: { text: 'halo', mentions } }
	assert.equal(reconcileMentions(content, new IdentityMap()), content)

	const small = { extendedText: { text: 'halo', mentions: [LID] } }
	assert.equal(reconcileMentions(small, new IdentityMap()), small)
})

test('HB-982 add. 21: buildOutgoing stays fail-open, then the encoder refuses the over-cap list', () => {
	const mentions = Array.from({ length: 300 }, (_, index) => `${628000000 + index}@s.whatsapp.net`)
	const content = { extendedText: { text: 'halo', mentions } }
	const reconciler = new MentionReconciler({ identity: new IdentityMap() })
	assert.throws(
		() => buildOutgoing(content, { mentionReconciler: reconciler, chatJid: GROUP }),
		hasCode('content/invalid-mentions')
	)
	reconciler.dispose()
})

// ---- HB-1004 addendum 71: shadow length --------------------------------------

test('HB-1004 add. 71: snapshot budget charges the real size, not a shadowed length', () => {
	const big = shadowLength(new Uint8Array(16 * 1024 * 1024 + 1), 1)
	assert.throws(() => snapshotPlainValue({ blob: big }), hasCode('content/invalid-shape'))

	// Control: a small array claiming a huge length snapshots at
	// its real size instead of being refused for the lie.
	const small = shadowLength(new Uint8Array([1, 2, 3]), 20 * 1024 * 1024)
	const copy = snapshotPlainValue({ blob: small })
	assert.deepEqual([...copy.blob], [1, 2, 3])
})

test('HB-1004 add. 71: reqBytes exact-32 measures the real encKey length', () => {
	const lying = shadowLength(new Uint8Array([7]), 32)
	assert.throws(
		() => buildMessageProto({ pollCreation: { name: 'P', options: ['a'], encKey: lying } }),
		hasCode('content/invalid-bytes')
	)

	// Control: a real 32-byte encKey claiming 1 encodes whole —
	// the validated copy carries no shadow into the length prefix.
	const real = shadowLength(new Uint8Array(32).fill(3), 1)
	const parsed = parseMessageProto(
		buildMessageProto({ pollCreation: { name: 'P', options: ['a'], encKey: real } })
	)
	assert.equal(parsed.content.pollCreation.encKey.length, 32)
	assert.deepEqual([...parsed.content.pollCreation.encKey], [...new Uint8Array(32).fill(3)])
})

test('HB-1004 add. 71: validateSecret measures the real messageSecret length', () => {
	const lying = shadowLength(new Uint8Array([7]), 32)
	assert.throws(
		() => buildOutgoing({ extendedText: { text: 'halo' } }, { messageSecret: lying }),
		hasCode('content/invalid-message-secret')
	)

	const real = shadowLength(new Uint8Array(32).fill(9), 1)
	const built = buildOutgoing({ extendedText: { text: 'halo' } }, { messageSecret: real })
	assert.equal(built.messageSecret.length, 32)
	assert.equal(parseMessageProto(built.protoBytes).messageSecret.length, 32)
})

// ---- HB-676 addendum 41: then-return rejection -------------------------------

test('HB-676 add. 41: reconciler refresh then-return rejection is not orphaned', async () => {
	const reconciler = new MentionReconciler({
		identity: new IdentityMap(),
		refreshGroupParticipants: () => thenReturnReject()
	})
	const content = { extendedText: { text: 'Halo @111222333', mentions: [LID] } }
	const unhandled = await collectUnhandled(() => {
		reconciler.reconcile(content, GROUP)
	})
	assert.equal(unhandled, 0)
	reconciler.dispose()
})

test('HB-676 add. 41: poll hook then-return rejection is not orphaned', async () => {
	const messages = { onContent: () => thenReturnReject() }
	const manager = new PollManager(messages)
	assert.ok(manager)
	const unhandled = await collectUnhandled(() => {
		messages.onContent({ message: {}, parsed: { content: { extendedText: { text: 'halo' } } } })
	})
	assert.equal(unhandled, 0)
})

test('HB-676 add. 41: a native rejected refresh/hook stays handled (control)', async () => {
	const reconciler = new MentionReconciler({
		identity: new IdentityMap(),
		refreshGroupParticipants: () => Promise.reject(new Error('refresh failed'))
	})
	const messages = { onContent: () => Promise.reject(new Error('hook failed')) }
	const manager = new PollManager(messages)
	assert.ok(manager)
	const content = { extendedText: { text: 'Halo @111222333', mentions: [LID] } }
	const unhandled = await collectUnhandled(() => {
		reconciler.reconcile(content, GROUP)
		messages.onContent({ message: {}, parsed: { content: { extendedText: { text: 'halo' } } } })
	})
	assert.equal(unhandled, 0)
	reconciler.dispose()
})
