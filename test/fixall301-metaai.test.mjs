// Fix-All 3.0.1 regression tests for D-1457-A: bot msmsg decryption
// (HKDF + AES-GCM, key info 'Bot Message') and the 'messages.meta-ai'
// event wiring in the messages service. Fully offline: fixtures are
// encrypted in-test with the module's own encrypt helper (the reverse
// direction over the same primitives), and the service test drives a
// stub signal provider through a fake port, following the pattern of
// test/fixall301-messages.test.mjs.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError, SignalError } from '../dist/esm/kernel/errors.js'
import {
	decryptMsmsgBotMessage,
	decodeDecryptedMsmsgMessage,
	encryptMsmsgBotMessage,
	parseMsmsgBotMessage,
	parseUnifiedResponseData,
	textFromUnifiedResponse
} from '../dist/esm/services/meta-ai.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME_JID = '628111@s.whatsapp.net'
const BOT_JID = '628999@s.whatsapp.net'
const SECRET = new Uint8Array(32).fill(7)
const WRONG_SECRET = new Uint8Array(32).fill(9)
const IV = new Uint8Array(12).fill(3)
const instantSleep = async () => {}

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i++) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

test('msmsg round-trip: decrypt returns the exact plaintext that was encrypted', () => {
	const plaintext = buildMessageProto({ text: 'halo dari bot' })
	const encrypted = encryptMsmsgBotMessage({
		plaintext,
		secret: SECRET,
		iv: IV,
		messageId: 'MSG-1',
		targetJid: ME_JID
	})
	const result = decryptMsmsgBotMessage({
		encrypted,
		secret: SECRET,
		messageIdCandidates: ['OTHER-ID', 'MSG-1'],
		targetJidCandidates: [ME_JID]
	})
	assert.deepEqual(new Uint8Array(result.plaintext), new Uint8Array(plaintext))
	assert.equal(result.messageId, 'MSG-1')
	assert.equal(result.targetJid, ME_JID)
})

test('msmsg pipeline: decrypted proto decodes and its JSON body parses as a unified response', () => {
	const unified = {
		response: {
			parts: [
				{ type: 'text', text: 'Jawaban pertama. ' },
				{ type: 'text', text: 'Jawaban kedua.' },
				{ type: 'link', url: 'https://example.test/sumber' }
			]
		}
	}
	const plaintext = buildMessageProto({ text: JSON.stringify(unified) })
	const encrypted = encryptMsmsgBotMessage({ plaintext, secret: SECRET, iv: IV, messageId: 'MSG-2', targetJid: ME_JID })
	const outcome = parseMsmsgBotMessage({
		encrypted,
		secret: SECRET,
		messageIdCandidates: ['MSG-2'],
		targetJidCandidates: [ME_JID]
	})
	assert.equal(outcome.text, 'Jawaban pertama. Jawaban kedua.')
	assert.deepEqual(outcome.response.urls, ['https://example.test/sumber'])
	assert.equal(textFromUnifiedResponse(outcome.response), outcome.text)
})

test('msmsg pipeline: a plain-text bot proto surfaces its text as the unified response text', () => {
	const outcome = parseMsmsgBotMessage({
		encrypted: encryptMsmsgBotMessage({
			plaintext: buildMessageProto({ text: 'teks biasa' }),
			secret: SECRET,
			iv: IV,
			messageId: 'MSG-3',
			targetJid: ME_JID
		}),
		secret: SECRET,
		messageIdCandidates: ['MSG-3'],
		targetJidCandidates: [ME_JID]
	})
	assert.equal(outcome.text, 'teks biasa')
})

test('msmsg decrypt with the wrong secret fails with a stable structured code, not a raw throw', () => {
	const encrypted = encryptMsmsgBotMessage({
		plaintext: buildMessageProto({ text: 'rahasia' }),
		secret: SECRET,
		iv: IV,
		messageId: 'MSG-4',
		targetJid: ME_JID
	})
	assert.throws(
		() =>
			decryptMsmsgBotMessage({
				encrypted,
				secret: WRONG_SECRET,
				messageIdCandidates: ['MSG-4'],
				targetJidCandidates: [ME_JID]
			}),
		(err) => err instanceof KernelError && err.code === 'meta-ai/decrypt-failed'
	)
})

test('msmsg decrypt rejects malformed key material and short payloads with structured codes', () => {
	assert.throws(
		() => decryptMsmsgBotMessage({ encrypted: new Uint8Array(64), secret: new Uint8Array(16) }),
		(err) => err instanceof KernelError && err.code === 'meta-ai/invalid-secret'
	)
	assert.throws(
		() => decryptMsmsgBotMessage({ encrypted: new Uint8Array(10), secret: SECRET }),
		(err) => err instanceof KernelError && err.code === 'meta-ai/payload-too-short'
	)
})

test('decode of non-proto plaintext fails with a structured code', () => {
	assert.throws(
		() => decodeDecryptedMsmsgMessage(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0x01])),
		(err) => err instanceof KernelError
	)
})

test('parseUnifiedResponseData is guarded: non-object shapes yield bounded structured output', () => {
	assert.equal(parseUnifiedResponseData(undefined).text, '')
	assert.equal(parseUnifiedResponseData(42).text, '')
	assert.equal(parseUnifiedResponseData('langsung').text, 'langsung')
	const nested = parseUnifiedResponseData({ message: { text: 'dalam' }, extra: [{ text: 'lagi' }] })
	assert.equal(nested.text, 'dalam lagi')
})

class FakePort {
	constructor() {
		this.signal = {
			decryptFromPeer: async () => {
				throw new SignalError('unexpected', 'the msmsg path must not reach the signal provider')
			},
			decryptFromGroup: async () => {
				throw new SignalError('unexpected', 'the msmsg path must not reach the signal provider')
			},
			// HB-789 addendum 2: the service constructor requires the
			// send-side surface to exist; the msmsg path never calls it.
			encryptForPeer: async () => {
				throw new SignalError('unexpected', 'the msmsg path must not reach the signal provider')
			},
			encryptForGroup: async () => {
				throw new SignalError('unexpected', 'the msmsg path must not reach the signal provider')
			},
			createGroupSession: async () => {
				throw new SignalError('unexpected', 'the msmsg path must not reach the signal provider')
			},
			processPeerBundle: async () => {
				throw new SignalError('unexpected', 'the msmsg path must not reach the signal provider')
			},
			// HB-789 add. 3: the constructor now requires the full
			// receive surface too; complete the stub (unused here).
			async processGroupDistribution() {},
			async resetPeer() {},
			async ownPreKeyBundle() {
				const pub = (fill) => {
					const out = new Uint8Array(33)
					out[0] = 5
					out.fill(fill, 1)
					return out
				}

				return {
					signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
					preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
				}
			},
			async identityKeyPair() {
				const out = new Uint8Array(33)
				out[0] = 5
				out.fill(12, 1)
				return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
			},
			async registrationId() {
				return 4242
			}
		}
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async query() {
		throw new Error('query is not used by these tests')
	}

	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}

		set.add(handler)
		return () => set.delete(handler)
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: ME_JID } }
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}
}

test("messages service: an incoming msmsg node is decrypted and emitted as 'messages.meta-ai'", async () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const seen = []
	bus.on('messages.meta-ai', (payload) => {
		seen.push(payload)
	})
	const service = new MessagesService(port, bus, {
		sleep: instantSleep,
		botMessageSecret: () => SECRET
	})
	service.start()
	try {
		const encrypted = encryptMsmsgBotMessage({
			plaintext: buildMessageProto({ text: 'halo dari bot' }),
			secret: SECRET,
			iv: IV,
			messageId: 'BOTMSG-1',
			targetJid: ME_JID
		})
		port.inject({
			tag: 'message',
			attrs: { from: BOT_JID, id: 'BOTMSG-1' },
			content: [{ tag: 'msmsg', attrs: {}, content: encrypted }]
		})
		await waitFor(() => seen.length === 1, 'messages.meta-ai event')
		const payload = seen[0]?.payload ?? seen[0]
		assert.equal(payload.text, 'halo dari bot')
		assert.equal(payload.id, 'BOTMSG-1')
		assert.equal(payload.chatId, BOT_JID)
	} finally {
		service.dispose()
	}
})

test('messages service: an msmsg node with a wrong secret surfaces a structured decrypt-failure and no meta-ai event', async () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const metaAi = []
	const failures = []
	bus.on('messages.meta-ai', (payload) => {
		metaAi.push(payload)
	})
	bus.on('messages.decrypt-failure', (payload) => {
		failures.push(payload)
	})
	const service = new MessagesService(port, bus, {
		sleep: instantSleep,
		botMessageSecret: () => WRONG_SECRET
	})
	service.start()
	try {
		const encrypted = encryptMsmsgBotMessage({
			plaintext: buildMessageProto({ text: 'halo dari bot' }),
			secret: SECRET,
			iv: IV,
			messageId: 'BOTMSG-2',
			targetJid: ME_JID
		})
		port.inject({
			tag: 'message',
			attrs: { from: BOT_JID, id: 'BOTMSG-2' },
			content: [{ tag: 'msmsg', attrs: {}, content: encrypted }]
		})
		await waitFor(() => failures.length === 1, 'messages.decrypt-failure event')
		assert.equal(failures[0].code, 'meta-ai/decrypt-failed')
		assert.equal(metaAi.length, 0)
	} finally {
		service.dispose()
	}
})
