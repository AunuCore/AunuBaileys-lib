// fix324-send-shape-probes.test.mjs — HB-1004 addenda 243
// (shape probes) and 244 (instanceof probes), batch 3.0.24
// SEND: send-path entry points probed caller values with
// direct Array.isArray / instanceof / record reads, so a
// revoked proxy turned the probe itself into a raw TypeError
// instead of the structured refusal each surface promises.
// Every probe now runs through a guarded helper. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { decryptMessageEdit, isEncryptedMessageEdit } from '../dist/esm/services/message-edit.js'
import { sendReviewAndPay } from '../dist/esm/services/native-flow.js'
import { AudioNormalizer, normalizeAudioWith } from '../dist/esm/services/relay-extras.js'
import { buildRichMessage, parseRichEdit } from '../dist/esm/services/rich-message.js'
import { decryptWithRevealKey, encryptWithRevealKey, generateRevealKey, isScheduledNack419, scheduledErrorFromNack } from '../dist/esm/services/scheduled.js'

const revoked = (target = {}) => {
	const { proxy, revoke } = Proxy.revocable(target, {})
	revoke()
	return proxy
}
const revokedBytes = () => revoked(new Uint8Array([1, 2, 3]))

const expectCode = (fn, code, label) => {
	assert.throws(fn, (error) => error.code === code, label)
}
const expectRejectCode = async (promise, code, label) => {
	await assert.rejects(promise, (error) => error.code === code, label)
}

test('HB-1004 addendum 243: scheduled reveal probes answer structurally on revoked values', () => {
	const key = generateRevealKey()
	expectCode(() => encryptWithRevealKey(revokedBytes(), key), 'scheduled/invalid-input', 'revoked plaintext')
	expectCode(() => encryptWithRevealKey(new Uint8Array([1]), revokedBytes()), 'scheduled/reveal-key-invalid', 'revoked reveal key')
	expectCode(
		() => encryptWithRevealKey(new Uint8Array([1]), key, { iv: revokedBytes() }),
		'scheduled/reveal-iv-invalid',
		'revoked IV'
	)
	expectCode(() => decryptWithRevealKey(revokedBytes(), key), 'scheduled/reveal-decrypt-failed', 'revoked payload')
	// Control: a real round-trip still works.
	const sealed = encryptWithRevealKey(new Uint8Array([9, 8, 7]), key)
	assert.deepEqual([...decryptWithRevealKey(sealed, key)], [9, 8, 7])
})

test('HB-1004 addendum 243: scheduled nack probes answer structurally on revoked values', () => {
	assert.equal(isScheduledNack419(revoked()), false, 'a revoked error value is not a 419 nack')
	const nack = scheduledErrorFromNack(revoked())
	assert.equal(nack.code, 'scheduled/invalid-nack', 'a revoked nack node degrades to the invalid-nack error')
})

test('HB-1004 addendum 243: message-edit probes answer structurally on revoked values', () => {
	expectCode(() => decryptMessageEdit(revoked()), 'messages/message-edit-payload-missing', 'revoked input')
	expectCode(
		() => decryptMessageEdit({ messageSecret: revokedBytes(), message: {}, senderJid: '628111@s.whatsapp.net', editorJid: '628111@s.whatsapp.net' }),
		'messages/message-edit-secret-invalid',
		'revoked secret'
	)
	assert.equal(isEncryptedMessageEdit(revoked()), false, 'a revoked message is not an encrypted edit')
})

test('HB-1004 addendum 243: rich-message probes answer structurally on revoked values', () => {
	expectCode(() => buildRichMessage(revoked([])), 'content/rich-invalid-primitives', 'revoked primitives')
	expectCode(() => parseRichEdit(revokedBytes()), 'content/rich-edit-invalid', 'revoked edit bytes')
	// Control: a plain primitive still compiles.
	const built = buildRichMessage([{ kind: 'text', text: 'halo' }])
	assert.ok(built.protoBytes.length > 0, 'control: a text primitive compiles')
})

test('HB-1004 addendum 244: audio bytes probes answer structurally on revoked values', async () => {
	const normalizer = new AudioNormalizer(async ({ audio }) => audio)
	await expectRejectCode(normalizer.normalizeAudio(revokedBytes()), 'service/audio-normalize-invalid-audio', 'revoked audio input')
	// A revoked processor result dies at thenable adoption
	// and wraps as a processor failure; a plain non-bytes
	// result reaches the bytes probe and refuses there.
	// Both are structured — neither escapes raw.
	await expectRejectCode(
		normalizeAudioWith(async () => revokedBytes(), new Uint8Array([1, 2, 3])),
		'service/audio-normalize-processor-failed',
		'revoked processor result'
	)
	await expectRejectCode(
		normalizeAudioWith(async () => ({ not: 'bytes' }), new Uint8Array([1, 2, 3])),
		'service/audio-normalize-invalid-response',
		'non-bytes processor result'
	)
	// Control: real bytes normalize.
	const out = await normalizer.normalizeAudio(new Uint8Array([1, 2, 3]))
	assert.ok(out.audio.length > 0, 'control: plain bytes normalize')
})

test('HB-1004 addendum 243: review-and-pay probes answer structurally on revoked values', async () => {
	const sender = { send: async () => ({ id: 'x' }) }
	const input = {
		currency: 'IDR',
		referenceId: 'ref-1',
		type: 'physical',
		items: [{ name: 'item', amount: { value: 1000, offset: 100 } }],
		paymentSettings: { identifier: 'pay-1' }
	}
	// Amended batch 3.1.7 (suite koordinator): fix2435 judges
	// the builder input for definitive failure fields before
	// the record shape, and a revoked proxy reads definitive
	// there, so the verdict is now invalid-currency (the
	// params-record verdict), not invalid-input.
	await expectRejectCode(sendReviewAndPay(sender, '628111@s.whatsapp.net', revoked()), 'content/review-pay-invalid-currency', 'revoked input')
	await expectRejectCode(
		sendReviewAndPay(sender, '628111@s.whatsapp.net', { ...input, items: revoked([]) }),
		'content/review-pay-invalid-order',
		'revoked items'
	)
	// Control: the plain input sends.
	await sendReviewAndPay(sender, '628111@s.whatsapp.net', input)
})
