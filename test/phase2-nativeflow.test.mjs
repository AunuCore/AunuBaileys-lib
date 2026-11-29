// Fase 2 — worker NATIVE FLOW + LINK PREVIEW: D-1481-I (review_and_pay
// builder), D-1483-B (native-flow relay validator + review_and_pay
// arithmetic), D-1481-J (link preview videoEndCard + buildSocialPreview).
//
// Invariant D: catalog entry + golden vectors live in
// spec/catalog-fragments/p2-nativeflow.md BEFORE this implementation;
// the builder compiles ONLY into the catalog interactive / extended
// shapes through the shared encoder, and generate + relay share one
// validation path. videoEndCard is PARTIAL by design: its wire shape
// is recorded nowhere, so it surfaces in `deferred`, never encoded.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { parseMessageProto } from '../dist/esm/services/message-proto.js'
import {
	MAX_NATIVE_FLOW_PARAMS_BYTES,
	buildReviewAndPayMessage,
	prepareNativeFlowMessageForRelay,
	sendReviewAndPay,
	validateReviewAndPayParams
} from '../dist/esm/services/native-flow.js'
import { buildSocialPreview } from '../dist/esm/services/link-preview.js'

const hex = (bytes) => Buffer.from(bytes).toString('hex')
const fragmentText = readFileSync(new URL('../spec/catalog-fragments/p2-nativeflow.md', import.meta.url), 'utf8')
const fragmentHexFor = (name) => {
	const match = new RegExp(`"name": "${name}",\\s*"shape": "[^"]*",\\s*"bytes": "([0-9a-f]+)"`).exec(fragmentText)
	assert.ok(match, `fragment carries a real hex vector named ${name}`)
	return match[1]
}

const structured = (fn, codePart) => {
	let caught
	try {
		fn()
	} catch (error) {
		caught = error
	}

	assert.ok(caught instanceof KernelError, `expected a KernelError, got ${caught}`)
	assert.ok(!(caught instanceof TypeError), 'must not be a raw TypeError')
	if (codePart !== undefined) {
		assert.ok(caught.code.includes(codePart), `code must include ${codePart}, got ${caught.code}`)
	}

	return caught
}

const structuredAsync = async (promise, codePart) => {
	let caught
	try {
		await promise
	} catch (error) {
		caught = error
	}

	assert.ok(caught instanceof KernelError, `expected a KernelError, got ${caught}`)
	if (codePart !== undefined) {
		assert.ok(caught.code.includes(codePart), `code must include ${codePart}, got ${caught.code}`)
	}

	return caught
}

const goldenInput = {
	currency: 'IDR',
	referenceId: 'ORDER-2026-001',
	type: 'physical',
	items: [
		{ name: 'Kopi Bubuk', amount: { value: 25000, offset: 1000 } },
		{ name: 'Gula Aren', amount: { value: 15000, offset: 1000 } }
	],
	taxAmount: { value: 4000, offset: 1000 },
	shippingAmount: { value: 10000, offset: 1000 },
	discountAmount: { value: 5000, offset: 1000 },
	paymentSettings: [{ identifier: 'merchant-001' }],
	bodyText: 'Review your order and pay.'
}

// ---- D-1481-I: builder -------------------------------------------------------------

test('nativeflow I: builder computes subtotal/total with the recorded arithmetic and matches the golden vector', () => {
	const built = buildReviewAndPayMessage(goldenInput)
	assert.equal(built.payload.order.subtotal.value, 40000)
	assert.equal(built.payload.order.total_amount.value, 49000)
	assert.equal(built.payload.currency, 'IDR')
	assert.deepEqual(built.content.interactive.buttons, [{ name: 'review_and_pay', paramsJson: built.paramsJson }])
	assert.equal(built.content.interactive.messageParamsJson, '{}')
	assert.equal(hex(built.protoBytes), fragmentHexFor('review-and-pay-basic'))
	assert.deepEqual(parseMessageProto(built.protoBytes).content, built.content)
})

test('nativeflow I: builder defaults optional amounts to zero and normalizes currency case', () => {
	const built = buildReviewAndPayMessage({
		currency: 'idr',
		referenceId: 'ORDER-2',
		type: 'digital-goods',
		items: [{ amount: { value: 7000, offset: 100 } }],
		paymentSettings: { identifier: 'merchant-001' }
	})
	assert.equal(built.payload.currency, 'IDR')
	assert.equal(built.payload.order.tax_amount.value, 0)
	assert.equal(built.payload.order.total_amount.value, 7000)
	assert.deepEqual(built.payload.payment_settings, [{ identifier: 'merchant-001' }])
})

test('nativeflow I: builder rejects malformed input structurally (no raw throws, no silent coercion)', () => {
	structured(() => buildReviewAndPayMessage({ ...goldenInput, currency: 'ID' }), 'review-pay-invalid-currency')
	structured(() => buildReviewAndPayMessage({ ...goldenInput, currency: 'IDR1' }), 'review-pay-invalid-currency')
	structured(() => buildReviewAndPayMessage({ ...goldenInput, referenceId: '' }), 'review-pay-missing-reference')
	structured(() => buildReviewAndPayMessage({ ...goldenInput, type: 'service' }), 'review-pay-invalid-type')
	structured(() => buildReviewAndPayMessage({ ...goldenInput, items: [] }), 'review-pay-invalid-order')
	structured(
		() => buildReviewAndPayMessage({ ...goldenInput, items: [{ amount: { value: 1.5, offset: 1000 } }] }),
		'review-pay-invalid-amount'
	)
	structured(
		() =>
			buildReviewAndPayMessage({
				...goldenInput,
				items: [
					{ amount: { value: 100, offset: 1000 } },
					{ amount: { value: 100, offset: 100 } }
				]
			}),
		'review-pay-offset-mismatch'
	)
	structured(() => buildReviewAndPayMessage({ ...goldenInput, paymentSettings: [{ identifier: 'placeholder' }] }), 'review-pay-placeholder-identifier')
	structured(() => buildReviewAndPayMessage({ ...goldenInput, paymentSettings: [] }), 'review-pay-invalid-payment-settings')
	structured(() => buildReviewAndPayMessage('bukan-objek'), 'review-pay-invalid-input')
})

test('nativeflow I: sendReviewAndPay delivers the built content through the sender port; UI-only surface', async () => {
	const calls = []
	const sender = {
		send: async (jid, content) => {
			calls.push({ jid, content })
			return { id: 'SENT-9' }
		}
	}

	const result = await sendReviewAndPay(sender, '628111@s.whatsapp.net', goldenInput)
	assert.deepEqual(result, { id: 'SENT-9' })
	assert.equal(calls.length, 1)
	assert.equal(calls[0].jid, '628111@s.whatsapp.net')
	assert.deepEqual(calls[0].content, buildReviewAndPayMessage(goldenInput).content)
	await structuredAsync(sendReviewAndPay(null, '628111@s.whatsapp.net', goldenInput), 'native-flow-no-sender')
	await structuredAsync(sendReviewAndPay(sender, 'bukan-jid', goldenInput), 'native-flow-invalid-target')
})

// ---- D-1483-B: relay validator, generic rules ---------------------------------------

const wireFlow = (overrides = {}) => ({
	nativeFlowMessage: {
		buttons: [{ name: 'cta', buttonParamsJson: '{"id":"ping"}' }],
		...overrides
	}
})

test('nativeflow B: validator applies the recorded defaults (messageParamsJson {}, messageVersion 1)', () => {
	const validated = prepareNativeFlowMessageForRelay(wireFlow())
	assert.equal(validated.messageParamsJson, '{}')
	assert.deepEqual(validated.messageParams, {})
	assert.equal(validated.messageVersion, 1)
	assert.deepEqual(validated.wrappers, [])
	assert.equal(validated.reviewAndPay, undefined)
	assert.deepEqual(validated.buttons, [{ name: 'cta', buttonParamsJson: '{"id":"ping"}', params: { id: 'ping' } }])
})

test('nativeflow B: validator unwraps ephemeral / viewOnce / documentWithCaption wrappers', () => {
	const wrapped = {
		ephemeralMessage: {
			message: {
				viewOnceMessageV2: {
					message: {
						documentWithCaptionMessage: { message: wireFlow({ messageVersion: 3, messageParamsJson: '{"a":1}' }) }
					}
				}
			}
		}
	}
	const validated = prepareNativeFlowMessageForRelay(wrapped)
	assert.deepEqual(validated.wrappers, ['ephemeralMessage', 'viewOnceMessageV2', 'documentWithCaptionMessage'])
	assert.equal(validated.messageVersion, 3)
	assert.deepEqual(validated.messageParams, { a: 1 })
})

test('nativeflow B: circular wrapper chains and missing flows are structured rejections', () => {
	const circular = { ephemeralMessage: { message: {} } }
	circular.ephemeralMessage.message = circular
	structured(() => prepareNativeFlowMessageForRelay(circular), 'native-flow-wrapper-cycle')
	structured(() => prepareNativeFlowMessageForRelay({ conversation: 'halo' }), 'native-flow-not-found')
	structured(() => prepareNativeFlowMessageForRelay('bukan-objek'), 'native-flow-not-found')
	structured(() => prepareNativeFlowMessageForRelay(null), 'native-flow-not-found')
})

test('nativeflow B: buttons must be non-empty; per-button name and params rules hold', () => {
	structured(() => prepareNativeFlowMessageForRelay(wireFlow({ buttons: [] })), 'native-flow-buttons-empty')
	structured(() => prepareNativeFlowMessageForRelay(wireFlow({ buttons: 'bukan-larik' })), 'native-flow-buttons-empty')
	structured(
		() => prepareNativeFlowMessageForRelay(wireFlow({ buttons: [{ buttonParamsJson: '{}' }] })),
		'native-flow-invalid-button'
	)
	structured(
		() => prepareNativeFlowMessageForRelay(wireFlow({ buttons: [{ name: 'cta' }] })),
		'native-flow-invalid-button-params'
	)
	structured(
		() => prepareNativeFlowMessageForRelay(wireFlow({ buttons: [{ name: 'cta', buttonParamsJson: '{rusak' }] })),
		'native-flow-invalid-button-params'
	)
	structured(
		() => prepareNativeFlowMessageForRelay(wireFlow({ buttons: [{ name: 'cta', buttonParamsJson: '[1,2]' }] })),
		'native-flow-invalid-button-params'
	)
	structured(
		() => prepareNativeFlowMessageForRelay(wireFlow({ buttons: [{ name: 'cta', buttonParamsJson: '"teks"' }] })),
		'native-flow-invalid-button-params'
	)
	structured(() => prepareNativeFlowMessageForRelay(wireFlow({ messageParamsJson: '{rusak' })), 'native-flow-invalid-message-params')
	structured(() => prepareNativeFlowMessageForRelay(wireFlow({ messageVersion: 0 })), 'native-flow-invalid-version')
	structured(() => prepareNativeFlowMessageForRelay(wireFlow({ messageVersion: 1.5 })), 'native-flow-invalid-version')
})

test('nativeflow B: object buttonParamsJson is accepted and serialized; the 64 KB guard applies to both forms', () => {
	assert.equal(MAX_NATIVE_FLOW_PARAMS_BYTES, 65536)
	const asObject = prepareNativeFlowMessageForRelay(wireFlow({ buttons: [{ name: 'cta', buttonParamsJson: { id: 'ping' } }] }))
	assert.equal(asObject.buttons[0].buttonParamsJson, '{"id":"ping"}')
	const bigString = `{"pad":"${'x'.repeat(MAX_NATIVE_FLOW_PARAMS_BYTES)}"}`
	structured(
		() => prepareNativeFlowMessageForRelay(wireFlow({ buttons: [{ name: 'cta', buttonParamsJson: bigString }] })),
		'native-flow-params-too-large'
	)
	structured(
		() => prepareNativeFlowMessageForRelay(wireFlow({ buttons: [{ name: 'cta', buttonParamsJson: { pad: 'x'.repeat(MAX_NATIVE_FLOW_PARAMS_BYTES) } }] })),
		'native-flow-params-too-large'
	)
})

test('nativeflow B: the v3 parsed interactive content form is validated through the same gate', () => {
	const built = buildReviewAndPayMessage(goldenInput)
	const validated = prepareNativeFlowMessageForRelay({ content: built.content })
	assert.equal(validated.buttons.length, 1)
	assert.equal(validated.buttons[0].name, 'review_and_pay')
	assert.equal(validated.reviewAndPay.order.total_amount.value, 49000)
	const parsed = parseMessageProto(built.protoBytes)
	const fromWire = prepareNativeFlowMessageForRelay(parsed)
	assert.equal(fromWire.reviewAndPay.reference_id, 'ORDER-2026-001')
})

// ---- D-1483-B: review_and_pay arithmetic ------------------------------------------------

const rapFlow = (params) => ({
	nativeFlowMessage: { buttons: [{ name: 'review_and_pay', buttonParamsJson: JSON.stringify(params) }] }
})

const validParams = () => JSON.parse(buildReviewAndPayMessage(goldenInput).paramsJson)

test('nativeflow B: a valid review_and_pay flow passes with its normalized payload', () => {
	const validated = prepareNativeFlowMessageForRelay(rapFlow(validParams()))
	assert.equal(validated.reviewAndPay.currency, 'IDR')
	assert.equal(validated.reviewAndPay.reference_id, 'ORDER-2026-001')
	assert.equal(validated.reviewAndPay.order.items.length, 2)
	assert.deepEqual(validated.reviewAndPay.payment_settings, [{ identifier: 'merchant-001' }])
})

test('nativeflow B: review_and_pay must be the sole button', () => {
	const flow = {
		nativeFlowMessage: {
			buttons: [
				{ name: 'review_and_pay', buttonParamsJson: JSON.stringify(validParams()) },
				{ name: 'cta', buttonParamsJson: '{"id":"x"}' }
			]
		}
	}
	structured(() => prepareNativeFlowMessageForRelay(flow), 'review-pay-not-sole-button')
})

test('nativeflow B: subtotal and total mismatches are rejected with BigInt arithmetic', () => {
	const badSubtotal = validParams()
	badSubtotal.order.subtotal.value = 40001
	structured(() => prepareNativeFlowMessageForRelay(rapFlow(badSubtotal)), 'review-pay-subtotal-mismatch')
	const badTotal = validParams()
	badTotal.order.total_amount.value = 49001
	structured(() => prepareNativeFlowMessageForRelay(rapFlow(badTotal)), 'review-pay-total-mismatch')
	// Large safe-integer amounts: 4503599627370495 * 2 = 9007199254740990 exactly.
	const big = validateReviewAndPayParams({
		currency: 'IDR',
		reference_id: 'BIG-1',
		type: 'digital-goods',
		order: {
			items: [
				{ amount: { value: 4503599627370495, offset: 1000 } },
				{ amount: { value: 4503599627370495, offset: 1000 } }
			],
			subtotal: { value: 9007199254740990, offset: 1000 },
			total_amount: { value: 9007199254740990, offset: 1000 }
		},
		payment_settings: [{ identifier: 'merchant-001' }]
	})
	assert.equal(big.order.total_amount.value, 9007199254740990)
})

test('nativeflow B: every recorded review_and_pay field rule is enforced', () => {
	const withPatch = (patch) => {
		const params = validParams()
		patch(params)
		return rapFlow(params)
	}

	structured(() => prepareNativeFlowMessageForRelay(withPatch((p) => (p.currency = 'ID'))), 'review-pay-invalid-currency')
	structured(() => prepareNativeFlowMessageForRelay(withPatch((p) => delete p.reference_id)), 'review-pay-missing-reference')
	structured(() => prepareNativeFlowMessageForRelay(withPatch((p) => (p.type = 'service'))), 'review-pay-invalid-type')
	structured(() => prepareNativeFlowMessageForRelay(withPatch((p) => (p.order.items = []))), 'review-pay-invalid-order')
	structured(
		() => prepareNativeFlowMessageForRelay(withPatch((p) => (p.order.items[0].amount.value = 25000.5))),
		'review-pay-invalid-amount'
	)
	structured(
		() => prepareNativeFlowMessageForRelay(withPatch((p) => (p.order.items[1].amount.offset = 100))),
		'review-pay-offset-mismatch'
	)
	structured(() => prepareNativeFlowMessageForRelay(withPatch((p) => delete p.order.total_amount)), 'review-pay-invalid-order')
	structured(() => prepareNativeFlowMessageForRelay(withPatch((p) => delete p.payment_settings)), 'review-pay-invalid-payment-settings')
	structured(
		() => prepareNativeFlowMessageForRelay(withPatch((p) => (p.payment_settings = [{ identifier: 'your-identifier' }]))),
		'review-pay-placeholder-identifier'
	)
	structured(
		() => prepareNativeFlowMessageForRelay(withPatch((p) => (p.payment_settings = [{ identifier: 'PLACEHOLDER-9' }]))),
		'review-pay-placeholder-identifier'
	)
})

// ---- D-1481-J: link preview -----------------------------------------------------------------

test('nativeflow J: buildSocialPreview maps the recorded preview fields and matches the golden vector', () => {
	const built = buildSocialPreview({
		text: 'Lihat ini https://example.com/produk',
		url: 'https://example.com/produk',
		title: 'Produk Contoh',
		description: 'Deskripsi produk contoh.'
	})
	assert.deepEqual(built.content, {
		extendedText: {
			text: 'Lihat ini https://example.com/produk',
			matchedText: 'https://example.com/produk',
			title: 'Produk Contoh',
			description: 'Deskripsi produk contoh.'
		}
	})
	assert.deepEqual(built.deferred, [])
	assert.equal(hex(built.protoBytes), fragmentHexFor('social-preview-basic'))
	assert.deepEqual(parseMessageProto(built.protoBytes).content, built.content)
})

test('nativeflow J: videoEndCard is PARTIAL — validated for presence, reported deferred, never encoded', () => {
	const withCard = buildSocialPreview({
		text: 'Tonton https://example.com/video',
		url: 'https://example.com/video',
		videoEndCard: { anything: 'recorded-by-name-only' }
	})
	assert.equal(withCard.deferred.length, 1)
	assert.equal(withCard.deferred[0].kind, 'videoEndCard')
	assert.ok(withCard.deferred[0].reason.includes('no wire field'))
	const withoutCard = buildSocialPreview({ text: 'Tonton https://example.com/video', url: 'https://example.com/video' })
	assert.equal(hex(withCard.protoBytes), hex(withoutCard.protoBytes), 'the deferred facet must not change the encoded bytes')
})

test('nativeflow J: malformed preview input fails structured', () => {
	structured(() => buildSocialPreview({ text: '', url: 'https://example.com' }), 'social-preview-invalid-input')
	structured(() => buildSocialPreview({ text: 'Halo', url: 'bukan-url' }), 'social-preview-invalid-input')
	structured(() => buildSocialPreview({ text: 'Halo', url: 'ftp://example.com/x' }), 'social-preview-invalid-input')
	structured(() => buildSocialPreview({ text: 'Halo', url: 'https://example.com', jpegThumbnail: 'bukan-bytes' }), 'social-preview-invalid-input')
	structured(() => buildSocialPreview('bukan-objek'), 'social-preview-invalid-input')
})
