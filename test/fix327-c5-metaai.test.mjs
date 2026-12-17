// fix327-c5-metaai.test.mjs — batch 3.0.27 cluster
// C5-recv: HB-1004 add.335 (decrypt surface guards),
// HB-982 add.160 (candidate consumption budget),
// HB-1004 add.336 (response surface guards).

import assert from 'node:assert/strict'
import { test } from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import {
	decodeDecryptedMsmsgMessage,
	decryptMsmsgBotMessage,
	deriveBotMessageKey,
	encryptMsmsgBotMessage,
	extractBotMessageText,
	parseUnifiedResponseData,
	textFromUnifiedResponse
} from '../dist/esm/services/meta-ai.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'

const SECRET = new Uint8Array(32).fill(7)
const framed = (messageId = 'MSG1') =>
	encryptMsmsgBotMessage({
		plaintext: buildMessageProto({ text: 'bot says hi' }),
		secret: SECRET,
		iv: new Uint8Array(12).fill(3),
		messageId,
		targetJid: '628111@s.whatsapp.net'
	})

const isKernel = (code) => (error) => error instanceof KernelError && error.code === code

test('HB-1004 add.335: the msmsg decrypt surface never throws raw', () => {
	assert.throws(() => decryptMsmsgBotMessage(null), isKernel('meta-ai/invalid-input'))
	assert.throws(() => decryptMsmsgBotMessage(undefined), isKernel('meta-ai/invalid-input'))
	assert.throws(() => deriveBotMessageKey(SECRET, 42), isKernel('meta-ai/invalid-message-id'))
	const throwingEncrypted = { secret: SECRET }
	Object.defineProperty(throwingEncrypted, 'encrypted', {
		get() {
			throw new Error('encrypted getter boom')
		}
	})
	assert.throws(() => decryptMsmsgBotMessage(throwingEncrypted), isKernel('meta-ai/invalid-input'))
	const revokedSecret = Proxy.revocable(new Uint8Array(32), {})
	revokedSecret.revoke()
	assert.throws(() => deriveBotMessageKey(revokedSecret.proxy, 'MSG1'), isKernel('meta-ai/invalid-secret'))
	// Controls: the genuine round trip still opens.
	const opened = decryptMsmsgBotMessage({
		encrypted: framed(),
		secret: SECRET,
		messageIdCandidates: ['MSG1'],
		targetJidCandidates: ['628111@s.whatsapp.net']
	})
	assert.ok(opened.plaintext.length > 0)
	assert.equal(opened.messageId, 'MSG1')
})

test('HB-982 add.160: candidate consumption is budgeted and shape-checked', () => {
	let yields = 0
	const endless = {
		[Symbol.iterator]() {
			return {
				next() {
					yields += 1
					// The probe stops the iterator itself at
					// 50k so the pre-fix unbounded consumption
					// fails the budget assertion instead of
					// hanging the suite.
					return yields > 50_000 ? { value: undefined, done: true } : { value: 42, done: false }
				}
			}
		}
	}
	assert.throws(
		() => decryptMsmsgBotMessage({ encrypted: framed(), secret: SECRET, messageIdCandidates: endless }),
		(error) => error instanceof KernelError
	)
	assert.ok(yields <= 128, `candidate consumption must stop at a budget, consumed ${yields}`)
	assert.throws(
		() => decryptMsmsgBotMessage({ encrypted: framed(), secret: SECRET, messageIdCandidates: 42 }),
		isKernel('meta-ai/invalid-input')
	)
	const throwingIterator = {
		[Symbol.iterator]() {
			return {
				next() {
					throw new Error('iterator boom')
				}
			}
		}
	}
	assert.throws(
		() => decryptMsmsgBotMessage({ encrypted: framed(), secret: SECRET, messageIdCandidates: throwingIterator }),
		isKernel('meta-ai/invalid-input')
	)
	// A bare string is not a candidate list: it must not be
	// iterated per character into per-character salts.
	assert.throws(
		() => decryptMsmsgBotMessage({ encrypted: framed('b'), secret: SECRET, messageIdCandidates: 'abc' }),
		isKernel('meta-ai/invalid-input')
	)
	// Control: an ordinary candidate array still opens.
	const opened = decryptMsmsgBotMessage({
		encrypted: framed(),
		secret: SECRET,
		messageIdCandidates: ['nope', 'MSG1'],
		targetJidCandidates: ['628111@s.whatsapp.net']
	})
	assert.equal(opened.messageId, 'MSG1')
})

test('HB-1004 add.336: the meta-ai response surface never throws raw', () => {
	assert.throws(() => extractBotMessageText(null), isKernel('meta-ai/invalid-input'))
	const throwingContent = {}
	Object.defineProperty(throwingContent, 'content', {
		get() {
			throw new Error('content getter boom')
		}
	})
	assert.throws(() => extractBotMessageText(throwingContent), isKernel('meta-ai/invalid-input'))
	assert.throws(() => textFromUnifiedResponse(null), isKernel('meta-ai/invalid-input'))
	assert.throws(() => textFromUnifiedResponse({ text: 42 }), isKernel('meta-ai/invalid-input'))
	const revoked = Proxy.revocable({ type: 'text', text: 'hi' }, {})
	revoked.revoke()
	assert.deepEqual(parseUnifiedResponseData(revoked.proxy), { text: '', parts: [], urls: [] })
	const throwingType = { text: 'hi' }
	Object.defineProperty(throwingType, 'type', {
		get() {
			throw new Error('type getter boom')
		}
	})
	assert.equal(parseUnifiedResponseData(throwingType).text, 'hi')
	const revokedBytes = Proxy.revocable(new Uint8Array([1, 2]), {})
	revokedBytes.revoke()
	assert.throws(() => decodeDecryptedMsmsgMessage(revokedBytes.proxy), isKernel('meta-ai/invalid-plaintext'))
	// Controls.
	assert.equal(extractBotMessageText({ content: { text: 'hi' } }), 'hi')
	assert.equal(textFromUnifiedResponse({ text: 'yo', parts: [], urls: [] }), 'yo')
	assert.equal(parseUnifiedResponseData({ type: 'text', text: 'hi' }).text, 'hi')
})
