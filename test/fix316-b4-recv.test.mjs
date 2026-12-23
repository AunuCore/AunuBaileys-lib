// fix316-b4-recv.test.mjs — HB-698 add. 24 + HB-1018 add. 10
// regression tests (run-2574 facets).
//
// Dispose residue on the receive path: the signal committed-check
// and the bot-only durable-check sent the owed receipt after
// dispose, commit-failed / retry-store-failed / bot decrypt-failure
// emits landed from a dead service. Whitespace residue: newsletter
// server_id, group-retry id, media-retry rmr attrs, readMessages
// chat/ids, the encrypted-edit store lookup, PDO resend keys and
// the message-edit key derivation all passed length-only guards
// as ghost values.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { decryptMessageEdit, deriveMessageEditKey } from '../dist/esm/services/message-edit.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { buildPdoResendKeys } from '../dist/esm/services/pdo-resend.js'

const PEER = '628222@s.whatsapp.net'
const ME = '628111@s.whatsapp.net'
const GROUP = '120207000000000000@g.us'
const NEWS = '120363000000000000@newsletter'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const throwsCode = (fn, code) => assert.throws(fn, (err) => err.code === code, `expected ${code}`)

const makeHarness = (options = {}, signalOverrides = {}) => {
	const bus = new TypedBus()
	const events = []
	for (const name of [
		'messages.upsert',
		'messages.decrypt-failure',
		'messages.commit-failed',
		'messages.retry-not-found',
		'messages.retry-store-failed',
		'messages.media-update'
	]) {
		bus.on(name, (p) => events.push({ name, payload: p }))
	}
	const sent = []
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => ({ kind: 'skmsg', body: new Uint8Array([1]) }),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 1 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'halo' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'halo' }),
		resetPeer: async () => {},
		processGroupDistribution: async () => {},
		ownPreKeyBundle: async () => {
			throw new Error('unused')
		},
		identityKeyPair: async () => {
			throw new Error('unused')
		},
		registrationId: async () => 1,
		...signalOverrides
	}
	const handlers = new Map()
	const port = {
		signal,
		identity: new IdentityMap(),
		sendNode: (node) => { sent.push(node) }, // fix2002: void ack; push() number is a refused primitive ack
		creds: () => ({ me: { id: ME } }),
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) {
				handlers.set(tag, new Set())
			}
			handlers.get(tag).add(handler)
			return () => { handlers.get(tag).delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
		}
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, ...options })
	svc.start()
	const inject = (node) => {
		for (const handler of [...(handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}
	return { svc, events, sent, inject }
}
const enc = (attrs) => ({
	tag: 'message',
	attrs,
	content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([9]) }]
})
const receipts = (h) => h.sent.filter((node) => node.tag === 'receipt')
const named = (h, name) => h.events.filter((entry) => entry.name === name)

test('HB-698 add. 24: dispose during the signal committed-check sends no receipt', async () => {
	for (const disposeMid of [false, true]) {
		let release
		const gate = new Promise((resolve) => {
			release = resolve
		})
		const store = {
			get: () => undefined,
			getInbound: () =>
				gate.then(() => ({ id: 'M1', chatId: PEER, from: PEER, fromMe: false, content: { text: 'x' }, timestamp: 1 })),
			upsert: () => {}
		}
		const h = makeHarness({ store })
		h.inject(enc({ from: PEER, id: 'M1' }))
		await sleep(25)
		if (disposeMid) {
			h.svc.dispose()
		}
		release()
		await sleep(30)
		assert.equal(receipts(h).length, disposeMid ? 0 : 1, `disposeMid=${disposeMid}`)
		h.svc.dispose()
	}
})

test('HB-698 add. 24: dispose during the bot-only durable-check sends no receipt', async () => {
	for (const disposeMid of [false, true]) {
		let release
		const gate = new Promise((resolve) => {
			release = resolve
		})
		const store = {
			get: () => undefined,
			getInbound: () =>
				gate.then(() => ({
					id: 'B1',
					chatId: PEER,
					from: PEER,
					fromMe: false,
					content: { text: 'x' },
					timestamp: 1,
					botMsmsg: true
				})),
			upsert: () => {}
		}
		const h = makeHarness({ store })
		h.inject({ tag: 'message', attrs: { from: PEER, id: 'B1' }, content: [{ tag: 'msmsg', attrs: {}, content: new Uint8Array([7]) }] })
		await sleep(25)
		if (disposeMid) {
			h.svc.dispose()
		}
		release()
		await sleep(30)
		assert.equal(receipts(h).length, disposeMid ? 0 : 1, `disposeMid=${disposeMid}`)
		h.svc.dispose()
	}
})

test('HB-698 add. 24: dispose during a commit await suppresses commit-failed', async () => {
	// Signal path.
	for (const disposeMid of [false, true]) {
		let rejectGate
		const gate = new Promise((_, reject) => {
			rejectGate = reject
		})
		const store = { get: () => undefined, getInbound: () => undefined, upsert: () => gate }
		const h = makeHarness({ store })
		h.inject(enc({ from: PEER, id: 'M2' }))
		await sleep(25)
		if (disposeMid) {
			h.svc.dispose()
		}
		rejectGate(new Error('db down'))
		await sleep(30)
		assert.equal(named(h, 'messages.commit-failed').length, disposeMid ? 0 : 1, `signal disposeMid=${disposeMid}`)
		h.svc.dispose()
	}
	// Newsletter plaintext path.
	for (const disposeMid of [false, true]) {
		let rejectGate
		const gate = new Promise((_, reject) => {
			rejectGate = reject
		})
		const store = { get: () => undefined, getInbound: () => undefined, upsert: () => gate }
		const h = makeHarness({ store })
		h.inject({
			tag: 'message',
			attrs: { from: NEWS, id: 'N2', server_id: 'SRV2' },
			content: [{ tag: 'plaintext', attrs: {}, content: buildMessageProto({ text: 'post' }) }]
		})
		await sleep(25)
		if (disposeMid) {
			h.svc.dispose()
		}
		rejectGate(new Error('db down'))
		await sleep(30)
		assert.equal(named(h, 'messages.commit-failed').length, disposeMid ? 0 : 1, `newsletter disposeMid=${disposeMid}`)
		h.svc.dispose()
	}
})

test('HB-698 add. 24: dispose during the retry lookup suppresses retry-store-failed', async () => {
	for (const disposeMid of [false, true]) {
		let rejectGate
		const gate = new Promise((_, reject) => {
			rejectGate = reject
		})
		const store = { get: () => gate, getInbound: () => undefined, upsert: () => {} }
		const h = makeHarness({ store })
		h.inject({ tag: 'receipt', attrs: { from: PEER, id: 'R1', type: 'retry' }, content: [] })
		await sleep(25)
		if (disposeMid) {
			h.svc.dispose()
		}
		rejectGate(new Error('db down'))
		await sleep(30)
		assert.equal(named(h, 'messages.retry-store-failed').length, disposeMid ? 0 : 1, `disposeMid=${disposeMid}`)
		h.svc.dispose()
	}
})

test('HB-698 add. 24: dispose during the bot secret resolution suppresses decrypt-failure', async () => {
	for (const disposeMid of [false, true]) {
		let release
		const gate = new Promise((resolve) => {
			release = resolve
		})
		const store = { get: () => undefined, getInbound: () => undefined, upsert: () => {} }
		const h = makeHarness({ store, botMessageSecret: () => gate.then(() => new Uint8Array(32).fill(3)) })
		h.inject({
			tag: 'message',
			attrs: { from: PEER, id: 'B2' },
			content: [{ tag: 'msmsg', attrs: {}, content: new Uint8Array([7, 7, 7]) }]
		})
		await sleep(25)
		if (disposeMid) {
			h.svc.dispose()
		}
		release()
		await sleep(30)
		assert.equal(named(h, 'messages.decrypt-failure').length, disposeMid ? 0 : 1, `disposeMid=${disposeMid}`)
		h.svc.dispose()
	}
})

test('HB-1018 add. 10: whitespace newsletter server_id falls back to the stanza id', async () => {
	for (const [serverId, expectedId] of [
		['a b', 'N1'],
		[' ', 'N1'],
		['SRV1', 'SRV1']
	]) {
		const upserts = []
		const store = {
			get: () => undefined,
			getInbound: () => undefined,
			upsert: (chat, message) => upserts.push(`${chat}/${message.id}`)
		}
		const h = makeHarness({ store })
		h.inject({
			tag: 'message',
			attrs: { from: NEWS, id: 'N1', server_id: serverId },
			content: [{ tag: 'plaintext', attrs: {}, content: buildMessageProto({ text: 'post' }) }]
		})
		await sleep(30)
		assert.deepEqual(upserts, [`${NEWS}/${expectedId}`], `server_id ${JSON.stringify(serverId)}`)
		h.svc.dispose()
	}
})

test('HB-1018 add. 10: whitespace group-retry id is no id, like the 1:1 branch', async () => {
	for (const [id, expectedId] of [
		[' ', ''],
		['a b', ''],
		['G1', 'G1']
	]) {
		const h = makeHarness({ store: { get: () => undefined, getInbound: () => undefined, upsert: () => {} } })
		h.inject({ tag: 'receipt', attrs: { from: GROUP, participant: PEER, id, type: 'retry' }, content: [] })
		await sleep(30)
		const notFound = named(h, 'messages.retry-not-found')
		assert.equal(notFound.length, 1, `id ${JSON.stringify(id)}`)
		assert.equal(notFound[0].payload.messageId, expectedId, `id ${JSON.stringify(id)}`)
		h.svc.dispose()
	}
})

test('HB-1018 add. 10: whitespace media-retry rmr attrs are dropped from the update', async () => {
	const h = makeHarness({ store: { get: () => undefined, getInbound: () => undefined, upsert: () => {} } })
	h.inject({
		tag: 'receipt',
		attrs: { from: PEER, id: 'MR1', type: 'mediaretry' },
		content: [{ tag: 'rmr', attrs: { direct_path: 'a b', ' ': 'x', ok: 'v' }, content: new Uint8Array([1]) }]
	})
	await sleep(30)
	const updates = named(h, 'messages.media-update')
	assert.equal(updates.length, 1)
	const update = updates[0].payload.updates[0]
	assert.equal(update.ok, 'v')
	assert.equal('direct_path' in update, false)
	assert.equal(' ' in update, false)
	h.svc.dispose()
	// Control: a normal direct_path still rides along.
	const control = makeHarness({ store: { get: () => undefined, getInbound: () => undefined, upsert: () => {} } })
	control.inject({
		tag: 'receipt',
		attrs: { from: PEER, id: 'MR2', type: 'mediaretry' },
		content: [{ tag: 'rmr', attrs: { direct_path: '/v/path' }, content: new Uint8Array([1]) }]
	})
	await sleep(30)
	assert.equal(named(control, 'messages.media-update')[0].payload.updates[0].direct_path, '/v/path')
	control.svc.dispose()
})

test('HB-1018 add. 10: readMessages refuses whitespace chat and ids', () => {
	const store = {
		get: (chatId, id) => ({ id, chatId, from: PEER, fromMe: false, content: { text: 'x' }, timestamp: 1 }),
		getInbound: (chatId, id) => ({ id, chatId, from: PEER, fromMe: false, content: { text: 'x' }, timestamp: 1 }),
		upsert: () => {}
	}
	const h = makeHarness({ store })
	throwsCode(() => h.svc.readMessages(' ', [' ']), 'messages/invalid-input')
	throwsCode(() => h.svc.readMessages('a b', ['M9']), 'messages/invalid-input')
	throwsCode(() => h.svc.readMessages(PEER, [' ']), 'messages/invalid-input')
	throwsCode(() => h.svc.readMessages(PEER, ['a b']), 'messages/invalid-input')
	// Controls: empty id was already refused; a normal read still sends.
	throwsCode(() => h.svc.readMessages(PEER, ['']), 'messages/invalid-input')
	assert.equal(h.svc.readMessages(PEER, ['M9']), 1)
	assert.equal(receipts(h).length, 1)
	assert.equal(receipts(h)[0].attrs.to, PEER)
	assert.equal(receipts(h)[0].attrs.id, 'M9')
	h.svc.dispose()
})

test('HB-1018 add. 10: whitespace encrypted-edit target id never reaches the store lookup', async () => {
	for (const whitespaceId of [false, true]) {
		const editProto = buildMessageProto({
			secretEncryptedMessage: {
				targetMessageKey: { chat: PEER, id: 'ORIG1' },
				encPayload: new Uint8Array([1, 2, 3]),
				encIv: new Uint8Array(12).fill(1),
				secretEncType: 2
			}
		})
		if (whitespaceId) {
			// Same-length wire patch: the builder refuses a whitespace
			// key id, but a peer stanza can still carry one.
			const needle = new TextEncoder().encode('ORIG1')
			const at = editProto.findIndex((_, index) => needle.every((byte, offset) => editProto[index + offset] === byte))
			assert.ok(at >= 0)
			editProto.fill(0x20, at, at + needle.length)
		}
		const lookups = []
		// HB-910 addendum 3: a peer editor's original is looked
		// up through getInbound — record both lookup surfaces.
		const store = {
			get: (chatId, id) => {
				lookups.push(id)
				return undefined
			},
			getInbound: (chatId, id) => {
				lookups.push(id)
				return undefined
			},
			upsert: () => {}
		}
		const h = makeHarness({ store }, { decryptFromPeer: async () => editProto })
		h.inject(enc({ from: PEER, id: whitespaceId ? 'E2' : 'E1' }))
		await sleep(40)
		if (whitespaceId) {
			assert.equal(
				lookups.some((id) => /\s/.test(id)),
				false,
				`lookups ${JSON.stringify(lookups)}`
			)
		} else {
			assert.ok(lookups.includes('ORIG1'), `lookups ${JSON.stringify(lookups)}`)
		}
		h.svc.dispose()
	}
})

test('HB-1018 add. 10: PDO resend keys refuse whitespace ids and JID fields', () => {
	throwsCode(() => buildPdoResendKeys({ targetId: ' ', targetRemoteJid: ' @s.whatsapp.net', targetParticipant: ' ' }), 'pdo-resend/invalid-input')
	throwsCode(() => buildPdoResendKeys({ targetId: 'a b', targetRemoteJid: PEER }), 'pdo-resend/invalid-input')
	throwsCode(() => buildPdoResendKeys({ targetId: 'X1', targetRemoteJid: ' @s.whatsapp.net' }), 'pdo-resend/invalid-input')
	throwsCode(() => buildPdoResendKeys({ targetId: 'X1', targetRemoteJid: PEER, targetParticipant: ' ' }), 'pdo-resend/invalid-input')
	throwsCode(() => buildPdoResendKeys({ targetId: 'X1', targetRemoteJid: PEER, altRemoteJid: ' ' }), 'pdo-resend/invalid-input')
	// A whitespace resolver result degrades to no alternate form.
	const resolved = buildPdoResendKeys({ targetId: 'X1', targetRemoteJid: PEER, resolveAltJid: () => ' @lid' })
	assert.ok(resolved.length > 0)
	assert.equal(
		resolved.some((key) => /\s/.test(key.remoteJid ?? '') || /\s/.test(key.participant ?? '')),
		false
	)
	// Controls: empty was already refused; a normal enumeration works.
	throwsCode(() => buildPdoResendKeys({ targetId: '', targetRemoteJid: PEER }), 'pdo-resend/invalid-input')
	const normal = buildPdoResendKeys({ targetId: 'X1', targetRemoteJid: PEER })
	assert.ok(normal.some((key) => key.id === 'X1' && key.remoteJid === PEER))
})

test('HB-1018 add. 10: message-edit key derivation refuses whitespace original ids', () => {
	const secret = new Uint8Array(32).fill(1)
	throwsCode(() => deriveMessageEditKey(secret, ' ', PEER, PEER), 'messages/message-edit-target-missing')
	throwsCode(() => deriveMessageEditKey(secret, 'a b', PEER, PEER), 'messages/message-edit-target-missing')
	throwsCode(
		() =>
			decryptMessageEdit({
				message: {
					secretEncryptedMessage: {
						targetMessageKey: { id: ' ' },
						encPayload: new Uint8Array([1, 2, 3]),
						encIv: new Uint8Array(12).fill(1),
						secretEncType: 'MESSAGE_EDIT'
					}
				},
				messageSecret: secret,
				senderJid: PEER,
				editorJid: PEER
			}),
		'messages/message-edit-target-missing'
	)
	// Controls: empty was already refused; a normal id derives 32 bytes.
	throwsCode(() => deriveMessageEditKey(secret, '', PEER, PEER), 'messages/message-edit-target-missing')
	assert.equal(deriveMessageEditKey(secret, 'ORIG1', PEER, PEER).length, 32)
})
