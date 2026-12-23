// fix316-b5-native.test.mjs — HB-1018 add. 11 + HB-1004 add. 57
// + HB-1024 regression tests (run-2575 facets, batch 3.0.16).
//
// Whitespace residue on the native-flow / rich / scheduled send
// surface: reference/identifier/target/button/row/rich-key/
// hscroll/action/scheduled ids passed length-only guards as ghost
// values. copyLegacyContext handed the caller's live quoted /
// forwardedNewsletter / groupStatus / spoiler objects to the
// converted card. The Record form of messageParamsJson always
// threw in the builder although the type promises it and the
// relay gate accepts it.

import assert from 'node:assert/strict'
import test from 'node:test'

import {
	buildReviewAndPayMessage,
	convertLegacyInteractive,
	prepareNativeFlowMessageForRelay,
	sendReviewAndPay
} from '../dist/esm/services/native-flow.js'
import { buildRichEdit, compileRichMessage } from '../dist/esm/services/rich-message.js'
import {
	buildScheduledMsgMetaNode,
	buildUnscheduleProtocolMessage,
	encodeScheduledMessage
} from '../dist/esm/services/scheduled.js'

const throwsCode = (fn, code) => assert.throws(fn, (err) => err.code === code, `expected ${code}`)
const golden = {
	currency: 'IDR',
	referenceId: 'ORDER-1',
	type: 'physical',
	items: [{ name: 'Kopi Susu', amount: { value: 25000, offset: 1000 } }],
	paymentSettings: [{ identifier: 'merchant-001' }],
	bodyText: 'pay now please'
}

// ---- HB-1018 addendum 11 -------------------------------------------------

test('A1 native-flow reference/identifier/button-name whitespace is rejected', () => {
	for (const bad of [' ', 'a b', ' ORDER-1']) {
		throwsCode(() => buildReviewAndPayMessage({ ...golden, referenceId: bad }), 'content/review-pay-missing-reference')
		throwsCode(
			() => buildReviewAndPayMessage({ ...golden, paymentSettings: [{ identifier: bad }] }),
			'content/review-pay-invalid-payment-settings'
		)
		throwsCode(
			() => prepareNativeFlowMessageForRelay({ buttons: [{ name: bad, buttonParamsJson: '{}' }] }),
			'content/native-flow-invalid-button'
		)
	}

	// Placeholder identifiers keep their own structured refusal.
	throwsCode(
		() => buildReviewAndPayMessage({ ...golden, paymentSettings: [{ identifier: 'placeholder' }] }),
		'content/review-pay-placeholder-identifier'
	)
	// Label/display text: whitespace-only is empty, internal
	// spaces stay legitimate (golden item name + body above).
	throwsCode(
		() => buildReviewAndPayMessage({ ...golden, items: [{ name: ' ', amount: { value: 25000, offset: 1000 } }] }),
		'content/review-pay-invalid-order'
	)
	throwsCode(() => buildReviewAndPayMessage({ ...golden, title: ' ' }), 'content/review-pay-invalid-input')
	assert.equal(buildReviewAndPayMessage(golden).payload.reference_id, 'ORDER-1')
})

test('A1 sendReviewAndPay whitespace target never reaches the sender', async () => {
	let sentTo = null
	const sentAck = { status: 'sent' } // fix1964: void ack contract; an object ack rides back, a primitive 'sent' is refused
	const sender = {
		send: async (jid) => {
			sentTo = jid
			return sentAck
		}
	}
	await assert.rejects(
		() => sendReviewAndPay(sender, ' @s.whatsapp.net', golden),
		(err) => err.code === 'content/native-flow-invalid-target'
	)
	assert.equal(sentTo, null)
	assert.equal(await sendReviewAndPay(sender, '6281281@s.whatsapp.net', golden), sentAck)
	assert.equal(sentTo, '6281281@s.whatsapp.net')
})

test('A2 legacy button/row ids and display text whitespace is rejected', () => {
	const buttons = (button) => () => convertLegacyInteractive({ buttons: { contentText: 'hi there', buttons: [button] } })
	throwsCode(buttons({ displayText: ' ', buttonId: 'y' }), 'content/legacy-interactive-invalid')
	throwsCode(buttons({ displayText: 'Yes', buttonId: ' ' }), 'content/legacy-interactive-invalid')
	throwsCode(buttons({ displayText: 'Yes', buttonId: 'a b' }), 'content/legacy-interactive-invalid')
	const list = (row) => () =>
		convertLegacyInteractive({ list: { title: 'Menu list', buttonText: 'open menu', sections: [{ rows: [row] }] } })
	throwsCode(list({ title: 'Row one', rowId: ' ' }), 'content/legacy-interactive-invalid')
	throwsCode(list({ title: 'Row one', rowId: 'a b' }), 'content/legacy-interactive-invalid')
	throwsCode(list({ title: ' ', rowId: 'r1' }), 'content/legacy-interactive-invalid')
	// Normal labels with internal spaces convert fine.
	const converted = buttons({ displayText: 'Yes please', buttonId: 'y' })()
	assert.match(converted.interactive.buttons[0].paramsJson, /Yes please/)
	assert.ok(list({ title: 'Row one', rowId: 'r1' })().interactive.buttons[0].paramsJson.includes('"r1"'))
})

test('A3 rich key/hscroll/action whitespace is rejected', () => {
	const text = [{ kind: 'text', text: 'hi there' }]
	throwsCode(() => buildRichEdit({ chat: ' ', id: 'ABC' }, text), 'content/rich-invalid-key')
	throwsCode(() => buildRichEdit({ chat: '6281281@s.whatsapp.net', id: 'a b' }, text), 'content/rich-invalid-key')
	throwsCode(
		() => buildRichEdit({ chat: '6281281@s.whatsapp.net', id: 'ABC', participant: ' ' }, text),
		'content/rich-invalid-key'
	)
	throwsCode(
		() => buildRichEdit({ chat: '6281281@s.whatsapp.net', id: 'ABC', participant: 'a b' }, text),
		'content/rich-invalid-key'
	)
	for (const bad of [' ', 'a b']) {
		throwsCode(
			() => compileRichMessage([...text, { kind: 'hscroll', items: [{ id: bad, title: 'My title' }] }]),
			'content/rich-invalid-primitive'
		)
		throwsCode(
			() => compileRichMessage([...text, { kind: 'footerAction', label: 'go now', actionId: bad }]),
			'content/rich-invalid-primitive'
		)
	}

	throwsCode(
		() => compileRichMessage([...text, { kind: 'footerAction', label: ' ', actionId: 'go' }]),
		'content/rich-invalid-primitive'
	)
	// Normal key + participant, hscroll and action compile fine.
	const edit = buildRichEdit({ chat: '1202@g.us', id: 'ABC', participant: '6281281@s.whatsapp.net' }, text)
	assert.equal(edit.key.participant, '6281281@s.whatsapp.net')
	assert.equal(compileRichMessage([...text, { kind: 'hscroll', items: [{ id: 'i1', title: 'My title' }] }]).deferred.length, 1)
	assert.equal(compileRichMessage([...text, { kind: 'footerAction', label: 'go now', actionId: 'go' }]).deferred.length, 1)
})

test('A4 scheduled id whitespace is rejected', () => {
	const key = new Uint8Array(32).fill(7)
	const now = 1700000000
	const encode = (id) => () =>
		encodeScheduledMessage(
			{ chatId: '6281281@s.whatsapp.net', content: { text: 'hi' }, sendAtSeconds: now + 3600, nowSeconds: now, id },
			key
		)
	for (const bad of ['', ' ', 'a b']) {
		throwsCode(encode(bad), 'scheduled/invalid-input')
	}

	throwsCode(() => buildScheduledMsgMetaNode({ id: 'a b', chatId: '6281281@s.whatsapp.net', sendAtSeconds: now }), 'scheduled/invalid-input')
	throwsCode(
		() => buildUnscheduleProtocolMessage({ chatId: '6281281@s.whatsapp.net', scheduledId: ' ' }),
		'scheduled/invalid-input'
	)
	assert.equal(encode('sched-1')().id, 'sched-1')
})

// ---- HB-1004 addendum 57 ---------------------------------------------------

test('B1 copyLegacyContext snapshots quoted/forwardedNewsletter/groupStatus/spoiler', () => {
	const quoted = { key: { id: 'Q1', chat: '6281281@s.whatsapp.net' }, text: 'orig' }
	const forwardedNewsletter = { newsletterJid: '120363@newsletter', serverMessageId: 5 }
	const groupStatus = { status: 'orig' }
	const spoiler = { enabled: true }
	const mentions = ['6281281@s.whatsapp.net']
	const converted = convertLegacyInteractive({
		buttons: {
			contentText: 'hi',
			buttons: [{ displayText: 'Yes', buttonId: 'y' }],
			mentions,
			quoted,
			forwardedNewsletter,
			groupStatus,
			spoiler
		}
	})
	assert.notEqual(converted.interactive.quoted, quoted)
	assert.notEqual(converted.interactive.forwardedNewsletter, forwardedNewsletter)
	assert.notEqual(converted.interactive.groupStatus, groupStatus)
	assert.notEqual(converted.interactive.spoiler, spoiler)
	quoted.text = 'HACKED'
	quoted.key.id = 'HACKED'
	forwardedNewsletter.serverMessageId = 99
	groupStatus.status = 'HACKED'
	spoiler.enabled = false
	mentions.push('6282282@s.whatsapp.net')
	assert.equal(converted.interactive.quoted.text, 'orig')
	assert.equal(converted.interactive.quoted.key.id, 'Q1')
	assert.equal(converted.interactive.forwardedNewsletter.serverMessageId, 5)
	assert.equal(converted.interactive.groupStatus.status, 'orig')
	assert.equal(converted.interactive.spoiler.enabled, true)
	// Control CB1: mentions were already copied.
	assert.equal(converted.interactive.mentions.length, 1)
})

// ---- HB-1024 -----------------------------------------------------------------

test('C1-C3 messageParamsJson Record builds and matches the relay form', () => {
	const built = buildReviewAndPayMessage({ ...golden, messageParamsJson: { flow_token: 'orig' } })
	assert.equal(built.content.interactive.messageParamsJson, '{"flow_token":"orig"}')
	assert.ok(built.protoBytes.length > 0)
	const relayed = prepareNativeFlowMessageForRelay({
		buttons: [{ name: 'quick_reply', buttonParamsJson: '{}' }],
		messageParamsJson: { flow_token: 'orig' }
	})
	assert.equal(built.content.interactive.messageParamsJson, relayed.messageParamsJson)
	// C3 control: the string form keeps working verbatim.
	const builtString = buildReviewAndPayMessage({ ...golden, messageParamsJson: '{"flow_token":"orig"}' })
	assert.equal(builtString.content.interactive.messageParamsJson, '{"flow_token":"orig"}')
})

test('C messageParamsJson Record keeps the relay cap and structured failures', () => {
	const circular = {}
	circular.self = circular
	throwsCode(
		() => buildReviewAndPayMessage({ ...golden, messageParamsJson: circular }),
		'content/native-flow-invalid-button-params'
	)
	throwsCode(
		() => buildReviewAndPayMessage({ ...golden, messageParamsJson: { blob: 'x'.repeat(70000) } }),
		'content/native-flow-params-too-large'
	)
	throwsCode(
		() => buildReviewAndPayMessage({ ...golden, messageParamsJson: { toJSON: () => undefined } }),
		'content/native-flow-invalid-button-params'
	)
	throwsCode(() => buildReviewAndPayMessage({ ...golden, messageParamsJson: 42 }), 'content/native-flow-invalid-message-params')
})
