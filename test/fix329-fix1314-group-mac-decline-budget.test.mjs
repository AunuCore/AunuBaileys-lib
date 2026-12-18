// fix329-fix1314 — batch 3.0.29 item 47 (HB-609 addendum 135):
// a group MAC failure acked away from the first failure —
// no decline while the healing distribution might still be
// in flight, no recovery receipt provoking a re-distribution,
// no dead letter. The MAC failure stored no state, so a
// redelivery after the distribution lands decrypts. Group
// MAC now spends the per-message decline budget like the
// load-phase class: decline while the budget lasts, then
// ack away with a participant-named recovery receipt and
// one dead letter.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { ACK_DECLINED } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

class StubSignal {
	constructor() {
		this.groupDecryptError = undefined
	}

	async encryptForPeer(peerId, plaintext) {
		return { kind: 'pkmsg', body: plaintext }
	}

	async decryptFromPeer() {
		return buildOutgoing({ text: 'balasan' }).protoBytes
	}

	async processPeerBundle() {}

	async ownPreKeyBundle() {
		return {
			signedPreKey: {
				keyId: 1,
				keyPair: { publicKey: new Uint8Array(32).fill(7), privateKey: new Uint8Array(32).fill(9) },
				signature: new Uint8Array(64).fill(3)
			},
			preKeys: [{ keyId: 2, keyPair: { publicKey: new Uint8Array(32).fill(6), privateKey: new Uint8Array(32).fill(8) } }],
			signedPreKeyChanged: false
		}
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async rotateGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 2 }
	}

	async processGroupDistribution() {}

	async encryptForGroup(groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		if (this.groupDecryptError !== undefined) {
			throw this.groupDecryptError
		}

		return buildOutgoing({ text: 'grup' }).protoBytes
	}

	async resetPeer() {}

	async peerSessionInfo() {
		return { registrationId: 4242, baseKey: 'base-key' }
	}

	async identityKeyPair() {
		const publicKey = new Uint8Array(33)
		publicKey[0] = 5
		publicKey.fill(12, 1)
		return { publicKey, privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}
}

class FakePort {
	constructor(signal) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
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
		return { me: { id: '628111@s.whatsapp.net' } }
	}

	async query() {
		throw new Error('query is not used')
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async deliver(node) {
		const handlers = [...(this.handlers.get(node.tag) ?? [])]
		assert.equal(handlers.length, 1)
		return handlers[0](node)
	}
}

const groupNode = (id) => ({
	tag: 'message',
	attrs: { from: '120363001@g.us', participant: '628222@s.whatsapp.net', id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([9]) }]
})

const makeService = () => {
	const signal = new StubSignal()
	signal.groupDecryptError = new SignalError('invalid-ciphertext', 'group ciphertext does not decrypt under the derived message key', {
		macFailure: true
	})
	const port = new FakePort(signal)
	const bus = new TypedBus()
	const deadLetters = []
	bus.on('messages.dead-letter', (event) => deadLetters.push(event))
	const service = new MessagesService(port, bus, { sleep: () => Promise.resolve() })
	service.start()
	return { signal, port, service, deadLetters }
}

test('fix1314: a group MAC failure declines while its budget lasts, then acks away with receipt + dead letter', async () => {
	const { port, service, deadLetters } = makeService()
	const verdicts = []
	for (let attempt = 0; attempt < 5; attempt += 1) {
		verdicts.push((await port.deliver(groupNode('GM-1'))) === ACK_DECLINED ? 'DECLINED' : 'ACKED')
	}

	assert.deepEqual(verdicts, ['DECLINED', 'DECLINED', 'ACKED', 'ACKED', 'ACKED'])
	assert.equal(deadLetters.length, 1, 'exactly one dead letter at the ack-away point')
	assert.equal(deadLetters[0].entry.errorCode, 'messages/group-mac-exhausted')
	const receipts = port.sent.filter((sentNode) => sentNode.tag === 'receipt')
	assert.ok(receipts.length >= 1, 'a recovery receipt provokes re-distribution')
	service.dispose()
})

test('fix1314 control: distinct group MAC messages each keep their own budget', async () => {
	const { port, service, deadLetters } = makeService()
	for (const id of ['GM-1', 'GM-2', 'GM-3']) {
		assert.equal(await port.deliver(groupNode(id)), ACK_DECLINED, `${id} first delivery declines`)
	}

	assert.equal(deadLetters.length, 0)
	service.dispose()
})

test('fix1314 control: a healthy group message still commits and acks', async () => {
	const { signal, port, service } = makeService()
	signal.groupDecryptError = undefined
	assert.notEqual(await port.deliver(groupNode('GM-OK')), ACK_DECLINED)
	service.dispose()
})
