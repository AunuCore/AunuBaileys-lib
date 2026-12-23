// fix1983 (HB-676 addendum 204): the send handoff judgement
// refused only false/null, so a primitive or array ack on
// either arm committed the send after one refused frame with
// no retry and no dead letter. A primitive/array ack now
// raises send-failed into the retry budget; void/object
// acks stay lawful. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const makeSvc = (portOver) => {
	const handlers = new Map()
	const frames = []
	const signal = {
		encryptForPeer: async (_peer, plaintext) => ({ kind: 'pkmsg', body: plaintext }),
		decryptFromPeer: async () => buildOutgoing({ text: 'balasan' }).protoBytes,
		processPeerBundle: async () => {},
		ownPreKeyBundle: async () => ({
			registrationId: 1,
			identityKey: new Uint8Array([1]),
			signedPreKey: { keyId: 1, publicKey: new Uint8Array([2]), signature: new Uint8Array([3]) },
			preKey: { keyId: 1, publicKey: new Uint8Array([4]) }
		}),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }),
		rotateGroupSession: async () => ({ distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 2 }),
		processGroupDistribution: async () => {},
		encryptForGroup: async (_group, plaintext) => plaintext,
		decryptFromGroup: async () => buildOutgoing({ text: 'grup' }).protoBytes,
		resetPeer: async () => {},
		peerSessionInfo: async () => ({ registrationId: 4242, baseKey: 'base-key' }),
		identityKeyPair: async () => {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(12, 1)
			return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
		},
		registrationId: async () => 4242
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) }
		},
		state: () => 'registered',
		creds: () => ({ me: { id: SELF } }),
		query: async () => {
			throw new Error('query is not used by these tests')
		},
		sendNode: (node) => {
			frames.push(node)
		},
		...portOver(frames)
	}
	const bus = new TypedBus()
	const deadLetters = []
	bus.on('messages.dead-letter', (e) => deadLetters.push(e))
	const svc = new MessagesService(port, bus, { sleep: async () => {} })
	svc.start()
	return { svc, frames, deadLetters }
}

const messageFrames = (frames) => frames.filter((node) => node.tag === 'message').length

for (const [label, portOver] of [
	['sync zero', (frames) => ({ sendNode: (node) => { frames.push(node); return 0 } })],
	['sync err-string', (frames) => ({ sendNode: (node) => { frames.push(node); return 'ERR' } })],
	['async array', (frames) => ({ sendNode: async (node) => { frames.push(node); return [] } })],
	['tracked true', (frames) => ({ sendNodeTracked: async (node) => { frames.push(node); return true } })]
]) {
	test(`fix1983: send handoff ack ${label} retries and dead-letters`, async () => {
		const h = makeSvc(portOver)
		await assert.rejects(
			() => h.svc.send(PEER, { text: 'halo' }),
			(err) => err.code === 'transport/send-failed'
		)
		assert.equal(messageFrames(h.frames), 5, 'the full retry budget ran')
		assert.equal(h.deadLetters.length, 1, 'the refused send dead-lettered observably')
		h.svc.dispose()
	})
}

test('fix1983 control: a void send ack resolves after one frame', async () => {
	const h = makeSvc(() => ({}))
	const sent = await h.svc.send(PEER, { text: 'halo' })
	assert.ok(sent.id)
	assert.equal(messageFrames(h.frames), 1)
	assert.equal(h.deadLetters.length, 0)
	h.svc.dispose()
})

test('fix1983 control: an object send ack resolves after one frame', async () => {
	const h = makeSvc((frames) => ({ sendNode: (node) => { frames.push(node); return {} } }))
	const sent = await h.svc.send(PEER, { text: 'halo' })
	assert.ok(sent.id)
	assert.equal(messageFrames(h.frames), 1)
	assert.equal(h.deadLetters.length, 0)
	h.svc.dispose()
})
