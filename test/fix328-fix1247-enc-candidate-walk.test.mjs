// fix1247 (HB-609 add. 125): the first byte-carrying enc pinned the
// decrypt, so a garbage or bogus-type enc shadowing a valid sibling
// dead-lettered a decryptable message and took the strike.
import assert from 'node:assert/strict'
import test from 'node:test'
import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const err = (suffix) => new SignalError(suffix, suffix)

const makeSvc = (signal) => {
	const bus = new TypedBus()
	const events = { upserts: [], decryptFailure: [] }
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	const handlers = new Map()
	const sent = []
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (n) => { sent.push(n) },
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
		for (const h of [...(handlers.get(stanza.tag) ?? [])]) await h(stanza)
	}
	return { svc, events, sent, inject }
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

const runCase = async (stanza) => {
	const bodies = []
	const signal = baseSignal({
		decryptFromPeer: async (_peer, kind, body) => {
			bodies.push(body[0])
			if (kind !== 'msg' && kind !== 'pkmsg') throw err('unsupported-kind')
			if (body[0] === 7) return buildMessageProto({ text: 'halo' })
			throw err('decrypt-failed')
		}
	})
	const h = makeSvc(signal)
	try {
		await h.inject(stanza)
		return {
			upserts: h.events.upserts.length,
			failures: h.events.decryptFailure.map((e) => e.code),
			bodies: [...bodies]
		}
	} finally {
		h.svc.dispose()
	}
}

test('fix1247 garbage enc before a valid sibling decrypts the sibling', async () => {
	const r = await runCase(msgStanza('F1247T', [enc('msg', new Uint8Array([9, 9])), enc('msg', new Uint8Array([7, 7, 7]))]))
	assert.equal(r.upserts, 1)
	assert.deepEqual(r.failures, [])
	assert.deepEqual(r.bodies, [9, 9, 7])
})

test('fix1247 bogus-type enc before a valid sibling decrypts the sibling', async () => {
	const r = await runCase(msgStanza('F1247T2', [enc('zzz', new Uint8Array([9, 9])), enc('msg', new Uint8Array([7, 7, 7]))]))
	assert.equal(r.upserts, 1)
	assert.deepEqual(r.failures, [])
	assert.deepEqual(r.bodies, [9, 7])
})

test('fix1247 control: a single valid enc decrypts as before', async () => {
	const r = await runCase(msgStanza('F1247C', [enc('msg', new Uint8Array([7, 7, 7]))]))
	assert.equal(r.upserts, 1)
	assert.deepEqual(r.failures, [])
})

test('fix1247 control: a non-bytes enc before a valid sibling is skipped as before', async () => {
	const r = await runCase(msgStanza('F1247C2', [{ tag: 'enc', attrs: { type: 'msg' }, content: 'not-bytes' }, enc('msg', new Uint8Array([7, 7, 7]))]))
	assert.equal(r.upserts, 1)
	assert.deepEqual(r.failures, [])
})

test('fix1247 all candidates failing keeps one failure verdict from the last candidate', async () => {
	const r = await runCase(msgStanza('F1247A', [enc('msg', new Uint8Array([9])), enc('msg', new Uint8Array([8]))]))
	assert.equal(r.upserts, 0)
	assert.equal(r.failures.length, 1)
	assert.deepEqual(r.bodies, [9, 9, 8, 8])
})
