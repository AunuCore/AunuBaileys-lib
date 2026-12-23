// fix2023 (HB-676 addendum 224): the retry backoff sleep
// ack was awaited without judgement, so a sleep answering
// false/null or any primitive, array, or object without
// waiting read as slept and the retry departed without its
// backoff. Only a void ack is lawful now; a non-void ack
// takes the backoff-failed path like a throw. Offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'

const makeSvc = ({ sleepAck, failFirstFrame = true }) => {
	const frames = []
	let attempts = 0
	let sleeps = 0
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
		onNode: () => () => {},
		state: () => 'registered',
		creds: () => ({ me: { id: SELF } }),
		query: async () => {
			throw new Error('query is not used by these tests')
		},
		sendNode: (node) => {
			attempts += 1
			if (failFirstFrame && attempts === 1) {
				throw new Error('transient frame failure')
			}
			frames.push(node)
		}
	}
	const bus = new TypedBus()
	const deadLetters = []
	bus.on('messages.dead-letter', (e) => deadLetters.push(e))
	const svc = new MessagesService(port, bus, {
		sleep: async () => {
			sleeps += 1
			return sleepAck
		}
	})
	svc.start()
	return { svc, frames, deadLetters, attempts: () => attempts, sleeps: () => sleeps }
}

for (const [label, ack] of [
	['false', false],
	['null', null],
	['zero', 0],
	['empty-string', ''],
	['err-string', 'ERR'],
	['true', true],
	['nan', Number.NaN],
	['array', []],
	['object', {}]
]) {
	test(`fix2023: a backoff sleep ack of ${label} fails backoff-failed, no retry frame`, async () => {
		const h = makeSvc({ sleepAck: ack })
		try {
			await assert.rejects(
				() => h.svc.send(PEER, { text: 'halo' }),
				(err) => err.code === 'messages/backoff-failed'
			)
			assert.equal(h.attempts(), 1, 'the retry never departed without its backoff')
			assert.equal(h.sleeps(), 1)
			assert.equal(h.deadLetters.length, 1, 'the refused backoff dead-letters observably')
		} finally {
			h.svc.dispose()
		}
	})
}

test('fix2023 control: a void sleep ack backs off and the retry departs', async () => {
	const h = makeSvc({ sleepAck: undefined })
	try {
		const sent = await h.svc.send(PEER, { text: 'halo' })
		assert.ok(sent.id)
		assert.equal(h.attempts(), 2, 'one failed frame, one retry after the backoff')
		assert.equal(h.sleeps(), 1)
		assert.equal(h.deadLetters.length, 0)
	} finally {
		h.svc.dispose()
	}
})
