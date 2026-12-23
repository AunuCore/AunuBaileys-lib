// Fix 3.0.21 regression tests — HB-698 addendum 36 (item 55): the
// distribution branch of the ack handler emitted
// distribution-failed after its persist await without a
// disposed/generation check, so a stale generation announced into
// the restarted service. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const MEMBER = '628222@s.whatsapp.net'
const GROUP = '120363001@g.us'
const tick = (ms = 50) => new Promise((resolve) => setTimeout(resolve, ms))

const makeHarness = () => {
	const bus = new TypedBus()
	const events = []
	bus.on('messages.distribution-failed', (payload) => events.push(payload))
	const sent = []
	const handlers = new Map()
	const state = { gate: undefined, release: undefined, saveCalls: 0 }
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
			state.saveCalls += 1
			if (state.gate !== undefined) {
				await state.gate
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

const ackError = (from, id) => ({
	tag: 'ack',
	attrs: { class: 'message', id, from, t: '1700000000' },
	content: [{ tag: 'error', attrs: { code: '463', text: 'unreachable' } }]
})
const distIdOf = (h) => h.sent.find((node) => node.tag === 'message' && node.attrs.to === MEMBER).attrs.id

test('HB-698 add. 36: a distribution ack settling after dispose+restart emits nothing into the new generation', async () => {
	const h = makeHarness()
	await h.svc.send(GROUP, { text: 'hello' }, { messageId: 'GE1', groupMembers: [MEMBER] })
	const distId = distIdOf(h)
	h.state.gate = new Promise((resolve) => {
		h.state.release = resolve
	})
	const savesBefore = h.state.saveCalls
	h.inject(ackError(MEMBER, distId))
	for (let waited = 0; h.state.saveCalls === savesBefore && waited < 50; waited += 1) {
		await tick(5)
	}

	assert.ok(h.state.saveCalls > savesBefore, 'the ack handler is parked on the persist')
	h.svc.dispose()
	h.svc.start()
	h.state.release()
	await tick(80)
	assert.equal(h.events.length, 0, 'no stale-generation distribution-failed after the restart')
	h.svc.dispose()
})

test('HB-698 add. 36 control: without a restart the same ack emits once', async () => {
	const h = makeHarness()
	await h.svc.send(GROUP, { text: 'hello' }, { messageId: 'GE2', groupMembers: [MEMBER] })
	h.inject(ackError(MEMBER, distIdOf(h)))
	await tick(80)
	assert.equal(h.events.length, 1)
	h.svc.dispose()
})
