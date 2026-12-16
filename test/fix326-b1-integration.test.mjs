// Fix 3.0.26 batch B1-messages — B5/B6 integration
// residues: HB-1069 add. 5 (item 26), HB-743 add. 2
// (item 41), HB-878 add. 26 (item 27), HB-737 add. 8
// (item 45), HB-1052 add. 2 (item 124), HB-1082
// (item 47). Fully offline against fake ports.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MemoryMessageStore, MessagesService } from '../dist/esm/services/messages.js'

const SELF = '628111@s.whatsapp.net'
const PEER = '628222@s.whatsapp.net'
const PEER2 = '628333@s.whatsapp.net'
const PEER3 = '628444@s.whatsapp.net'
const GROUP = '120363001@g.us'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (pred, label) => {
	for (let i = 0; i < 600; i++) {
		if (pred()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}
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

const makeService = (opts = {}) => {
	const ev = { upserts: [], fanoutFailed: [] }
	const signal = {
		encryptForPeer: async (_peerId, protoBytes) => ({ kind: 'msg', body: new Uint8Array(protoBytes) }),
		encryptForGroup: async (_groupId, protoBytes) => new Uint8Array(protoBytes),
		createGroupSession: async () => ({ keyId: 1, distributionMessage: new Uint8Array([1]) }),
		rotateGroupSession: async () => ({ keyId: 2, distributionMessage: new Uint8Array([2]) }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => buildMessageProto({ text: 'hi' }),
		decryptFromGroup: async () => buildMessageProto({ text: 'hi' }),
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => goodBundle(),
		identityKeyPair: async () => ({ publicKey: pub(12) }),
		registrationId: async () => 4242,
		peerSessionInfo: async () => undefined,
		loadGroupSenderKeyHolders: async () => undefined,
		saveGroupSenderKeyHolders: async () => {},
		...(opts.signal ?? {})
	}
	const port = {
		signal,
		identity: new IdentityMap(),
		sent: [],
		handlers: new Map(),
		sendNode(node) {
			this.sent.push(node)
		},
		sendNodeTracked: opts.sendNodeTracked ?? (async (node) => {
			port.sent.push(node)
		}),
		onNode(tag, handler) {
			if (!this.handlers.has(tag)) {
				this.handlers.set(tag, new Set())
			}

			this.handlers.get(tag).add(handler)
			return () => this.handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: SELF } }),
		inject(node) {
			const results = []
			for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
				results.push(handler(node))
			}

			return results
		}
	}
	if (opts.port !== undefined) {
		Object.assign(port, opts.port)
	}

	const bus = new TypedBus()
	bus.on('messages.upsert', (event) => ev.upserts.push(event.message))
	bus.on('messages.fanout-failed', (event) => ev.fanoutFailed.push(event))
	const store = opts.store ?? new MemoryMessageStore()
	const service = new MessagesService(port, bus, {
		sleep: async () => {},
		store,
		...(opts.serviceOptions ?? {})
	})
	service.start()
	return { port, ev, service, signal, bus, store }
}

const frames = (port) => port.sent.filter((node) => node.tag === 'message')
const childrenOf = (frame) => (Array.isArray(frame.content) ? frame.content : [])
const childTags = (frame) => childrenOf(frame).map((child) => child.tag)
const includesBytes = (haystack, needle) => {
	outer: for (let i = 0; i + needle.length <= haystack.length; i++) {
		for (let j = 0; j < needle.length; j++) {
			if (haystack[i + j] !== needle[j]) {
				continue outer
			}
		}

		return true
	}

	return false
}
const encBytesOf = (frame) => {
	const walk = (node) => {
		if (node === null || typeof node !== 'object') {
			return undefined
		}

		if (node.tag === 'enc' && node.content instanceof Uint8Array) {
			return node.content
		}

		if (Array.isArray(node.content)) {
			for (const child of node.content) {
				const found = walk(child)
				if (found !== undefined) {
					return found
				}
			}
		}

		return undefined
	}
	return walk(frame)
}

test('HB-1069 add. 5 (item 26): a far-future or expired tc-token never attaches', async () => {
	const cases = [
		['4102444800', false, 'the 2100 token stays off the stanza'],
		['1000', false, 'the expired token stays off the stanza'],
		[`${Math.floor(Date.now() / 1000)}`, true, 'a live token still attaches']
	]
	for (const [t, attaches, label] of cases) {
		const s = makeService({
			port: {
				buildTcTokenNode: async () => ({ tag: 'tctoken', attrs: { t }, content: new Uint8Array([1, 2, 3]) })
			}
		})
		try {
			await s.service.send(PEER, { text: 'token check' })
			assert.equal(childTags(frames(s.port)[0]).includes('tctoken'), attaches, label)
		} finally {
			s.service.dispose()
		}
	}
})

test('HB-743 add. 2 (item 41): a forwarded interactive card owes biz, secret and PN-only addressing', async () => {
	const card = { interactive: { bodyText: 'pick', buttons: [{ name: 'cta_url', paramsJson: '{"display_text":"go","url":"https://example.test"}' }] } }
	// PN target: the frame carries the biz companion
	// with its interactive child, and the committed
	// record names the stamped secret.
	{
		const s = makeService()
		try {
			const stored = await s.service.send(PEER, { forward: { content: card } })
			const frame = frames(s.port)[0]
			const biz = childrenOf(frame).find((child) => child.tag === 'biz')
			assert.ok(biz !== undefined, 'the forwarded card carries the biz companion')
			assert.ok(
				(Array.isArray(biz.content) ? biz.content : []).some((child) => child.tag === 'interactive'),
				'the biz companion carries the interactive child'
			)
			assert.ok(stored.messageSecret !== undefined, 'the forwarded card stamps a message secret')
		} finally {
			s.service.dispose()
		}
	}
	// LID target: the PN-only rule refuses the
	// forwarded card exactly like the direct card.
	{
		const s = makeService()
		try {
			const err = await s.service.send('999888@lid', { forward: { content: card } }).then(
				() => undefined,
				(e) => e
			)
			assert.ok(err !== undefined, 'the forwarded card to a LID is refused')
			assert.equal(frames(s.port).length, 0, 'no frame leaves for the refused card')
		} finally {
			s.service.dispose()
		}
	}
})

test('HB-743 add. 2 (item 41): a forwarded card pins one secret across attempts', async () => {
	let handoffs = 0
	const s = makeService({
		sendNodeTracked: async (node) => {
			handoffs += 1
			s.port.sent.push(node)
			if (handoffs === 1) {
				throw new Error('transport flake')
			}
		}
	})
	try {
		const stored = await s.service.send(PEER, {
			forward: { content: { interactive: { bodyText: 'pick', buttons: [{ name: 'cta_url', paramsJson: '{}' }] } } }
		})
		assert.equal(frames(s.port).length, 2, 'the first attempt flaked, the second landed')
		const firstProto = encBytesOf(frames(s.port)[0])
		assert.ok(firstProto !== undefined)
		assert.ok(stored.messageSecret !== undefined)
		assert.ok(
			includesBytes(firstProto, stored.messageSecret),
			'the first attempt already stamped the committed secret'
		)
	} finally {
		s.service.dispose()
	}
})

test('HB-878 add. 26 (item 27): allowedMediaHosts lets a custom-host upload send', async () => {
	const image = {
		image: {
			url: 'https://cdn.example.test/m/abc',
			directPath: '/m/abc',
			mediaKey: new Uint8Array(32).fill(3),
			mimetype: 'image/jpeg',
			fileSha256: new Uint8Array(32).fill(4),
			fileEncSha256: new Uint8Array(32).fill(5),
			fileLength: 1234
		}
	}
	const s = makeService()
	try {
		const err = await s.service.send(PEER, image).then(
			() => undefined,
			(e) => e
		)
		assert.ok(err !== undefined, 'the custom host is refused without the facet')
		assert.equal(err.code, 'content/invalid-locator')
		await s.service.send(PEER, image, { allowedMediaHosts: ['cdn.example.test'] })
		assert.equal(frames(s.port).length, 1, 'the custom host sends with the facet')
	} finally {
		s.service.dispose()
	}
})

test('HB-737 add. 8 (item 45): a leading-zero target canonicalises and meets the duplicate guard', async () => {
	const s = makeService()
	try {
		await s.service.send('0628222@s.whatsapp.net', { text: 'first' }, { messageId: 'B1-45' })
		assert.equal(frames(s.port)[0].attrs.to, PEER, 'the frame leaves under the canonical spelling')
		const err = await s.service.send(PEER, { text: 'different' }, { messageId: 'B1-45' }).then(
			() => undefined,
			(e) => e
		)
		assert.ok(err !== undefined, 'the canonical send meets the guard')
		assert.equal(err.code, 'messages/duplicate-message-id')
		assert.equal(frames(s.port).length, 1, 'no second frame leaves')
	} finally {
		s.service.dispose()
	}
})

test('HB-1052 add. 2 (item 124): a memberLabel send carries the member_tag meta', async () => {
	const s = makeService()
	try {
		await s.service.send(
			GROUP,
			{ memberLabel: { label: 'TAGLABEL', labelTimestamp: 1765000000, showAdminBadge: true } },
			{ groupMembers: [PEER] }
		)
		const groupFrame = frames(s.port).find((node) => node.attrs.to === GROUP)
		const meta = childrenOf(groupFrame).find((child) => child.tag === 'meta')
		assert.ok(meta !== undefined, 'the member_tag meta rides the group stanza')
		assert.equal(meta.attrs.tag_reason, 'user_update')
		assert.equal(meta.attrs.appdata, 'member_tag')
		await s.service.send(GROUP, { memberLabel: { label: '' } }, { groupMembers: [PEER] })
		const clearFrame = frames(s.port).filter((node) => node.attrs.to === GROUP).at(-1)
		const clearMeta = childrenOf(clearFrame).find((child) => child.tag === 'meta')
		assert.ok(clearMeta !== undefined, 'the clearing meta rides the group stanza')
		assert.equal(clearMeta.attrs.tag_reason, 'user_delete')
	} finally {
		s.service.dispose()
	}
})

test('HB-1082 (item 47): a status post expands mentions, carries mentioned_users and notifies each target', async () => {
	const s = makeService({
		serviceOptions: {
			groupParticipants: async (groupJid) => (groupJid === GROUP ? [PEER2, PEER3] : undefined)
		}
	})
	try {
		await s.service.send('status@broadcast', { text: 'status post' }, { statusMentions: [PEER, GROUP] })
		const statusFrame = frames(s.port).find((node) => node.attrs.to === 'status@broadcast')
		assert.ok(statusFrame !== undefined, 'the status post left')
		const meta = childrenOf(statusFrame).find((child) => child.tag === 'meta')
		assert.ok(meta !== undefined, 'the mentioned-users meta rides the status stanza')
		const mentioned = (Array.isArray(meta.content) ? meta.content : []).find((child) => child.tag === 'mentioned_users')
		assert.ok(mentioned !== undefined)
		const named = (Array.isArray(mentioned.content) ? mentioned.content : []).map((child) => child.attrs.jid)
		assert.deepEqual(named.sort(), [GROUP, PEER].sort(), 'the meta names the mentioned user and group')
		const participants = childrenOf(statusFrame).find((child) => child.tag === 'participants')
		const audience = (Array.isArray(participants.content) ? participants.content : []).map((child) => child.attrs.jid)
		assert.deepEqual(audience.sort(), [PEER, PEER2, PEER3].sort(), 'the audience expands the mentioned group')
		// Notices: one 1:1 to the mentioned user, one
		// group send to the mentioned group, each with
		// its status-mention meta.
		const userNotice = frames(s.port).find((node) => node.attrs.to === PEER)
		assert.ok(userNotice !== undefined, 'the mentioned user receives the notice')
		const userMeta = childrenOf(userNotice).find((child) => child.tag === 'meta')
		assert.equal(userMeta?.attrs.is_status_mention, 'true')
		const groupNotice = frames(s.port).find((node) => node.attrs.to === GROUP)
		assert.ok(groupNotice !== undefined, 'the mentioned group receives the notice')
		const groupMeta = childrenOf(groupNotice).find((child) => child.tag === 'meta')
		assert.equal(groupMeta?.attrs.is_group_status_mention, 'true')
		assert.equal(s.ev.fanoutFailed.length, 0, 'no notice failed')
	} finally {
		s.service.dispose()
	}
})
