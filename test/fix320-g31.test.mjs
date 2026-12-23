// fix320-g31.test.mjs — batch 3.0.20 group G31 (run-2736, focus 1
// messages-send) regressions: the <biz> companion was built from the
// pre-conversion legacy content while the proto carried the converted
// interactive card (HB-743 addendum 1); the group retry handler
// emitted its failure event and wrote its distribution record blind
// to a dispose+restart that landed mid-distribution (HB-698
// addendum 31); the newsletter status sender factory discarded the
// sendNode result, orphaning async rejections and reporting false
// success (HB-676 addendum 83); the builder send target had no
// length cap (HB-982 addendum 85); AIRichBuilder.addTable/addSuggest
// read host arrays unguarded, leaking raw getter errors (HB-1004
// addendum 164); and builder sendVia returned the sender result
// through native assimilation, orphaning a foreign thenable's
// returned rejection (HB-676 addendum 84). Fully offline.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { AIRichBuilder, ButtonBuilder } from '../dist/esm/services/message-builder.js'
import { buildMessageProto, parseMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { makeNewsletterStatusSender } from '../dist/esm/services/newsletter-status.js'

let unhandled = 0
process.on('unhandledRejection', () => {
	unhandled += 1
})

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER2 = '628333@s.whatsapp.net'
const GROUP = '120363001@g.us'
const CHANNEL = '120363999@newsletter'

const settle = (ms = 90) => new Promise((resolve) => setTimeout(resolve, ms))
const pub = (fill) => {
	const out = new Uint8Array(33)
	out[0] = 5
	out.fill(fill, 1)
	return out
}
const goodBundle = () => ({
	signedPreKey: { keyId: 1, keyPair: { publicKey: pub(7) }, signature: new Uint8Array(64).fill(9) },
	preKeys: [{ keyId: 2, keyPair: { publicKey: pub(10) } }]
})

const baseSignal = (opts = {}) => {
	const plaintext = buildMessageProto({ text: 'hi' })
	return {
		encryptForPeer: async (peerId, protoBytes) => {
			opts.onEncrypt?.(peerId, protoBytes)
			return { kind: 'msg', body: new Uint8Array([1]) }
		},
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ keyId: opts.groupKeyId ?? 1, distributionMessage: new Uint8Array([1]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => plaintext,
		decryptFromGroup: async () => plaintext,
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		...(opts.signal ?? {})
	}
}
const basePort = (opts = {}) => ({
	signal: baseSignal(opts),
	identity: new IdentityMap(),
	sent: [],
	handlers: new Map(),
	sendNode(node) {
		this.sent.push(node)
	},
	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => { this.handlers.get(tag).delete(handler) } // fix2024: void ack (delete boolean is a refused primitive ack)
	},
	creds: () => ({ me: { id: SELF } }),
	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}
})
const makeService = (opts = {}) => {
	const port = opts.port ?? basePort(opts)
	const bus = new TypedBus()
	const ev = { distFailed: [], retryNotFound: [] }
	bus.on('messages.distribution-failed', (event) => ev.distFailed.push(event))
	bus.on('messages.retry-not-found', (event) => ev.retryNotFound.push(event))
	const service = new MessagesService(port, bus, { sleep: async () => {} })
	service.start()
	return { port, bus, ev, service }
}
const bizChildren = (stanza) => {
	const biz = (stanza.content ?? []).find((child) => child.tag === 'biz')
	return biz ? (biz.content ?? []).map((child) => child.tag) : null
}
const protoKind = (bytes) => Object.keys(parseMessageProto(bytes).content)[0]
const hasCode = (code) => (err) => err && err.code === code

// ---- HB-743 addendum 1: biz companion from the effective content -----------

test('fix320-biz-converted-legacy (HB-743 add. 1): converted buttons/list carry an interactive biz child', async () => {
	// Buttons on the default path convert to an interactive proto; the
	// biz companion must describe that same converted shape.
	{
		let lastProto
		const s = makeService({ onEncrypt: (_peerId, bytes) => { lastProto = bytes } })
		try {
			await s.service.send(PEER, { buttons: { contentText: 'pilih', buttons: [{ buttonId: 'b1', displayText: 'Ya' }] } })
			assert.equal(protoKind(lastProto), 'interactive')
			assert.deepEqual(bizChildren(s.port.sent.at(-1)), ['quality_control', 'interactive'])
		} finally {
			s.service.dispose()
		}
	}
	// List on the default path converts too: the biz child is the
	// interactive one, never the legacy list one.
	{
		let lastProto
		const s = makeService({ onEncrypt: (_peerId, bytes) => { lastProto = bytes } })
		try {
			await s.service.send(PEER, { list: { title: 'Menu', buttonText: 'Buka', sections: [{ rows: [{ title: 'r', rowId: 'r1' }] }] } })
			assert.equal(protoKind(lastProto), 'interactive')
			assert.deepEqual(bizChildren(s.port.sent.at(-1)), ['quality_control', 'interactive'])
		} finally {
			s.service.dispose()
		}
	}
	// The newsletter branch builds its biz from the same effective shape.
	{
		const s = makeService()
		try {
			await s.service.send(CHANNEL, { buttons: { contentText: 'pilih', buttons: [{ buttonId: 'b1', displayText: 'Ya' }] } })
			const stanza = s.port.sent.at(-1)
			const plain = (stanza.content ?? []).find((child) => child.tag === 'plaintext')
			assert.equal(protoKind(plain.content), 'interactive')
			assert.deepEqual(bizChildren(stanza), ['quality_control', 'interactive'])
		} finally {
			s.service.dispose()
		}
	}
	// Control: legacyInteractive keeps the legacy proto and the legacy
	// biz (no interactive child) — the two stay consistent either way.
	{
		let lastProto
		const s = makeService({ onEncrypt: (_peerId, bytes) => { lastProto = bytes } })
		try {
			await s.service.send(PEER, { buttons: { contentText: 'pilih', buttons: [{ buttonId: 'b1', displayText: 'Ya' }] } }, { legacyInteractive: true })
			assert.equal(protoKind(lastProto), 'buttons')
			assert.deepEqual(bizChildren(s.port.sent.at(-1)), ['quality_control'])
		} finally {
			s.service.dispose()
		}
	}
	// Control: a direct interactive send is unchanged.
	{
		const s = makeService()
		try {
			await s.service.send(PEER, { interactive: { bodyText: 'x', buttons: [{ name: 'cta_url', paramsJson: '{}' }] } })
			assert.deepEqual(bizChildren(s.port.sent.at(-1)), ['quality_control', 'interactive'])
		} finally {
			s.service.dispose()
		}
	}
})

// ---- HB-698 addendum 31: group retry generation blindness ------------------

const gatedGroupService = (opts = {}) => {
	let gateResolve
	let gateArmed = false
	let gateOutcome
	const port = basePort(opts)
	port.sendNodeTracked = (node) => {
		port.sent.push(node)
		if (gateArmed) {
			// HB-1044 addendum 7 (3.0.21): a foreign port
			// rejection is transient now, so the distribution
			// budget retries the gated send — every armed
			// call after the release must settle with the
			// same outcome instead of parking forever.
			if (gateOutcome !== undefined) {
				return opts.failGate ? Promise.reject(gateOutcome) : Promise.resolve()
			}

			return new Promise((resolve, reject) => {
				gateResolve = opts.failGate ? reject : resolve
			})
		}

		return Promise.resolve()
	}
	const s = makeService({ port })
	return {
		...s,
		armGate: () => { gateArmed = true },
		releaseGate: (value) => {
			gateOutcome = value
			gateResolve(value)
		}
	}
}
const injectGroupRetry = (s) =>
	s.port.inject({ tag: 'receipt', attrs: { from: GROUP, participant: PEER, id: 'M1', type: 'retry' }, content: [] })

test('fix320-group-retry-generation (HB-698 add. 31): no failure emit from a dead generation', async () => {
	const s = gatedGroupService({ failGate: true })
	try {
		await s.service.send(GROUP, { text: 'halo' }, { groupMembers: [PEER, PEER2] })
		s.armGate()
		injectGroupRetry(s)
		await settle(120)
		assert.equal(s.ev.distFailed.length, 0)
		s.service.dispose()
		s.service.start()
		s.releaseGate(Object.assign(new Error('socket gone'), { code: 'session/transport-closed' }))
		await settle(120)
		assert.equal(s.ev.distFailed.length, 0, 'the dead generation must not emit into the new one')
	} finally {
		s.service.dispose()
	}
})

test('fix320-group-retry-generation (HB-698 add. 31): no distribution record from a dead generation', async () => {
	let keyId = 1
	const s = gatedGroupService({ signal: { createGroupSession: async () => ({ keyId, distributionMessage: new Uint8Array([1]) }) } })
	try {
		await s.service.send(GROUP, { text: 'halo' }, { groupMembers: [PEER, PEER2] })
		keyId = 2
		s.armGate()
		injectGroupRetry(s)
		await settle(120)
		s.service.dispose()
		s.service.start()
		s.releaseGate()
		await settle(120)
		const record = s.service['distributionDelivered'].get(GROUP)
		assert.notEqual(record?.keyId, 2, 'the rotated record must not be written by the dead generation')
	} finally {
		s.service.dispose()
	}
})

test('fix320-group-retry-generation (HB-698 add. 31) control: same-generation retry still emits and records', async () => {
	// Failure without a restart still announces distribution-failed.
	{
		const s = gatedGroupService({ failGate: true })
		try {
			await s.service.send(GROUP, { text: 'halo' }, { groupMembers: [PEER, PEER2] })
			s.armGate()
			injectGroupRetry(s)
			await settle(120)
			s.releaseGate(Object.assign(new Error('socket gone'), { code: 'session/transport-closed' }))
			await settle(120)
			assert.equal(s.ev.distFailed.length, 1)
		} finally {
			s.service.dispose()
		}
	}
	// Rotation without a restart still writes the record.
	{
		let keyId = 1
		const s = gatedGroupService({ signal: { createGroupSession: async () => ({ keyId, distributionMessage: new Uint8Array([1]) }) } })
		try {
			await s.service.send(GROUP, { text: 'halo' }, { groupMembers: [PEER, PEER2] })
			keyId = 2
			s.armGate()
			injectGroupRetry(s)
			await settle(120)
			s.releaseGate()
			await settle(120)
			const record = s.service['distributionDelivered'].get(GROUP)
			assert.equal(record?.keyId, 2)
			assert.deepEqual([...record.members], ['628222.0'], 'HB-1045: the record is keyed by session peer id')
		} finally {
			s.service.dispose()
		}
	}
})

// ---- HB-676 addendum 83: newsletter status factory async send --------------

test('fix320-newsletter-status-async-send (HB-676 add. 83): an async sendNode rejection reaches the caller', async () => {
	const before = unhandled
	const port = {
		sendNode: () => Promise.reject(new Error('async handoff failed')),
		query: async () => ({ tag: 'iq', attrs: { id: 'q1' }, content: [] })
	}
	const sender = makeNewsletterStatusSender(port)
	await assert.rejects(() => sender.sendStatus({ jid: CHANNEL, content: { text: 'status' } }), /async handoff failed/)
	await assert.rejects(() => sender.revokeStatus({ jid: CHANNEL, serverId: 'srv-1' }), /async handoff failed/)
	await assert.rejects(
		() => sender.publishChannelStatus({ jid: CHANNEL, id: 'S1', content: { text: 'status' } }),
		/async handoff failed/
	)
	await settle(60)
	assert.equal(unhandled - before, 0, 'no orphaned rejection')
})

test('fix320-newsletter-status-async-send (HB-676 add. 83) control: a synchronous port resolves the sent node', async () => {
	const sent = []
	const port = {
		sendNode: (node) => { sent.push(node) }, // fix2018: void ack (push number is a refused primitive ack)
		query: async () => ({ tag: 'iq', attrs: { id: 'q1' }, content: [] })
	}
	const sender = makeNewsletterStatusSender(port)
	const node = await sender.sendStatus({ jid: CHANNEL, content: { text: 'status' } })
	assert.equal(node.tag, 'message')
	assert.equal(sent[0], node)
	const revokeNode = await sender.revokeStatus({ jid: CHANNEL, serverId: 'srv-1' })
	assert.equal(sent[1], revokeNode)
})

// ---- HB-982 addendum 85: builder JID length cap ----------------------------

test('fix320-builder-jid-cap (HB-982 add. 85): an overlong builder target is refused before the sender', async () => {
	const received = []
	const sender = {
		send: async (jid) => {
			received.push(jid.length)
			return { status: 'ok' } // fix1964: object ack (a primitive 'ok' is a refused ack)
		}
	}
	const builder = new ButtonBuilder(sender).setBody('x').addReply('Ya', 'b1')
	const hugeJid = `${'6'.repeat(100_000)}@s.whatsapp.net`
	await assert.rejects(() => builder.send(hugeJid), hasCode('content/builder-invalid-input'))
	assert.deepEqual(received, [], 'the sender port never sees the overlong target')

	// Boundary: the digit-segment cap (HB-858 add. 13) now
	// binds tighter than the 256 length cap — a 32-digit
	// userpart passes, 33 digits refuses, and a 257-char
	// target refuses on length before any parse.
	const atCap = `${'6'.repeat(32)}@s.whatsapp.net`
	assert.deepEqual(await builder.send(atCap), { status: 'ok' })
	const overSegment = `${'6'.repeat(33)}@s.whatsapp.net`
	await assert.rejects(() => builder.send(overSegment), hasCode('content/builder-invalid-input'))
	const overLength = `${'6'.repeat(257 - '@s.whatsapp.net'.length)}@s.whatsapp.net`
	await assert.rejects(() => builder.send(overLength), hasCode('content/builder-invalid-input'))
	assert.deepEqual(received, [atCap.length])
})

// ---- HB-1004 addendum 164: addTable/addSuggest guarded reads ----------------

test('fix320-builder-table-getter (HB-1004 add. 164): a throwing element getter is a structured refusal', () => {
	const evilRow = []
	Object.defineProperty(evilRow, '0', {
		get() {
			throw new Error('raw getter boom')
		},
		enumerable: true
	})
	evilRow.length = 1
	assert.throws(() => new AIRichBuilder().addTable([evilRow]), hasCode('content/builder-invalid-input'))

	const evilSuggestions = []
	Object.defineProperty(evilSuggestions, '0', {
		get() {
			throw new Error('raw getter boom')
		},
		enumerable: true
	})
	evilSuggestions.length = 1
	assert.throws(() => new AIRichBuilder().addSuggest(evilSuggestions), hasCode('content/builder-invalid-input'))
})

test('fix320-builder-table-getter (HB-1004 add. 164): non-string elements refuse at add time', () => {
	assert.throws(() => new AIRichBuilder().addTable([[42]]), hasCode('content/builder-invalid-input'))
	assert.throws(() => new AIRichBuilder().addSuggest([42]), hasCode('content/builder-invalid-input'))
	// Control: valid rows and suggestions still build.
	const built = new AIRichBuilder().addText('halo').addTable([['a', 'b']]).addSuggest(['Menu']).build()
	assert.ok(built.protoBytes.length > 0)
})

// ---- HB-676 addendum 84: sendVia thenable isolation ------------------------

test('fix320-builder-sendvia-thenable (HB-676 add. 84): a foreign thenable cannot orphan its returned rejection', async () => {
	const before = unhandled
	// Resolves through the callback and returns a rejected promise:
	// native assimilation orphans the return value; adoption settles it.
	const sender = {
		send: () => ({
			then(resolve) {
				resolve({ status: 'delivered' }) // fix1964: object ack (a primitive is a refused ack)
				return Promise.reject(new Error('foreign then boom'))
			}
		})
	}
	const builder = new ButtonBuilder(sender).setBody('x').addReply('Ya', 'b1')
	assert.deepEqual(await builder.send(PEER), { status: 'delivered' })
	await settle(60)
	assert.equal(unhandled - before, 0, 'no orphaned rejection')
})

test('fix320-builder-sendvia-thenable (HB-676 add. 84): a never-calling thenable leaves no orphan either', async () => {
	const before = unhandled
	const sender = {
		send: () => ({
			then() {
				return Promise.reject(new Error('foreign then boom'))
			}
		})
	}
	const builder = new ButtonBuilder(sender).setBody('x').addReply('Ya', 'b1')
	// Settlement is the host thenable's own contract (it never calls
	// back); the isolation promise is that its returned rejection is
	// settled, not orphaned.
	void builder.send(PEER).then(
		() => {},
		() => {}
	)
	await settle(80)
	assert.equal(unhandled - before, 0, 'no orphaned rejection')
})
