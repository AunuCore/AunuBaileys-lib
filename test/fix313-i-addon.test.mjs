// fix313-i-addon.test.mjs — Batch I regression tests for release
// 3.0.13: the wire half of the encrypted message-edit add-on
// (D-1475-A). The proto parser now records Message field 82
// (SecretEncryptedMessage: targetMessageKey 1, encPayload 2,
// encIv 3, secretEncType 4, remoteKeyId 5 — layout taken from the
// clean reference schema), the builder encodes the same layout
// (generate<->relay parity, invariant D), and a stanza whose
// content is only this add-on now flows through the ordinary
// receive pipeline into the already-wired processEncryptedEdit
// hook: a good edit surfaces as 'messages.update', a bad secret as
// 'messages.decrypt-failure', and the pipeline keeps running.

import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { readProtoFields } from '../dist/esm/kernel/session/proto.js'
import { buildOutgoing } from '../dist/esm/services/content.js'
import { deriveMessageEditKey, isEncryptedMessageEdit } from '../dist/esm/services/message-edit.js'
import { buildMessageProto, contentKindOf, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const CHAT = '628111@s.whatsapp.net'
const EDITOR = '628222@s.whatsapp.net'
const ORIGINAL_ID = 'ORIGMSG1'
const SECRET = new Uint8Array(32).fill(0x5a)
const IV = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
const enc = new TextEncoder()

// ---- proto round-trip + golden -------------------------------------------------

const addonContent = (overrides = {}) => ({
	secretEncryptedMessage: {
		targetMessageKey: { chat: CHAT, id: ORIGINAL_ID, fromMe: false, participant: EDITOR },
		encPayload: new Uint8Array([0x21, 0x22, 0x23, 0x24, 0x25]),
		encIv: IV,
		secretEncType: 2,
		remoteKeyId: 'REMOTE-KEY-1',
		...overrides
	}
})

test('field 82: build -> parse round-trips the secret-encrypted add-on node identically', () => {
	const content = addonContent()
	assert.equal(contentKindOf(content), 'secretEncryptedMessage')
	const parsed = parseMessageProto(buildMessageProto(content))
	assert.deepEqual(parsed.content, content)
})

test('field 82 golden: the built bytes carry field 82 as a length-delimited (wire type 2) field', () => {
	const bytes = buildMessageProto(addonContent())
	// Tag of field 82 / wire type 2 is (82 << 3) | 2 = 658, whose
	// varint form is exactly [0x92, 0x05]; the fixture bytes are
	// chosen so the pair cannot occur inside any payload.
	let tagAt = -1
	for (let i = 0; i + 1 < bytes.length; i++) {
		if (bytes[i] === 0x92 && bytes[i + 1] === 0x05) {
			tagAt = i
			break
		}
	}

	assert.ok(tagAt >= 0, 'the field-82 tag varint [0x92, 0x05] is present in the built bytes')
	const fields = readProtoFields(bytes)
	const field82 = fields.find((field) => field.field === 82)
	assert.ok(field82, 'a field numbered 82 is present')
	assert.equal(field82.wire, 2, 'field 82 is length-delimited')
	assert.ok(field82.bytes instanceof Uint8Array && field82.bytes.length > 0)
})

test('field 82: only the facets present on the wire are filled', () => {
	const parsed = parseMessageProto(
		buildMessageProto({ secretEncryptedMessage: { targetMessageKey: { chat: CHAT, id: ORIGINAL_ID }, secretEncType: 2 } })
	)
	assert.deepEqual(parsed.content, {
		secretEncryptedMessage: { targetMessageKey: { chat: CHAT, id: ORIGINAL_ID }, secretEncType: 2 }
	})
})

test('field 82 control: secretEncType 4 (POLL_EDIT) parses as a node but is not a message edit', () => {
	const parsed = parseMessageProto(buildMessageProto(addonContent({ secretEncType: 4 })))
	assert.equal(contentKindOf(parsed.content), 'secretEncryptedMessage')
	assert.equal(parsed.content.secretEncryptedMessage.secretEncType, 4)
	assert.equal(isEncryptedMessageEdit(parsed.content), false)
	const editParsed = parseMessageProto(buildMessageProto(addonContent()))
	assert.equal(isEncryptedMessageEdit(editParsed.content), true)
})

// ---- service harness (fix313-a style, trimmed) -----------------------------------

const SELF = '628111@s.whatsapp.net'
const instantSleep = () => Promise.resolve()
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (predicate, label) => {
	for (let attempt = 0; attempt < 600; attempt++) {
		if (predicate()) return
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
	throw new Error(`timed out waiting for ${label}`)
}
const pub33 = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}

class StubSignal {
	constructor() {
		this.resetPeerIds = []
		this.decryptBehavior = undefined
	}

	async resetPeer(peerId) {
		this.resetPeerIds.push(peerId)
	}

	async peerSessionInfo() {
		return undefined
	}

	async encryptForPeer(_peerId, plaintext) {
		return { kind: 'msg', body: plaintext }
	}

	async decryptFromPeer(_peerId, _kind, body) {
		if (this.decryptBehavior !== undefined) {
			return this.decryptBehavior(body)
		}

		return buildOutgoing({ text: 'balasan' }).protoBytes
	}

	async processPeerBundle() {}

	async ownPreKeyBundle() {
		return {
			signedPreKey: { keyId: 1, keyPair: { publicKey: pub33(7), privateKey: new Uint8Array(32).fill(8) }, signature: new Uint8Array(64).fill(9) },
			preKeys: [{ keyId: 2, keyPair: { publicKey: pub33(10), privateKey: new Uint8Array(32).fill(11) } }]
		}
	}

	async identityKeyPair() {
		return { publicKey: pub33(12), privateKey: new Uint8Array(32).fill(13) }
	}

	async registrationId() {
		return 4242
	}

	async createGroupSession() {
		return { distributionMessage: new Uint8Array([1, 0xaa, 0x55]), keyId: 1 }
	}

	async processGroupDistribution() {}

	async encryptForGroup(_groupId, plaintext) {
		return plaintext
	}

	async decryptFromGroup() {
		return buildOutgoing({ text: 'grup' }).protoBytes
	}
}

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.meJid = meJid
		this.sent = []
		this.handlers = new Map()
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

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	async sendNode(node) {
		this.sent.push(node)
	}

	async sendNodeTracked(node) {
		this.sent.push(node)
	}
}

const makeService = (store = new MemoryMessageStore()) => {
	const signal = new StubSignal()
	const port = new FakePort(signal, SELF)
	const bus = new TypedBus()
	const events = { updates: [], decryptFailure: [], upserts: [] }
	bus.on('messages.update', (event) => events.updates.push(event))
	bus.on('messages.decrypt-failure', (event) => events.decryptFailure.push(event))
	bus.on('messages.upsert', (event) => events.upserts.push(event))
	const service = new MessagesService(port, bus, { store, sleep: instantSleep })
	service.start()
	return { signal, port, events, service, store }
}

const msgNode = (from, id, kind = 'msg') => ({
	tag: 'message',
	attrs: { from, id, type: 'text' },
	content: [{ tag: 'enc', attrs: { v: '2', type: kind }, content: enc.encode(id) }]
})

/** Encrypt a replacement message exactly as a peer's edit add-on would carry it. */
const encryptReplacement = (secret, text) => {
	const key = deriveMessageEditKey(secret, ORIGINAL_ID, EDITOR, EDITOR)
	const plaintext = buildMessageProto({ text })
	const cipher = createCipheriv('aes-256-gcm', Buffer.from(key), Buffer.from(IV))
	const body = Buffer.concat([cipher.update(Buffer.from(plaintext)), cipher.final()])
	return new Uint8Array(Buffer.concat([body, cipher.getAuthTag()]))
}

const addonProtoBytes = (secret, text = 'isi hasil edit') =>
	buildMessageProto({
		secretEncryptedMessage: {
			targetMessageKey: { chat: EDITOR, id: ORIGINAL_ID },
			encPayload: encryptReplacement(secret, text),
			encIv: IV,
			secretEncType: 2
		}
	})

const seedOriginal = (store, secret) => {
	store.upsert(EDITOR, {
		id: ORIGINAL_ID,
		chatId: EDITOR,
		from: EDITOR,
		fromMe: false,
		content: { text: 'pesan asli' },
		timestamp: 1_700_000_000_000,
		messageSecret: secret
	})
}

// ---- end-to-end receive ------------------------------------------------------------

test('e2e: an encrypted edit add-on stanza surfaces the decrypted replacement as messages.update', async () => {
	const { signal, port, events, service, store } = makeService()
	seedOriginal(store, SECRET)
	signal.decryptBehavior = () => addonProtoBytes(SECRET)
	port.inject(msgNode(EDITOR, 'EDIT-1'))
	await waitFor(() => events.updates.length === 1, 'messages.update emitted')
	await settle()
	assert.equal(events.updates.length, 1)
	const update = events.updates[0]?.updates?.[0]
	assert.ok(update)
	assert.equal(update.key.id, ORIGINAL_ID, 'the update targets the original message id')
	assert.equal(update.key.chatId, EDITOR)
	assert.deepEqual(update.message, { text: 'isi hasil edit' }, 'the update carries the decrypted replacement content')
	// The add-on stanza itself committed as an ordinary message.
	assert.equal(events.upserts.length, 1)
	assert.equal(contentKindOf(events.upserts[0]?.message?.content), 'secretEncryptedMessage')
	assert.equal(events.decryptFailure.length, 0)
	service.dispose()
})

test('e2e: a wrong original secret surfaces messages.decrypt-failure and the pipeline keeps running', async () => {
	const { signal, port, events, service, store } = makeService()
	// The store record carries a DIFFERENT secret than the add-on
	// was encrypted under: GCM authentication must fail inside the
	// hook, never crash the receive pipeline.
	seedOriginal(store, new Uint8Array(32).fill(0x99))
	let calls = 0
	signal.decryptBehavior = () => {
		calls += 1
		if (calls === 1) {
			return addonProtoBytes(SECRET)
		}

		return buildOutgoing({ text: 'pesan lanjutan' }).protoBytes
	}
	port.inject(msgNode(EDITOR, 'EDIT-BAD'))
	await waitFor(() => events.decryptFailure.length === 1, 'decrypt failure emitted')
	await settle()
	assert.equal(events.updates.length, 0, 'no update is surfaced for an unauthenticated edit')
	assert.equal(events.decryptFailure[0]?.code, 'messages/message-edit-decrypt-failed')
	assert.equal(events.decryptFailure[0]?.id, 'EDIT-BAD')
	// The pipeline is alive: a following ordinary message commits.
	port.inject(msgNode(EDITOR, 'FOLLOW-1'))
	await waitFor(() => events.upserts.some((event) => event.message?.id === 'FOLLOW-1'), 'follow-up message committed')
	service.dispose()
})
