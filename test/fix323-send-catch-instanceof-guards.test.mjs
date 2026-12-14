// fix323-send-catch-instanceof-guards.test.mjs — HB-1004
// addendum 226 regression.
//
// Send-path catches classified the thrown value with
// `err instanceof KernelError` unguarded: a revoked proxy
// thrown by a host port made instanceof itself throw inside
// the catch, replacing the structured verdict — worst at the
// messages commit site, where the HB-700 verdict (send
// resolves, commit-failed event) became a raw TypeError plus a
// false dead letter over a delivered frame. The KernelError
// check is now guarded at every site: an unreadable thrown
// value falls to the site's structured fallback. Fully
// offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { AIRichBuilder } from '../dist/esm/services/message-builder.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'
import { BroadcastRelay } from '../dist/esm/services/relay-extras.js'
import { makeUserStatusInteractor } from '../dist/esm/services/status-interactions.js'

const revoked = () => {
	const { proxy, revoke } = Proxy.revocable({}, {})
	revoke()
	return proxy
}

const expectCode = async (promise, code, label) => {
	await assert.rejects(promise, (err) => err?.code === code, label)
}

test('HB-1004 addendum 226: a revoked throw from the status host port keeps the structured verdict', async () => {
	const interactor = makeUserStatusInteractor({
		async sendNode() {
			throw revoked()
		}
	})
	await expectCode(
		interactor.viewStatus({ id: 'S1', author: '628111@s.whatsapp.net', timestampSeconds: 1700000000 }),
		'status-interactions/send-failed',
		'the revoked throw maps to the site verdict, not a raw TypeError'
	)
})

test('HB-1004 addendum 226: a revoked throw from a broadcast recipient does not stop the relay', async () => {
	const deliveredTo = []
	const relay = new BroadcastRelay({
		async send(jid) {
			if (jid === '11111@broadcast') {
				throw revoked()
			}

			deliveredTo.push(jid)
		}
	})
	const result = await relay.relay(['11111@broadcast', '22222@broadcast'], { text: 'halo' })
	assert.deepEqual(deliveredTo, ['22222@broadcast'], 'the next recipient is still tried')
	assert.deepEqual(result.delivered, ['22222@broadcast'])
	assert.equal(result.failures.length, 1, 'the revoked failure is recorded, not escaped')
	assert.equal(result.failures[0].jid, '11111@broadcast')
	assert.equal(result.failures[0].code, 'service/broadcast-send-failed', 'an unreadable thrown value falls to the site fallback code')
})

test('HB-1004 addendum 226: a revoked accessor throw inside the builder keeps the builder verdict', () => {
	const hostileRow = []
	Object.defineProperty(hostileRow, '0', {
		get() {
			throw revoked()
		}
	})
	assert.throws(
		() => new AIRichBuilder().addTable([hostileRow]),
		(err) => err?.code === 'content/builder-invalid-input',
		'the builder answers structurally instead of re-throwing the revoked value'
	)
	assert.throws(
		() => new AIRichBuilder().addSuggest([hostileRow]),
		(err) => err?.code === 'content/builder-invalid-input',
		'the suggestions catch answers the same way'
	)
})

const stubSignal = () => ({
	async encryptForPeer(_id, bytes) {
		return { kind: 'msg', body: bytes }
	},
	async processPeerBundle() {},
	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1]), keyId: 1 }
	},
	async encryptForGroup(_g, bytes) {
		return bytes
	},
	async decryptFromPeer() {
		throw new Error('not used')
	},
	async decryptFromGroup() {
		throw new Error('not used')
	},
	async processGroupDistribution() {},
	async resetPeer() {},
	async ownPreKeyBundle() {
		const pub = (f) => {
			const o = new Uint8Array(33)
			o[0] = 5
			o.fill(f, 1)
			return o
		}
		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	},
	async identityKeyPair() {
		const o = new Uint8Array(33)
		o[0] = 5
		o.fill(12, 1)
		return { publicKey: o, privateKey: new Uint8Array(32).fill(13) }
	},
	async registrationId() {
		return 4242
	}
})

test('HB-1004 addendum 226: a revoked commit failure after the frame left keeps the HB-700 verdict', async () => {
	const store = new MemoryMessageStore()
	const originalUpsert = store.upsert.bind(store)
	let armed = true
	store.upsert = async (record) => {
		if (armed) {
			armed = false
			throw revoked()
		}

		return originalUpsert(record)
	}

	const port = {
		signal: stubSignal(),
		identity: new IdentityMap(),
		sent: [],
		sendNode(node) {
			this.sent.push(node)
		},
		onNode() {
			return () => {}
		},
		state() {
			return 'registered'
		},
		creds() {
			return { me: { id: '628999@s.whatsapp.net' } }
		}
	}
	const bus = new TypedBus()
	const commitFailures = []
	bus.on('messages.commit-failed-after-send', (e) => commitFailures.push(e))
	const service = new MessagesService(port, bus, { store, sleep: async () => {} })
	service.start()
	try {
		const sent = await service.send('628111@s.whatsapp.net', { text: 'halo' }, { messageId: 'COMMIT-1' })
		assert.equal(sent.id, 'COMMIT-1', 'the send resolves: the frame was delivered')
		assert.equal(port.sent.filter((n) => n.tag === 'message').length, 1, 'exactly one frame left')
		assert.equal(commitFailures.length, 1, 'the commit failure is announced')
		assert.equal(commitFailures[0].code, 'messages/commit-failed', 'an unreadable thrown value falls to the commit-failed code')
		assert.equal(service.deadLetters().length, 0, 'no false dead letter over a delivered frame')
	} finally {
		service.dispose()
	}
})
