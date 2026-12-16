// fix325-coord2-tctoken-wiring.test.mjs — batch 3.0.25
// COORD2 item 90 (HB-1069), wiring slice: the tc-token
// manager G2 landed gains its send-path attachment — a 1:1
// send to a regular user triggers issuance (fire-and-forget
// beside the send verdict, failures observed on
// 'messages.tc-token-issuance-failed') and attaches the
// stored <tctoken> node; targeted presence stanzas attach
// the same node; the client composes the manager over the
// host's auth key/value store. Before this slice the manager
// existed but no stanza ever carried a token.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { KernelError } from '../dist/esm/kernel/errors.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { PresenceService } from '../dist/esm/services/presence.js'
import { buildOutgoing } from '../dist/esm/services/content.js'

const SELF = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const GROUP = '120363000001@g.us'
const TOKEN_BYTES = new Uint8Array([9, 8, 7, 6])
// HB-1069 addendum 5: the attach validator takes the load
// guard's live window, so the fixture token carries a
// current timestamp (a fixed 2023 stamp is expired).
const TOKEN_NODE = () => ({ tag: 'tctoken', attrs: { t: `${Math.floor(Date.now() / 1000)}` }, content: new Uint8Array(TOKEN_BYTES) })

const instantSleep = () => Promise.resolve()
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))

const waitFor = async (predicate, label) => {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (predicate()) {
			return
		}

		await new Promise((resolve) => setTimeout(resolve, 5))
	}

	throw new Error(`timed out waiting for ${label}`)
}

class StubSignal {
	async encryptForPeer(peerId, plaintext) {
		return { kind: 'pkmsg', body: plaintext }
	}

	async decryptFromPeer() {
		return buildOutgoing({ text: 'balasan' }).protoBytes
	}

	async processPeerBundle() {}

	async ownPreKeyBundle() {
		return { registrationId: 1, identityKey: new Uint8Array([1]), signedPreKey: { keyId: 1, publicKey: new Uint8Array([2]), signature: new Uint8Array([3]) }, preKey: { keyId: 1, publicKey: new Uint8Array([4]) } }
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async rotateGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 2 }
	}

	async processGroupDistribution() {}

	async encryptForGroup(groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		return buildOutgoing({ text: 'grup' }).protoBytes
	}

	async resetPeer() {}

	async identityKeyPair() {
		const out = new Uint8Array(33)
		out[0] = 5
		out.fill(12, 1)
		return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}
}

class FakePort {
	constructor(signal, meJid, tc = {}) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.meJid = meJid
		this.sent = []
		this.handlers = new Map()
		this.tc = tc
		this.issueCalls = []
		this.buildCalls = []
		if (tc.withPort !== false) {
			this.buildTcTokenNode = async (jid) => {
				this.buildCalls.push(jid)
				if (tc.buildError !== undefined) {
					throw tc.buildError
				}

				return tc.node === undefined ? TOKEN_NODE() : tc.node
			}
			this.issueTcTokenIfNeeded = async (jid) => {
				this.issueCalls.push(jid)
				if (tc.issueError !== undefined) {
					throw tc.issueError
				}

				return true
			}
		}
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

	state() {
		return 'registered'
	}

	creds() {
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}

	async query() {
		throw new Error('query is not used by these tests')
	}

	sendNode(node) {
		this.sent.push(node)
	}

	messagesTo(jid) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.to === jid)
	}
}

const makeMessages = (tc = {}) => {
	const signal = new StubSignal()
	const port = new FakePort(signal, SELF, tc)
	const bus = new TypedBus()
	const events = { issuanceFailed: [] }
	bus.on('messages.tc-token-issuance-failed', (event) => events.issuanceFailed.push(event))
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()
	return { signal, port, bus, events, service }
}

const tcChildOf = (stanza) => (Array.isArray(stanza.content) ? stanza.content.find((child) => child.tag === 'tctoken') : undefined)

test('item 90 wiring: a 1:1 send attaches the stored token and triggers issuance', async () => {
	const { port, service } = makeMessages()
	await service.send(B_JID, { text: 'halo' })
	const stanza = port.messagesTo(B_JID)[0]
	assert.ok(stanza, 'the message stanza departed')
	const tc = tcChildOf(stanza)
	assert.ok(tc, 'the stanza carries a <tctoken> child')
	assert.equal(tc.attrs.t, TOKEN_NODE().attrs.t)
	assert.deepEqual([...tc.content], [...TOKEN_BYTES], 'the token bytes ride verbatim')
	assert.deepEqual(port.issueCalls, [B_JID], 'issuance was triggered for the peer')
	assert.deepEqual(port.buildCalls, [B_JID], 'the attach read named the peer')
	service.dispose()
})

test('item 90 wiring: no stored token leaves the stanza unchanged (control)', async () => {
	const { port, service } = makeMessages({ node: null })
	await service.send(B_JID, { text: 'halo' })
	const stanza = port.messagesTo(B_JID)[0]
	assert.equal(tcChildOf(stanza), undefined, 'no token node attaches')
	assert.ok(stanza.content.some((child) => child.tag === 'enc'), 'the enc child is untouched')
	service.dispose()
})

test('item 90 wiring: a port without the tc-token surface sends exactly as before', async () => {
	const { port, service } = makeMessages({ withPort: false })
	await service.send(B_JID, { text: 'halo' })
	assert.equal(tcChildOf(port.messagesTo(B_JID)[0]), undefined)
	service.dispose()
})

test('item 90 wiring: group sends never attach a token', async () => {
	const { port, service } = makeMessages()
	await service.send(GROUP, { text: 'grup' }, { groupMembers: [B_JID] })
	const groupStanza = port.messagesTo(GROUP)[0]
	assert.ok(groupStanza, 'the group stanza departed')
	assert.equal(tcChildOf(groupStanza), undefined, 'no token on the group stanza')
	assert.equal(port.buildCalls.includes(GROUP), false, 'the attach read never named the group')
	service.dispose()
})

test('item 90 wiring: an issuance failure is observed and never fails the send', async () => {
	const { port, events, service } = makeMessages({ issueError: new KernelError('service/send-failed', 'issuance query failed') })
	const sent = await service.send(B_JID, { text: 'halo' })
	assert.ok(sent.id, 'the send resolved with its record')
	assert.ok(tcChildOf(port.messagesTo(B_JID)[0]), 'the stored token still attached')
	await waitFor(() => events.issuanceFailed.length === 1, 'the issuance failure is observed')
	assert.equal(events.issuanceFailed[0].chatId, B_JID)
	assert.equal(events.issuanceFailed[0].code, 'service/send-failed')
	service.dispose()
})

test('item 90 wiring: a malformed token node from the port attaches nothing and the send stands', async () => {
	const { port, service } = makeMessages({ node: { tag: 'tctoken', attrs: { t: 'bukan-angka' }, content: new Uint8Array([1]) } })
	await service.send(B_JID, { text: 'halo' })
	assert.equal(tcChildOf(port.messagesTo(B_JID)[0]), undefined, 'the malformed node never rides the stanza')
	service.dispose()
})

test('item 90 wiring: an attach-read failure degrades to a tokenless send', async () => {
	const { port, service } = makeMessages({ buildError: new Error('store down') })
	await service.send(B_JID, { text: 'halo' })
	assert.equal(tcChildOf(port.messagesTo(B_JID)[0]), undefined)
	service.dispose()
})

test('item 90 wiring: presence subscribe attaches the token; the global announce does not', async () => {
	const port = new FakePort(new StubSignal(), SELF)
	const presence = new PresenceService(port, new TypedBus())
	presence.start()
	await presence.presenceSubscribe(B_JID)
	const subscribe = port.sent.find((node) => node.tag === 'presence' && node.attrs.type === 'subscribe')
	assert.ok(subscribe, 'the subscribe stanza departed')
	const tc = tcChildOf(subscribe)
	assert.ok(tc, 'the subscribe carries the token node')
	assert.deepEqual([...tc.content], [...TOKEN_BYTES])

	await presence.sendPresenceUpdate('available')
	const announce = port.sent.find((node) => node.tag === 'presence' && node.attrs.type === 'available')
	assert.ok(announce, 'the announce stanza departed')
	assert.equal(tcChildOf(announce), undefined, 'the untargeted announce attaches nothing')

	await presence.sendPresenceUpdate('composing', B_JID)
	const chatstate = port.sent.find((node) => node.tag === 'chatstate')
	assert.ok(tcChildOf(chatstate), 'the targeted chatstate carries the token node')
	presence.dispose()
})

test('item 90 wiring: the client composes the manager over the auth store; without one the port answers absent', async () => {
	const entries = new Map()
	const store = {
		get: async (key) => entries.get(key),
		set: async (key, value) => entries.set(key, value)
	}
	const nowSeconds = Math.floor(Date.now() / 1000)
	entries.set(`tctoken:${B_JID}`, JSON.stringify({ token: btoa(String.fromCharCode(...TOKEN_BYTES)), timestamp: nowSeconds, senderTimestamp: nowSeconds }))

	const client = createClient({ url: 'wss://example.test/ws', tcTokenStore: store })
	const entry = await client.session.readTcToken(B_JID)
	assert.deepEqual([...entry.token], [...TOKEN_BYTES], 'the composed manager reads the stored token')
	const node = await client.session.buildTcTokenNode(B_JID)
	assert.equal(node.tag, 'tctoken')
	assert.equal(node.attrs.t, String(nowSeconds))
	assert.equal(await client.session.issueTcTokenIfNeeded(B_JID), false, 'a current-bucket token is not due')
	await client.end()

	const bare = createClient({ url: 'wss://example.test/ws' })
	assert.equal(await bare.session.readTcToken(B_JID), undefined, 'no store, no token read')
	assert.equal(await bare.session.buildTcTokenNode(B_JID), undefined, 'no store, no attach node')
	assert.equal(await bare.session.issueTcTokenIfNeeded(B_JID), false, 'no store, no issuance')
	await bare.end()
})

test('item 90 wiring: a tcTokenStore without live get/set refuses at client construction', () => {
	assert.throws(
		() => createClient({ url: 'wss://example.test/ws', tcTokenStore: { get: async () => undefined } }),
		(error) => typeof error?.code === 'string' && error.code.endsWith('bad-client-options'),
		'the malformed store is a config verdict, not a first-send failure'
	)
})
