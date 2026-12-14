// HB-1004 addendum 224 regression tests (receive surface):
// `instanceof` inside catch blocks and classifiers throws
// afresh when the caught value is a revoked proxy a host
// threw, replacing the structured verdict the catch exists
// to produce. hostRead, sleepOrStructured, the send
// classifications and the signal-call wrap now ask the
// prototype question under a guard: a value that cannot
// answer it is not structured, and takes the wrapping branch
// like any other host throw.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError, SignalError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'

const revokedValue = () => {
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	return proxy
}

class StubSignal {
	constructor() {
		this.plaintext = buildOutgoing({ text: 'halo' }).protoBytes
		this.encryptError = undefined
	}

	async encryptForPeer(_peerId, protoBytes) {
		if (this.encryptError !== undefined) {
			throw this.encryptError
		}

		return { kind: 'msg', body: protoBytes }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 42 }
	}

	async processPeerBundle() {}

	async processGroupDistribution() {}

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

	async resetPeer() {}

	async decryptFromPeer() {
		return this.plaintext
	}

	async decryptFromGroup() {
		return this.plaintext
	}
}

class FakePort {
	constructor() {
		this.signal = new StubSignal()
		this.identity = new IdentityMap()
	}

	sendNode() {}

	async query() {
		throw new Error('query is not used by these tests')
	}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: ME_JID } }
	}
}

const assertStructured = (err, code, label) => {
	assert.ok(err instanceof KernelError, `${label}: expected a structured KernelError, got ${err}`)
	assert.equal(err.code, code, label)
}

test('HB-1004 add.224: a host getter throwing a revoked proxy refuses structured at construction', () => {
	const port = new FakePort()
	Object.defineProperty(port, 'onNode', {
		get() {
			throw revokedValue()
		}
	})
	assert.throws(
		() => new MessagesService(port, new TypedBus()),
		(err) => {
			assertStructured(err, 'messages/invalid-input', 'revoked getter throw')
			return true
		}
	)
})

test('HB-1004 add.224: encryptForPeer throwing a revoked proxy rejects send with the structured encrypt code', async () => {
	const port = new FakePort()
	port.signal.encryptError = revokedValue()
	const service = new MessagesService(port, new TypedBus(), { sleep: async () => {} })
	service.start()
	await assert.rejects(service.send(B_JID, { text: 'halo' }), (err) => {
		assertStructured(err, 'signal/encrypt-failed', 'revoked encrypt throw')
		return true
	})
	service.dispose()
})

test('HB-1004 add.224: a backoff sleep throwing a revoked proxy rejects with backoff-failed', async () => {
	const port = new FakePort()
	port.signal.encryptError = new SignalError('encrypt-failed', 'stub: transient encrypt failure')
	const service = new MessagesService(port, new TypedBus(), {
		sleep: async () => {
			throw revokedValue()
		}
	})
	service.start()
	await assert.rejects(service.send(B_JID, { text: 'halo' }), (err) => {
		assertStructured(err, 'messages/backoff-failed', 'revoked sleep throw')
		return true
	})
	service.dispose()
})

test('HB-1004 add.224 control: plain host throws keep their structured verdicts', async () => {
	const port = new FakePort()
	port.signal.encryptError = new Error('plain host failure')
	const service = new MessagesService(port, new TypedBus(), { sleep: async () => {} })
	service.start()
	await assert.rejects(service.send(B_JID, { text: 'halo' }), (err) => {
		assertStructured(err, 'signal/encrypt-failed', 'plain encrypt throw')
		return true
	})
	service.dispose()
})
