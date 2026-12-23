// fix2024 (HB-676 addendum 225): the messages unsubscribe
// ack was discarded, so a release answering false/null or
// any primitive or array without detaching its handler was
// dropped at dispose and a restart stacked a second handler
// over the leaked one. A refused handle is now retained,
// retried before a restart registers again, and the restart
// refuses while it still refuses. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

const makeService = (ackRef) => {
	const handlers = new Map()
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 1 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => new Uint8Array([0x0a, 0]),
		decryptFromGroup: async () => new Uint8Array([0x0a, 0]),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: () => {},
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => {
				const ack = ackRef.current
				const releases =
					ack === undefined || (typeof ack === 'object' && ack !== null && !Array.isArray(ack) && !(ack instanceof Promise))
				if (releases) handlers.get(tag).delete(handler)
				return ack
			}
		},
		creds: () => ({ me: { id: SELF } }),
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] })
	}
	const service = new MessagesService(port, new TypedBus(), { sleep: async () => {} })
	const handlerCount = () => [...handlers.values()].reduce((sum, set) => sum + set.size, 0)
	return { service, handlerCount }
}

for (const [label, ack] of [
	['false', false],
	['null', null],
	['zero', 0],
	['err-string', 'ERR'],
	['true', true],
	['array', []]
]) {
	test(`fix2024: an unsubscribe ack of ${label} retains the handles, restart refuses`, () => {
		const ackRef = { current: undefined }
		const { service, handlerCount } = makeService(ackRef)
		service.start()
		const standing = handlerCount()
		assert.ok(standing > 0)
		ackRef.current = ack
		service.dispose()
		assert.equal(handlerCount(), standing, 'the refused release left the handlers standing')
		assert.throws(() => service.start(), (err) => err.code === 'messages/invalid-input')
		assert.equal(handlerCount(), standing, 'no second handler stacked over the leaked ones')
		ackRef.current = undefined
		service.start()
		assert.equal(handlerCount(), standing, 'the retained handles released and one fresh set stands')
		service.dispose()
		assert.equal(handlerCount(), 0)
	})
}

test('fix2024: an async primitive unsubscribe ack retains the handles after settlement', async () => {
	const ackRef = { current: undefined }
	const { service, handlerCount } = makeService(ackRef)
	service.start()
	const standing = handlerCount()
	ackRef.current = Promise.resolve(0)
	service.dispose()
	await tick()
	assert.throws(() => service.start(), (err) => err.code === 'messages/invalid-input')
	assert.equal(handlerCount(), standing, 'no second handler stacked')
	await tick()
	ackRef.current = undefined
	service.start()
	assert.equal(handlerCount(), standing)
	service.dispose()
	assert.equal(handlerCount(), 0)
})

test('fix2024 control: void and object unsubscribe acks release and restart is clean', () => {
	for (const ack of [undefined, {}]) {
		const ackRef = { current: ack }
		const { service, handlerCount } = makeService(ackRef)
		service.start()
		const standing = handlerCount()
		service.dispose()
		assert.equal(handlerCount(), 0, 'the release detached every handler')
		service.start()
		assert.equal(handlerCount(), standing)
		service.dispose()
		assert.equal(handlerCount(), 0)
	}
})
