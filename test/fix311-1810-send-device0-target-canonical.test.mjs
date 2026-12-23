// fix311-1810 — HB-737 addendum 14: a group/newsletter send
// target spelled with an explicit device-0 suffix (123:0@g.us)
// framed and committed under the :0 spelling, splitting the
// chat identity from the bare form every read/receipt path
// uses. canonicalSendChatId now drops device 0 for group and
// newsletter targets. Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { SignalError } from '../dist/esm/kernel/errors.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME = '628111@s.whatsapp.net'
const B = '628222@s.whatsapp.net'

const makeService = () => {
	const signal = {
		encryptForPeer: async (_slot, pt) => ({ kind: 'msg', body: pt }),
		encryptForGroup: async (_g, pt) => pt,
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1, 0xaa]), keyId: 100 }),
		rotateGroupSession: async () => ({ distributionMessage: new Uint8Array([2, 0xbb]), keyId: 200 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => { throw new SignalError('no-session', 'unused') },
		decryptFromGroup: async () => { throw new SignalError('no-sender-key', 'unused') },
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => {
			const pub = (fill) => {
				const out = new Uint8Array(33)
				out[0] = 5
				out.fill(fill, 1)
				return out
			}
			return {
				signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
				preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10), privateKey: new Uint8Array(32).fill(11) } }]
			}
		},
		identityKeyPair: async () => {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(12, 1)
			return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
		},
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined
	}
	const bus = new TypedBus()
	const events = { retryNotFound: [] }
	bus.on('messages.retry-not-found', (e) => events.retryNotFound.push(e))
	const handlers = new Map()
	const sent = []
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (node) => { sent.push(node) }, // fix1983: void ack; push() number is a refused primitive ack
		query: async () => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		},
		creds: () => ({ me: { id: ME } })
	}
	const service = new MessagesService(port, bus, { sleep: async () => {} })
	service.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) handler(node)
	}
	const to = (jid) => sent.filter((n) => n.tag === 'message' && n.attrs.to === jid)
	return { service, events, sent, inject, to }
}

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i += 1) {
		if (predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timeout waiting ${label}`)
}

test('fix1810: a device-0 group target frames and commits under the bare group id', async () => {
	const h = makeService()
	try {
		const sent = await h.service.send('123:0@g.us', { text: 'halo grup' }, { groupMembers: [B] })
		assert.equal(sent.chatId, '123@g.us', 'the record keys on the bare group id')
		assert.equal(h.to('123@g.us').length, 1, 'the frame addresses the bare group id')
		assert.equal(h.to('123:0@g.us').length, 0, 'no frame addresses the :0 spelling')
	} finally {
		h.service.dispose()
	}
})

test('fix1810: a device-0 newsletter target frames and commits under the bare channel id', async () => {
	const h = makeService()
	try {
		const sent = await h.service.send('120363999:0@newsletter', { text: 'halo channel' })
		assert.equal(sent.chatId, '120363999@newsletter', 'the record keys on the bare channel id')
		assert.equal(h.to('120363999@newsletter').length, 1, 'the frame addresses the bare channel id')
		assert.equal(h.to('120363999:0@newsletter').length, 0, 'no frame addresses the :0 spelling')
	} finally {
		h.service.dispose()
	}
})
