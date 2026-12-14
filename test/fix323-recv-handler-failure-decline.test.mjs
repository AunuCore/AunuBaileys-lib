// HB-1035 addendum 17 (messages side, batch 3.0.23 adjudication):
// the notification, receipt, and server-ack subscriptions no
// longer swallow handler failures behind a clean ack — the
// notification catch and the non-retry receipt catch resolve
// ACK_DECLINED (server redelivers) and the server-ack handler
// returns its promise to the core handler-failure report. The
// handlers themselves are failure-isolated by design (guarded
// reads, isolated emits), so these branches are last-line
// defense; this file pins the reachable contract around them:
// valid stanzas still ack and emit exactly as before.
import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MessagesService } from '../dist/esm/services/messages.js'

const ME_JID = '628111@s.whatsapp.net'

class StubSignal {
	async encryptForPeer(_peerId, protoBytes) {
		return { kind: 'msg', body: protoBytes }
	}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 2, 3]), keyId: 42 }
	}

	async processPeerBundle() {}

	async processGroupDistribution() {}

	async ownPreKeyBundle() {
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
	}

	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}

	async resetPeer() {}

	async decryptFromPeer() {
		throw new Error('not used')
	}

	async decryptFromGroup() {
		throw new Error('not used')
	}
}

class FakePort {
	constructor() {
		this.signal = new StubSignal()
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = ME_JID
	}

	sendNode(node) {
		this.sent.push(node)
	}

	async query() {
		throw new Error('query is not used by these tests')
	}

	onNode(tag, handler) {
		let set = this.handlers.get(tag)
		if (!set) {
			set = new Set()
			this.handlers.set(tag, set)
		}

		set.add(handler)
		return () => set.delete(handler)
	}

	creds() {
		return { me: { id: ME_JID } }
	}

	handlerFor(tag) {
		return [...this.handlers.get(tag)][0]
	}
}

const makeService = (options = {}) => {
	const port = new FakePort()
	const bus = new TypedBus()
	const svc = new MessagesService(port, bus, { sleep: async () => {}, ...options })
	svc.start()
	return { port, bus, svc }
}

test('HB-1035 add. 17: a valid notification notice still acks and emits', async () => {
	const { port, bus, svc } = makeService({ viewOnceResend: true })
	try {
		const seen = []
		bus.on('messages.view-once-unavailable', (e) => seen.push(e))
		const handler = port.handlerFor('notification')
		const notice = {
			tag: 'notification',
			attrs: { type: 'view_once_unavailable_fanout', from: '628222@s.whatsapp.net', id: 'M1' },
			content: []
		}
		assert.equal(handler(notice), undefined)
		assert.equal(seen.length, 1)
		assert.equal(port.sent.filter((n) => n.tag === 'receipt').length, 1)
	} finally {
		svc.dispose()
	}
})

test('HB-1035 add. 17: a valid read receipt still acks and emits', async () => {
	const { port, bus, svc } = makeService()
	try {
		const seen = []
		bus.on('message-receipt.update', (e) => seen.push(e))
		const handler = port.handlerFor('receipt')
		const receipt = { tag: 'receipt', attrs: { from: '628222@s.whatsapp.net', id: 'M1', type: 'read' }, content: [] }
		assert.equal(await handler(receipt), undefined)
		assert.equal(seen.length, 1)
	} finally {
		svc.dispose()
	}
})

test('HB-1035 add. 17: a clean server ack resolves without surfacing', async () => {
	const { port, svc } = makeService()
	try {
		const handler = port.handlerFor('ack')
		const ack = { tag: 'ack', attrs: { class: 'message', from: '628222@s.whatsapp.net', id: 'M1' }, content: [] }
		assert.equal(await handler(ack), undefined)
	} finally {
		svc.dispose()
	}
})
