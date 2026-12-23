// Fix 3.0.21 regression tests — HB-1044 addendum 4 (item 53): a
// holder-persist failure inside the group retry-receipt handler was
// judged as a distribution failure, so a re-supply whose frame had
// already left emitted distribution-failed, rolled the retry cap
// back, and let a member draw unbounded re-supplies while the
// store was down. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const MEMBER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'
const tick = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

const makeHarness = () => {
	const bus = new TypedBus()
	const events = []
	for (const name of ['messages.distribution-failed', 'messages.retry-not-found']) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const sent = []
	const handlers = new Map()
	const state = { persistFails: false }
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => new Uint8Array([0x0a, 0]),
		decryptFromGroup: async () => new Uint8Array([0x0a, 0]),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		loadGroupSenderKeyHolders: async () => undefined,
		saveGroupSenderKeyHolders: async () => {
			if (state.persistFails) {
				throw new SignalError('store-failed', 'holder store is down')
			}
		}
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => { sent.push(node) }, // fix1983: void ack; push() number is a refused primitive ack
		sendNodeTracked: async (node) => { sent.push(node) }, // fix1983: void ack; push() number is a refused primitive ack
		creds: () => ({ me: { id: SELF } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		}
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {} })
	svc.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	return { svc, sent, events, inject, state }
}

const groupRetry = (id) => ({
	tag: 'receipt',
	attrs: { from: MEMBER, to: GROUP, id, type: 'retry', participant: MEMBER }
})
const distFrames = (h) => h.sent.filter((node) => node.tag === 'message' && node.attrs.to === MEMBER)

test('HB-1044 add. 4: a persist failure after a delivered re-supply does not refund the retry cap or report failure', async () => {
	const h = makeHarness()
	await h.svc.send(GROUP, { text: 'hello' }, { messageId: 'GR1', groupMembers: [MEMBER] })
	assert.equal(distFrames(h).length, 1)
	h.state.persistFails = true
	for (let index = 0; index < 6; index += 1) {
		h.inject(groupRetry('GR1'))
		await tick()
	}

	assert.equal(distFrames(h).length, 6, 'five re-supplies answered, the sixth receipt hits the cap')
	const distFailed = h.events.filter((event) => event.name === 'messages.distribution-failed')
	assert.equal(distFailed.length, 0, 'no distribution-failed for frames that left')
	const limits = h.events.filter((event) => event.name === 'messages.retry-not-found' && event.payload.reason === 'retry-limit')
	assert.equal(limits.length, 1, 'the retry cap binds despite the store outage')
	h.svc.dispose()
})

test('HB-1044 add. 4 control: with a healthy persist the same burst caps identically', async () => {
	const h = makeHarness()
	await h.svc.send(GROUP, { text: 'hello' }, { messageId: 'GR2', groupMembers: [MEMBER] })
	for (let index = 0; index < 6; index += 1) {
		h.inject(groupRetry('GR2'))
		await tick()
	}

	assert.equal(distFrames(h).length, 6)
	assert.equal(h.events.filter((event) => event.name === 'messages.distribution-failed').length, 0)
	assert.equal(h.events.filter((event) => event.payload.reason === 'retry-limit').length, 1)
	h.svc.dispose()
})
