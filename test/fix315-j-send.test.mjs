// fix315-j-send.test.mjs — 3.0.15 regression tests (heartbeat
// run-2561, messages-send/relay focus):
// - HB-1018 add. 1: whitespace-only identity/id on the send,
//   relay and queue surfaces departed and committed — the send()
//   chatJid/messageId guards and assertValidGroupMembers were
//   length-only, and the keep/sticker key and SendQueue chatId
//   guards shared the hole.
// - HB-698 add. 20: send-path dispose/generation residue — the
//   bare-form mirror commit ran without a disposed/generation
//   check, and a group distribution finishing in a stale
//   generation persisted its delivery record and still ran
//   encryptForGroup before the disposed refusal.
// Fully offline; fake ports only.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { KeepInChat, buildStickerReaction } from '../dist/esm/services/relay-extras.js'
import { SendQueue } from '../dist/esm/services/send-queue.js'

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))
const PEER = '628222@s.whatsapp.net'
const hasCode = (code) => (error) => error?.code === code

const makeHarness = (over = {}) => {
	const bus = new TypedBus()
	const sent = []
	const handlers = new Map()
	const state = { encryptPeers: [], encryptGroups: 0, upserts: [], trackedParked: null }
	const signal = {
		encryptForPeer: async (peer) => {
			state.encryptPeers.push(peer)
			return { kind: 'msg', body: new Uint8Array([1]) }
		},
		encryptForGroup: async () => {
			state.encryptGroups += 1
			return new Uint8Array([1])
		},
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 1 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => new Uint8Array([0x0a, 0]),
		decryptFromGroup: async () => new Uint8Array([0x0a, 0]),
		resetPeer: async () => {},
		processGroupDistribution: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1
	}
	const store = over.store ?? {
		upsert: (chatId, msg) => {
			state.upserts.push(`${chatId}/${msg.id}`)
		},
		get: () => undefined
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => { sent.push(node) }, // fix1983: void ack (push number is a refused primitive ack)
		...(over.tracked
			? {
					sendNodeTracked: (node) =>
						new Promise((resolve) => {
							state.trackedParked = () => {
								state.trackedParked = null
								sent.push(node)
								resolve()
							}
						})
				}
			: {}),
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}

			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack (delete boolean is a refused primitive ack)
		}
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, store })
	svc.start()
	return { svc, sent, state }
}

test('HB-1018 add. 1: whitespace chat, messageId and group member are refused before any frame', async () => {
	const h = makeHarness()
	try {
		// C0 control: a clean send still departs and commits.
		const clean = await h.svc.send(PEER, { text: 'hi' }, { messageId: 'C0' })
		assert.equal(clean.chatId, PEER)
		assert.equal(h.sent.length, 1)
		// C0b/C0c controls: empty chat/id keep the same verdict.
		await assert.rejects(h.svc.send('', { text: 'hi' }), hasCode('messages/invalid-input'))
		await assert.rejects(h.svc.send(PEER, { text: 'hi' }, { messageId: '' }), hasCode('messages/invalid-input'))
		// T1/T1b/T1e: whitespace chat in peer, newsletter and bare form.
		for (const chat of [' @s.whatsapp.net', ' @newsletter', ' ']) {
			await assert.rejects(h.svc.send(chat, { text: 'hi' }, { messageId: 'T1' }), hasCode('messages/invalid-input'))
		}

		// T1c: whitespace messageId.
		await assert.rejects(h.svc.send(PEER, { text: 'hi' }, { messageId: ' \n' }), hasCode('messages/invalid-input'))
		// T1d: whitespace group chat, and a valid group with a
		// whitespace member.
		await assert.rejects(
			h.svc.send(' @g.us', { text: 'hi' }, { messageId: 'T1d', groupMembers: [' @s.whatsapp.net'] }),
			hasCode('messages/invalid-input')
		)
		await assert.rejects(
			h.svc.send('120363@g.us', { text: 'hi' }, { messageId: 'T1d2', groupMembers: [' @s.whatsapp.net'] }),
			hasCode('messages/invalid-input')
		)
		assert.equal(h.sent.length, 1, 'no whitespace frame ever left')
		// HB-1045: encryption targets the per-device session slot.
		assert.deepEqual(h.state.encryptPeers, ['628222.0'], 'only the control encrypted')
		assert.deepEqual(h.state.upserts, [`${PEER}/C0`], 'only the control committed')
		assert.equal(h.svc.deadLetters().length, 0)
	} finally {
		h.svc.dispose()
	}
})

test('HB-1018 add. 1: whitespace SendQueue chatId, keep key and sticker-reaction key are refused', async () => {
	// T2b: the queue refuses before the port.
	const seen = []
	const queue = new SendQueue(async (chatId) => {
		seen.push(chatId)
		return 1
	})
	try {
		await assert.rejects(queue.send(' ', { text: 'hi' }), hasCode('runtime/send-queue-invalid-entry'))
		assert.equal(await queue.send(PEER, { text: 'hi' }), 1, 'control still queues')
		assert.deepEqual(seen, [PEER])
	} finally {
		queue.dispose()
	}

	// T2c: the keep key refuses before the port.
	const kept = []
	const keep = new KeepInChat({
		setKept: async ({ key }) => {
			kept.push(key)
		}
	})
	await assert.rejects(keep.keepMessage({ chat: ' ', id: ' ' }), hasCode('service/keep-in-chat-invalid-key'))
	await assert.rejects(
		keep.keepMessage({ chat: PEER, id: 'M1', participant: ' ' }),
		hasCode('service/keep-in-chat-invalid-key')
	)
	const applied = await keep.keepMessage({ chat: PEER, id: 'M1' })
	assert.deepEqual(applied.key, { chat: PEER, id: 'M1' }, 'control still applies')
	assert.equal(kept.length, 1)

	// T2d: the sticker-reaction key refuses at build time.
	assert.throws(
		() => buildStickerReaction({ chat: ' ', id: ' ', participant: ' ' }, 'x'),
		hasCode('content/sticker-reaction-invalid-key')
	)
	assert.ok(buildStickerReaction({ chat: PEER, id: 'M1' }, 'x').protoBytes.length > 0, 'control still builds')
})

test('HB-698 add. 20: disposal during the primary upsert skips the bare-form mirror commit', async () => {
	// T3: dispose lands while the device-form primary upsert is
	// gated; releasing the gate must not write the mirror.
	let release
	const upserts = []
	const store = {
		upsert: (chatId) => {
			upserts.push(chatId)
			if (upserts.length === 1) {
				return new Promise((resolve) => {
					release = resolve
				})
			}

			return undefined
		},
		get: () => undefined
	}
	const h = makeHarness({ store })
	const pending = h.svc.send('628222:5@s.whatsapp.net', { text: 'hi' }, { messageId: 'T3' })
	pending.catch(() => {})
	await tick()
	assert.deepEqual(upserts, ['628222:5@s.whatsapp.net'])
	h.svc.dispose()
	release()
	const stored = await pending
	assert.equal(stored.chatId, '628222:5@s.whatsapp.net', 'the delivered send still resolves')
	assert.deepEqual(upserts, ['628222:5@s.whatsapp.net'], 'no mirror write from the dead service')

	// C3 control: without disposal the mirror still lands.
	let releaseControl
	const controlUpserts = []
	const controlStore = {
		upsert: (chatId) => {
			controlUpserts.push(chatId)
			if (controlUpserts.length === 1) {
				return new Promise((resolve) => {
					releaseControl = resolve
				})
			}

			return undefined
		},
		get: () => undefined
	}
	const control = makeHarness({ store: controlStore })
	try {
		const controlPending = control.svc.send('628222:5@s.whatsapp.net', { text: 'hi' }, { messageId: 'C3' })
		await tick()
		releaseControl()
		await controlPending
		assert.deepEqual(controlUpserts, ['628222:5@s.whatsapp.net', PEER])
	} finally {
		control.svc.dispose()
	}
})

test('HB-698 add. 20: a stale-generation distribution persists nothing and never encrypts for the group', async () => {
	// T4: distribution parks, dispose+restart, then the tracked
	// distribution frame completes in the stale generation.
	const h = makeHarness({ tracked: true })
	try {
		const pending = h.svc.send('120363@g.us', { text: 'hi' }, { messageId: 'T4', groupMembers: [PEER] })
		pending.catch(() => {})
		await tick()
		assert.ok(h.state.trackedParked, 'distribution frame is parked')
		h.svc.dispose()
		h.svc.start()
		h.state.trackedParked()
		await assert.rejects(pending, hasCode('messages/disposed'))
		assert.equal(h.state.encryptGroups, 0, 'no stale encryptForGroup ran')
		assert.deepEqual(h.state.upserts, [])

		// T4b: the next generation re-distributes instead of
		// trusting a record the stale generation persisted.
		const before = h.sent.length
		const second = h.svc.send('120363@g.us', { text: 'hi2' }, { messageId: 'T4b', groupMembers: [PEER] })
		second.catch(() => {})
		await tick()
		if (h.state.trackedParked) {
			h.state.trackedParked()
		}

		await tick()
		if (h.state.trackedParked) {
			h.state.trackedParked()
		}

		const stored = await second
		assert.equal(stored.chatId, '120363@g.us')
		assert.deepEqual(
			h.sent.slice(before).map((node) => node.attrs?.to),
			[PEER, '120363@g.us'],
			'distribution frame precedes the group frame again'
		)
	} finally {
		h.svc.dispose()
	}

	// C4 control: a clean distribution is recorded, so the second
	// group send skips straight to the group frame.
	const control = makeHarness()
	try {
		await control.svc.send('120363@g.us', { text: 'hi' }, { messageId: 'C4', groupMembers: [PEER] })
		const before = control.sent.length
		await control.svc.send('120363@g.us', { text: 'hi2' }, { messageId: 'C4b', groupMembers: [PEER] })
		assert.deepEqual(
			control.sent.slice(before).map((node) => node.attrs?.to),
			['120363@g.us']
		)
	} finally {
		control.svc.dispose()
	}
})
