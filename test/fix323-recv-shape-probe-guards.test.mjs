// HB-1004 addendum 222 regression tests (receive surface):
// the bare `Array.isArray` shape probes on the constructor's
// port/options arguments threw a raw TypeError on a revoked
// proxy, escaping the public constructor without a code where
// every other verdict there is the structured
// 'messages/invalid-input' refusal. The probes are guarded
// now: a value that cannot answer IsArray takes the
// structured path.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME_JID = '628111@s.whatsapp.net'

const revokedValue = () => {
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	return proxy
}

class StubSignal {
	constructor() {
		this.plaintext = buildOutgoing({ text: 'halo' }).protoBytes
	}

	async encryptForPeer(_peerId, protoBytes) {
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

const assertInvalidInput = (fn, label) => {
	assert.throws(
		fn,
		(err) => {
			assert.ok(err instanceof KernelError, `${label}: expected a structured KernelError, got ${err}`)
			assert.equal(err.code, 'messages/invalid-input', label)
			return true
		},
		label
	)
}

test('HB-1004 add.222: a revoked port refuses structured, never raw', () => {
	assertInvalidInput(() => new MessagesService(revokedValue(), new TypedBus()), 'revoked port')
})

test('HB-1004 add.222: revoked options refuse structured, never raw', () => {
	assertInvalidInput(() => new MessagesService(new FakePort(), new TypedBus(), revokedValue()), 'revoked options')
})

test('HB-1004 add.222 control: array and scalar arguments keep the structured refusal, a sound port constructs', () => {
	assertInvalidInput(() => new MessagesService([], new TypedBus()), 'array port')
	assertInvalidInput(() => new MessagesService(new FakePort(), new TypedBus(), []), 'array options')
	assertInvalidInput(() => new MessagesService(42, new TypedBus()), 'scalar port')
	const service = new MessagesService(new FakePort(), new TypedBus(), { sleep: async () => {} })
	service.dispose()
})
