// fix325-coord14-send-surfaces.test.mjs — batch 3.0.25
// COORD14 items 395 (HB-1043 add. 27), 397 (HB-676 add. 143),
// 399 (HB-745 add. 1).
//
// 395: builder sendVia had no bound — a sender that never
// settles parked builder.send() forever.
// 397: the location-card partial error never carried
// mayStillDeliver, even when the card handoff timed out.
// 399: relayOutgoing silently dropped mentionReconciler /
// chatJid / mentionFormat, breaking generate↔relay parity.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing, relayOutgoing } from '../dist/esm/services/content.js'
import { ButtonBuilder } from '../dist/esm/services/message-builder.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import { sendLocationButtonCard } from '../dist/esm/services/relay-extras.js'

const PEER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const hasCode = (code) => (err) => err instanceof KernelError && err.code === code

/** Race a promise against a watchdog so a hung send fails the test instead of hanging it. */
const withWatchdog = async (promise, ms = 1500) => {
	let timer
	const watchdog = new Promise((resolve) => {
		timer = setTimeout(() => resolve('hung'), ms)
	})
	try {
		return await Promise.race([promise.then(() => 'resolved', (err) => err), watchdog])
	} finally {
		clearTimeout(timer)
	}
}

// ---- item 395 / HB-1043 addendum 27 ------------------------------------------

test('item 395: a builder sender that never settles meets the send bound', async () => {
	const hungSender = { send: () => new Promise(() => {}) }
	const builder = new ButtonBuilder(hungSender).setBody('hi').addReply('Ya', 'b1')
	const outcome = await withWatchdog(builder.send(PEER, { timeoutMs: 50 }))
	assert.notEqual(outcome, 'hung', 'builder.send() settles instead of parking forever')
	assert.ok(outcome instanceof KernelError && outcome.code === 'content/builder-sender-timeout', `got ${outcome}`)
	assert.equal(outcome.context?.mayStillDeliver, true, 'the timeout verdict warns the frame may still deliver')
	assert.equal(outcome.context?.timeoutMs, 50)
})

test('item 395: a malformed builder send timeout is refused before the sender runs', async () => {
	let calls = 0
	const sender = {
		send: async () => {
			calls += 1
			return 'ok'
		}
	}
	const builder = new ButtonBuilder(sender).setBody('hi').addReply('Ya', 'b1')
	await assert.rejects(builder.send(PEER, { timeoutMs: 0 }), hasCode('content/builder-invalid-input'))
	await assert.rejects(builder.send(PEER, { timeoutMs: 1.5 }), hasCode('content/builder-invalid-input'))
	assert.equal(calls, 0, 'nothing was sent under a refused bound')
})

test('item 395 control: a healthy builder sender still resolves', async () => {
	const sender = { send: async () => ({ id: 'X1' }) }
	const builder = new ButtonBuilder(sender).setBody('hi').addReply('Ya', 'b1')
	assert.deepEqual(await builder.send(PEER), { id: 'X1' })
	assert.deepEqual(await builder.send(PEER, { timeoutMs: 1000 }), { id: 'X1' })
})

// ---- item 397 / HB-676 addendum 143 ------------------------------------------

const LOCATION_SPEC = { latitude: -7.1, longitude: 112.7, name: 'Rumah' }

test('item 397: a timed-out card handoff marks the partial verdict mayStillDeliver', async () => {
	let calls = 0
	const sender = {
		send: async () => {
			calls += 1
			if (calls === 2) {
				return new Promise(() => {})
			}

			return { id: 'L1' }
		}
	}
	await assert.rejects(
		sendLocationButtonCard(sender, PEER, LOCATION_SPEC, { timeoutMs: 50 }),
		(err) =>
			err instanceof KernelError &&
			err.code === 'content/location-card-partial' &&
			err.context?.cause === 'service/sender-timeout' &&
			err.context?.mayStillDeliver === true &&
			err.context?.locationSent === true &&
			err.context?.locationMessageId === 'L1',
		'the partial verdict warns the card may already be in the chat'
	)
})

test('item 397 control: a definite card failure carries no mayStillDeliver mark', async () => {
	let calls = 0
	const sender = {
		send: async () => {
			calls += 1
			if (calls === 2) {
				throw new Error('definite card failure')
			}

			return { id: 'L1' }
		}
	}
	await assert.rejects(
		sendLocationButtonCard(sender, PEER, LOCATION_SPEC, { timeoutMs: 50 }),
		(err) =>
			err instanceof KernelError &&
			err.code === 'content/location-card-partial' &&
			err.context?.cause === 'service/sender-failed' &&
			err.context?.mayStillDeliver === undefined,
		'a definite failure is not dressed as a maybe-delivered timeout'
	)
})

// ---- item 399 / HB-745 addendum 1 --------------------------------------------

test('item 399: relayOutgoing forwards the mention options to the rebuild', () => {
	const calls = []
	const reconciler = {
		reconcile: (content, chatJid, format) => {
			calls.push({ chatJid, format })
			return { extendedText: { text: 'Halo @111222333', mentions: ['111222333@lid'] } }
		}
	}
	const original = buildOutgoing({ extendedText: { text: 'Halo @628333', mentions: ['628333@s.whatsapp.net'] } })
	const relayed = relayOutgoing(original.protoBytes, { mentionReconciler: reconciler, chatJid: GROUP, mentionFormat: 'lid' })
	assert.equal(calls.length, 1, 'the reconciler runs on the relay path exactly as on generate')
	assert.deepEqual(calls[0], { chatJid: GROUP, format: 'lid' }, 'chatJid and mentionFormat reach the reconciler')
	assert.deepEqual(parseMessageProto(relayed.protoBytes).content, { extendedText: { text: 'Halo @111222333', mentions: ['111222333@lid'] } }, 'the relayed bytes carry the reconciled mentions')
	assert.notDeepEqual(relayed.protoBytes, original.protoBytes, 'the relay no longer returns the unreconciled original bytes')
})

test('item 399 control: a relay without mention options keeps the mentions untouched', () => {
	const original = buildOutgoing({ extendedText: { text: 'Halo @628333', mentions: ['628333@s.whatsapp.net'] } })
	const relayed = relayOutgoing(original.protoBytes)
	assert.deepEqual(relayed.protoBytes, original.protoBytes, 'keep-by-default relay parity is unchanged')
})
