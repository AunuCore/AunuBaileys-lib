// fix1283 (HB-609 addendum 126): the enc candidate cap counted
// pre-decrypt validation skips as attempts — 16 type-less enc
// nodes exhausted the cap and a genuine 17th candidate was
// never tried. Validation skips now spend a separate examined
// budget; the attempt cap binds at the decrypt itself.

import assert from 'node:assert/strict'
import test from 'node:test'

import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { TypedBus } from '../dist/esm/bus/index.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'

const makeSvc = (signal) => {
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	const handlers = new Map()
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: () => {},
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: ME } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	const inject = async (stanza) => {
		let result
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) result = await h(stanza)
		return result
	}
	return { svc, events, inject }
}

const baseSignal = (over) => ({
	encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
	encryptForGroup: async () => new Uint8Array([1]),
	createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
	processPeerBundle: async () => {},
	decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
	decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
	processGroupDistribution: async () => {},
	resetPeer: async () => {},
	ownPreKeyBundle: async () => ({}),
	identityKeyPair: async () => ({}),
	registrationId: async () => 1,
	peerSessionInfo: async () => undefined,
	...over
})

const msgStanza = (id, content) => ({ tag: 'message', attrs: { from: PEER, id, type: 'text' }, content })
const enc = (type, body) => ({ tag: 'enc', attrs: { type }, content: body })
const junkNoType = (count) => Array.from({ length: count }, () => ({ tag: 'enc', attrs: {}, content: new Uint8Array([9]) }))

test('fix1283: 16 type-less junk encs no longer shadow a genuine 17th candidate', async () => {
	const bodies = []
	const signal = baseSignal({
		decryptFromPeer: async (_peer, _kind, body) => {
			bodies.push(body[0])
			if (body[0] === 7) return buildMessageProto({ text: 'halo' })
			throw new SignalError('decrypt-failed', 'decrypt-failed')
		}
	})
	const h = makeSvc(signal)
	await h.inject(msgStanza('T1', [...junkNoType(16), enc('msg', new Uint8Array([7]))]))
	assert.equal(h.events.upserts.length, 1)
	assert.deepEqual(bodies, [7])
	h.svc.dispose()
})

test('fix1283: many more validation skips still yield to the genuine candidate', async () => {
	const bodies = []
	const signal = baseSignal({
		decryptFromPeer: async (_peer, _kind, body) => {
			bodies.push(body[0])
			if (body[0] === 7) return buildMessageProto({ text: 'halo' })
			throw new SignalError('decrypt-failed', 'decrypt-failed')
		}
	})
	const h = makeSvc(signal)
	await h.inject(msgStanza('T2', [...junkNoType(100), enc('msg', new Uint8Array([7]))]))
	assert.equal(h.events.upserts.length, 1)
	assert.deepEqual(bodies, [7])
	h.svc.dispose()
})

test('fix1283 control: the decrypt-attempt cap still binds genuine decrypt failures', async () => {
	const bodies = []
	const signal = baseSignal({
		decryptFromPeer: async (_peer, _kind, body) => {
			bodies.push(body[0])
			if (body[0] === 7) return buildMessageProto({ text: 'halo' })
			throw new SignalError('decrypt-failed', 'decrypt-failed')
		}
	})
	const h = makeSvc(signal)
	// Distinct bodies: identical copies dedupe (fix1839) and
	// spend only the examined budget, not the attempt cap.
	const garbage = Array.from({ length: 16 }, (_v, i) => enc('msg', new Uint8Array([10 + i])))
	await h.inject(msgStanza('C1', [...garbage, enc('msg', new Uint8Array([7]))]))
	// 16 real decrypt attempts exhaust the attempt cap; the 17th
	// candidate is not attempted. (decrypt-failed may stop the
	// walk earlier if it is not a retry code — either way the
	// genuine tail is not decrypted past the cap.)
	assert.ok(!bodies.includes(7), `bodies=${bodies.join(',')}`)
	assert.equal(h.events.upserts.length, 0)
	h.svc.dispose()
})
