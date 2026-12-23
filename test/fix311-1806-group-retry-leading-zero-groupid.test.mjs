// fix311-1806 — HB-849 addendum 37: a group retry receipt
// naming the group with leading zeros (00123@g.us) missed the
// distribution record keyed under the canonical 123@g.us and
// answered distribution-record-missing without re-supplying.
// The receipt group id now canonicalises before the lookup.
// Fully offline.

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

test('fix1806: a leading-zero group retry receipt finds the distribution record', async () => {
	const h = makeService()
	try {
		const sent = await h.service.send('123@g.us', { text: 'first' }, { groupMembers: [B] })
		assert.equal(h.to(B).length, 1, 'the member was supplied on the send')
		h.inject({ tag: 'receipt', attrs: { from: B, to: '00123@g.us', id: sent.id, type: 'retry', participant: B } })
		await waitFor(() => h.to(B).length === 2, 'distribution re-supplied to the member')
		assert.equal(h.events.retryNotFound.length, 0, 'no distribution-record-missing refusal')
	} finally {
		h.service.dispose()
	}
})

test('fix1806 control: an uncanonicalisable group spelling stays observable record-missing', async () => {
	const h = makeService()
	try {
		await h.service.send('123@g.us', { text: 'first' }, { groupMembers: [B] })
		h.inject({ tag: 'receipt', attrs: { from: B, to: 'abc@g.us', id: 'X1', type: 'retry', participant: B } })
		await waitFor(() => h.events.retryNotFound.length === 1, 'record-missing event')
		assert.equal(h.events.retryNotFound[0].reason, 'distribution-record-missing')
		assert.equal(h.to(B).length, 1, 'no re-supply for a stranger group')
	} finally {
		h.service.dispose()
	}
})
