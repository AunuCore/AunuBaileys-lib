// fix327-c5-legacy-liveness.test.mjs — batch 3.0.27
// cluster C5-recv, HB-549 add.18 (fix1155): the legacy
// fallback arm swallowed a lock-timeout whole — the
// verdict stayed the canonical no-session (load-phase),
// so a retry receipt left while the legacy operation
// might still be running against that slot's state.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER_PN = '628222@s.whatsapp.net'
const PEER_LID = '123456@lid'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

const makeService = (legacyError) => {
	const attempts = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async (slot) => {
			attempts.push(slot)
			// The legacy slot is named explicitly (`name.1`)
			// since the bare spelling resolves to device 0.
			if (slot === '628222.1') {
				throw legacyError
			}
			throw new SignalError('no-session', 'no session for slot')
		},
		decryptFromGroup: async () => new Uint8Array([1]),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
		}),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const identity = new IdentityMap()
	identity.link(PEER_PN, PEER_LID)
	const port = {
		signal,
		identity,
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}
			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		inject(node) {
			const results = []
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
				results.push(handler(node))
			}
			return results
		}
	}
	const bus = new TypedBus()
	const ev = { decryptFail: [] }
	bus.on('messages.decrypt-failure', (event) => ev.decryptFail.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {}, store: new MemoryMessageStore() })
	service.start()
	return { port, ev, service, attempts }
}

const lidNode = (id) => ({
	tag: 'message',
	attrs: { from: PEER_LID, id },
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9, 9, 9]) }]
})
const retryReceipts = (port) => port.sent.filter((node) => node.tag === 'receipt' && node.attrs?.type === 'retry')

test('HB-549 add.18: a legacy lock-timeout is the verdict, not the canonical no-session', async () => {
	const s = makeService(new SignalError('lock-timeout', 'legacy slot operation timed out'))
	try {
		const [settled] = s.port.inject(lidNode('LEGACY1'))
		await settled
		await sleep(30)
		assert.ok(s.attempts.includes('628222.1'), `the legacy slot was consulted, saw ${s.attempts.join(',')}`)
		assert.deepEqual(
			s.ev.decryptFail.map((event) => event.code),
			['signal/lock-timeout'],
			'the liveness verdict surfaces'
		)
		assert.equal(retryReceipts(s.port).length, 0, 'no retry receipt while the legacy operation may still run')
	} finally {
		s.service.dispose()
	}
})

test('HB-549 add.18 control: a settled legacy failure keeps the load-phase verdict', async () => {
	const s = makeService(new SignalError('no-session', 'no legacy session either'))
	try {
		const [settled] = s.port.inject(lidNode('LEGACY2'))
		await settled
		await sleep(30)
		assert.deepEqual(
			s.ev.decryptFail.map((event) => event.code),
			['signal/no-session']
		)
		assert.ok(retryReceipts(s.port).length >= 1, 'the load-phase verdict still draws its retry receipt')
	} finally {
		s.service.dispose()
	}
})
