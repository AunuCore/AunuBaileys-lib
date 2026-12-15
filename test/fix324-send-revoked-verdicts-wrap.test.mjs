// fix324-send-revoked-verdicts-wrap.test.mjs — batch 3.0.24
// SEND regressions: HB-1004 addendum 246 (a revoked
// function still answers typeof 'function', so usability
// verdicts blessed it and the first call threw raw) and
// HB-676 addendum 108 (sender handoffs in the builder and
// review-and-pay surfaces let raw sender failures escape
// uncoded). Verdicts now probe liveness, and both handoffs
// wrap failures structurally. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { AIRichBuilder } from '../dist/esm/services/message-builder.js'
import { sendReviewAndPay } from '../dist/esm/services/native-flow.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'

const PEER = '628111@s.whatsapp.net'
const revoked = (target = {}) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}
const revokedFunction = () => revoked(() => 'x')

const reviewPayInput = {
	currency: 'IDR',
	referenceId: 'ref-1',
	type: 'physical',
	items: [{ name: 'item', amount: { value: 1000, offset: 100 } }],
	paymentSettings: { identifier: 'pay-1' }
}

test('HB-1004 addendum 246: revoked queue options refuse at construction, never raw at first send', async () => {
	for (const options of [
		{ canonicalizeChatId: revokedFunction() },
		{ now: revokedFunction() },
		{ sleep: revokedFunction() }
	]) {
		assert.throws(
			() => new SendQueue(async () => 'ok', options),
			(error) => error.code === 'runtime/send-queue-invalid-options'
		)
	}
	assert.throws(
		() => new SendQueue(revokedFunction()),
		(error) => error.code === 'runtime/send-queue-invalid-options'
	)
	// Control: live options construct and send.
	const queue = new SendQueue(async () => 'ok', { canonicalizeChatId: (chatId) => chatId })
	assert.equal(await queue.send(PEER, { text: 'halo' }), 'ok')
	queue.dispose()
})

test('HB-1004 addendum 246: a revoked builder sender refuses structurally', async () => {
	await assert.rejects(
		new AIRichBuilder({ send: revokedFunction() }).addText('halo').send(PEER),
		(error) => error.code === 'content/builder-invalid-sender'
	)
	await assert.rejects(
		sendReviewAndPay({ send: revokedFunction() }, PEER, reviewPayInput),
		(error) => error.code === 'content/native-flow-no-sender'
	)
})

test('HB-676 addendum 108: raw sender failures wrap structurally at both handoffs', async () => {
	const rawSender = {
		send: async () => {
			throw new Error('transport exploded')
		}
	}
	await assert.rejects(
		new AIRichBuilder(rawSender).addText('halo').send(PEER),
		(error) => error.code === 'content/builder-sender-failed'
	)
	await assert.rejects(
		sendReviewAndPay(rawSender, PEER, reviewPayInput),
		(error) => error.code === 'content/native-flow-sender-failed'
	)
})

test('HB-676 addendum 108: a sender rejecting with a hostile value still wraps', async () => {
	const hostileSender = {
		send: async () => {
			throw revoked()
		}
	}
	await assert.rejects(
		new AIRichBuilder(hostileSender).addText('halo').send(PEER),
		(error) => error.code === 'content/builder-sender-failed'
	)
	await assert.rejects(
		sendReviewAndPay(hostileSender, PEER, reviewPayInput),
		(error) => error.code === 'content/native-flow-sender-failed'
	)
})

test('HB-676 addendum 108: a structured sender failure keeps its own code', async () => {
	const structuredSender = {
		send: async () => {
			throw new KernelError('messages/no-session', 'no session stands for this peer')
		}
	}
	await assert.rejects(
		new AIRichBuilder(structuredSender).addText('halo').send(PEER),
		(error) => error.code === 'messages/no-session'
	)
	await assert.rejects(
		sendReviewAndPay(structuredSender, PEER, reviewPayInput),
		(error) => error.code === 'messages/no-session'
	)
	// Control: a working sender resolves.
	const okSender = { send: async () => ({ id: 'ok' }) }
	assert.deepEqual(await sendReviewAndPay(okSender, PEER, reviewPayInput), { id: 'ok' })
})
