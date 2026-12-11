// Fix 3.0.5 fold-2 regression tests — messages cluster:
// - HB-789 addendum 1: a MessagesService port WITHOUT sendNode used to
//   pass construction (the constructor validated onNode + creds after
//   HB-789/HB-790 but never sendNode); the first send() fell back to
//   the unguarded `this.port.sendNode(node)` call in sendStanza and
//   threw a raw TypeError, dead-lettering as messages/unknown-error.
//   sendNode is a mandatory SessionPort method (the tracked path is
//   the optional one), so the constructor now refuses the port with
//   messages/invalid-input, at the same boundary as onNode/creds.
// - HB-737 addendum 1: the duplicate-id check compared content with
//   JSON.stringify, which is key-order sensitive — the same id with
//   IDENTICAL content rebuilt in a different key order was wrongly
//   refused with messages/duplicate-message-id. The comparison is
//   now canonical (recursive sort-keys): same id + identical content
//   in any key order is the legitimate re-send and proceeds; same id
//   + genuinely different content is still refused.
// - HB-676 addendum 5: an injected sleep that THROWS when called
//   escaped sendWithRetry's backoff (the await sat inside the attempt
//   catch block, not a try) as a raw error, bypassing
//   recordDeadLetter; the same unguarded shape existed in
//   sendDistributionToMember. Both backoff sleeps now degrade to the
//   structured messages/backoff-failed error, recorded as a dead
//   letter (directly in sendWithRetry, via the caller's sendWithRetry
//   for the distribution site), never a raw throw out of the API.
// Fully offline, against fake SessionPorts / stub signal providers.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'
const instantSleep = async () => {}

const fakeMessagesPort = () => ({
	onNode: () => () => {},
	creds: () => undefined,
	sendNode: () => {},
	query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
	state: () => 'closed',
	identity: new IdentityMap(),
	// HB-789 add. 2: a complete port must also offer a signal
	// provider implementing the send surface.
	signal: {
		async encryptForPeer(_peerId, protoBytes) {
			return { kind: 'msg', body: protoBytes }
		},
		async encryptForGroup(_groupId, plaintext) {
			return plaintext
		},
		async createGroupSession() {
			return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 42 }
		},
		async processPeerBundle() {},
		// HB-789 add. 3: the constructor now requires the full
		// receive surface too; complete the stub (unused here).
		async decryptFromPeer() {
			throw new Error('unused')
		},
		async decryptFromGroup() {
			throw new Error('unused')
		},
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
})

test('HB-789 add.1: MessagesService with a port missing sendNode is refused at construction with messages/invalid-input', () => {
	const port = fakeMessagesPort()
	delete port.sendNode
	assert.throws(
		() => new MessagesService(port, new TypedBus()),
		(err) => err instanceof Error && !(err instanceof TypeError) && err.code === 'messages/invalid-input'
	)
})

test('HB-789 add.1: a port offering only the tracked send (no plain sendNode) is still refused at construction', () => {
	const port = fakeMessagesPort()
	delete port.sendNode
	port.sendNodeTracked = async () => {}
	assert.throws(
		() => new MessagesService(port, new TypedBus()),
		(err) => err instanceof Error && !(err instanceof TypeError) && err.code === 'messages/invalid-input'
	)
})

test('HB-789 add.1 control: MessagesService with a complete port constructs and starts', () => {
	const service = new MessagesService(fakeMessagesPort(), new TypedBus())
	service.start()
	service.dispose()
})

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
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
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}

	messagesWithId(id) {
		return this.sent.filter((n) => n.tag === 'message' && n.attrs?.id === id)
	}
}

class StubSignal {
	constructor() {
		this.plaintext = buildOutgoing({ text: 'halo masuk' }).protoBytes
		this.encryptScript = []
		this.encryptCalls = 0
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([7, 0xaa, 0x55]), keyId: 7 }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async encryptForPeer(_peerId, protoBytes) {
		this.encryptCalls += 1
		if (this.encryptScript.length > 0) {
			const next = this.encryptScript.shift()
			if (next instanceof Error) {
				throw next
			}
		}

		return { kind: 'msg', body: protoBytes }
	}

	async processPeerBundle() {}

	async processGroupDistribution() {}

	async decryptFromPeer() {
		return this.plaintext
	}

	async decryptFromGroup() {
		return this.plaintext
	}

	async resetPeer() {}

	// HB-789 add. 3: the constructor now requires the full
	// receive surface too, not only the send surface; the stub
	// is completed so construction reaches the behaviour under
	// test. Assertions are unchanged.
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
	}

	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}
}

const makeStubService = (options = {}) => {
	const signal = new StubSignal()
	const port = new FakePort(signal, A_JID)
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: instantSleep, ...options })
	service.start()
	return { signal, port, bus, service }
}

test('HB-737 add.1: same id + identical content in a different key order is allowed as a re-send', async () => {
	const { port, service } = makeStubService()
	await service.send(B_JID, { extendedText: { text: 'hi', title: 'T' } }, { messageId: 'DUPKEY-FOLD2' })
	const resent = await service.send(B_JID, { extendedText: { title: 'T', text: 'hi' } }, { messageId: 'DUPKEY-FOLD2' })
	assert.equal(resent.id, 'DUPKEY-FOLD2')
	assert.equal(port.messagesWithId('DUPKEY-FOLD2').length, 2, 'the re-send frame leaves under the same id')
	service.dispose()
})

test('HB-737 add.1: same id + genuinely different content is still refused with messages/duplicate-message-id', async () => {
	const { port, service } = makeStubService()
	await service.send(B_JID, { extendedText: { text: 'hi', title: 'T' } }, { messageId: 'DUPDIFF-FOLD2' })
	await assert.rejects(
		service.send(B_JID, { extendedText: { title: 'T', text: 'different' } }, { messageId: 'DUPDIFF-FOLD2' }),
		(err) => err instanceof Error && err.code === 'messages/duplicate-message-id'
	)
	assert.equal(port.messagesWithId('DUPDIFF-FOLD2').length, 1, 'no second frame leaves under the refused id')
	service.dispose()
})

const throwingSleep = async () => {
	throw new Error('host sleep boom')
}

test('HB-676 add.5: a throwing sleep in sendWithRetry backoff ends in a structured error and a dead letter, never a raw throw', async () => {
	const { signal, service } = makeStubService({ sleep: throwingSleep })
	signal.encryptScript = [new SignalError('encrypt-failed', 'stub: transient encrypt failure')]
	await assert.rejects(
		service.send(B_JID, { text: 'halo' }),
		(err) => err instanceof Error && err.code === 'messages/backoff-failed' && err.message !== 'host sleep boom'
	)
	assert.equal(service.deadLetters().length, 1, 'the backoff failure is recorded as a dead letter')
	assert.equal(service.deadLetters()[0].errorCode, 'messages/backoff-failed')
	service.dispose()
})

test('HB-676 add.5 control: a normal sleep + one transient failure resolves on the second attempt with no dead letter', async () => {
	const { signal, service } = makeStubService()
	signal.encryptScript = [new SignalError('encrypt-failed', 'stub: transient encrypt failure')]
	const sent = await service.send(B_JID, { text: 'halo' })
	assert.ok(sent.id)
	assert.equal(signal.encryptCalls, 2)
	assert.equal(service.deadLetters().length, 0)
	service.dispose()
})

test('HB-676 add.5: a throwing sleep in sendDistributionToMember backoff ends in a structured error and a dead letter, never a raw throw', async () => {
	const { signal, service } = makeStubService({ sleep: throwingSleep })
	signal.encryptScript = [new SignalError('encrypt-failed', 'stub: transient encrypt failure')]
	await assert.rejects(
		service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID] }),
		(err) => err instanceof Error && err.code === 'messages/backoff-failed' && err.message !== 'host sleep boom'
	)
	assert.equal(service.deadLetters().length, 1, 'the distribution backoff failure is recorded as a dead letter by the caller')
	assert.equal(service.deadLetters()[0].errorCode, 'messages/backoff-failed')
	service.dispose()
})
