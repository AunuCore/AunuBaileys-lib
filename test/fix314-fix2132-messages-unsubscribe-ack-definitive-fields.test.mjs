// fix2132 (HB-676 addendum 253): callUnsubscribe read a
// definitive record ack ({acknowledged:false} or a non-empty
// error) as released, so the handle was dropped at dispose and
// a restart stacked a second handler over the leaked one. It
// is refused on both the sync and async arms, exactly like
// false/null, through the isVoidOrObjectAck root judgement
// (fix2089/fix2090/fix2095); void/plain/empty-error records
// release and a throwing field getter is refused by that
// root, never a raw escape. Fully offline.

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
				let releases
				try {
					releases =
						ack === undefined ||
						(typeof ack === 'object' &&
							ack !== null &&
							!Array.isArray(ack) &&
							!(ack instanceof Promise) &&
							ack.acknowledged !== false &&
							!ack.error)
				} catch {
					// The host did release; only the ack is unreadable.
					releases = true
				}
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
	['acknowledged-false', { acknowledged: false }],
	['error-string', { error: 'not released' }],
	['error-object', { error: { code: 'x' } }]
]) {
	test(`fix2132: a sync unsubscribe ack of ${label} retains the handles, restart refuses`, () => {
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

	test(`fix2132: an async unsubscribe ack of ${label} retains the handles after settlement`, async () => {
		const ackRef = { current: undefined }
		const { service, handlerCount } = makeService(ackRef)
		service.start()
		const standing = handlerCount()
		ackRef.current = Promise.resolve(ack)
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
}

test('fix2132 control: void, plain and empty-error unsubscribe acks release and restart is clean', () => {
	for (const ack of [undefined, {}, { acknowledged: true }, { error: null }, { error: '' }]) {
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

test('fix2132: a throwing acknowledged getter is refused, restart refuses until a clean retry', () => {
	const ack = {}
	Object.defineProperty(ack, 'acknowledged', {
		get() {
			throw new Error('field boom')
		}
	})
	const ackRef = { current: ack }
	const { service, handlerCount } = makeService(ackRef)
	service.start()
	const standing = handlerCount()
	service.dispose()
	assert.throws(() => service.start(), (err) => err.code === 'messages/invalid-input')
	ackRef.current = undefined
	service.start()
	assert.equal(handlerCount(), standing)
	service.dispose()
	assert.equal(handlerCount(), 0)
})
