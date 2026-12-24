// fix320-g6.test.mjs — batch 3.0.20 cluster G6 (HB-982 addenda
// 37-58) regressions. The HB-982 family: caps that counted raw
// entries (or ran after materialisation) let invalid/duplicate/
// oversize entries spend the whole budget ahead of a valid one,
// and several length guards were missing entirely. Fixes count
// only entries that pass validation (deduplicated), bound the
// examined scan separately, check lengths before materialising,
// and cap display/builder text.
// Fully offline: fake ports, temp dirs and the in-memory signal
// store only.

import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { createClient } from '../dist/esm/client/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { WsTransport } from '../dist/esm/kernel/transport/ws-transport.js'
import { convertLegacyAuthState } from '../dist/esm/migration/index.js'
import { EngineSignalProvider, InMemorySignalStore } from '../dist/esm/signal/index.js'
import { CommunitiesService, parseCommunityNode } from '../dist/esm/services/communities.js'
import { reconcileMentions } from '../dist/esm/services/content.js'
import { buildExternalAdReplyContext } from '../dist/esm/services/external-ad-reply.js'
import { GroupsService, parseGroupNode } from '../dist/esm/services/groups.js'
import { buildSocialPreview } from '../dist/esm/services/link-preview.js'
import { isValidMediaDirectPath, isValidMediaDownloadUrl, MediaService } from '../dist/esm/services/media.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { buildMessageProto } from '../dist/esm/services/message-proto.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { convertLegacyInteractive } from '../dist/esm/services/native-flow.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { buildSplitPayment } from '../dist/esm/services/payment.js'
import { extractStatusEntry, makeStatusStore } from '../dist/esm/services/status-store.js'
import { buildStatusReactionPlan, buildStatusViewReceiptNode } from '../dist/esm/services/status-interactions.js'
import { createVersionStore } from '../dist/esm/services/version-store.js'

const hasCode = (code) => (err) => err && err.code === code
const codeOf = (fn) => {
	try {
		fn()
	} catch (err) {
		return err.code
	}
	return undefined
}
const settle = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms))
const enc = new TextEncoder()
const dec = new TextDecoder()
const USER = '6281234567890@s.whatsapp.net'
const GROUP = '120363000000000002@g.us'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}
	return built
}
const iq = (content, attrs = {}) => node('iq', { type: 'result', ...attrs }, content)

const makeBus = () => {
	const events = []
	const listeners = new Map()
	return {
		events,
		emit(name, payload) {
			events.push([name, payload])
			for (const fn of listeners.get(name) ?? []) {
				fn(payload)
			}
		},
		on(name, fn) {
			if (!listeners.has(name)) {
				listeners.set(name, new Set())
			}
			listeners.get(name).add(fn)
			return () => listeners.get(name).delete(fn)
		}
	}
}

const makePort = (responder = () => iq([])) => {
	const port = {
		sent: [],
		queries: [],
		handlers: new Map(),
		sendNode(sent) {
			port.sent.push(sent)
		},
		async query(sent) {
			port.queries.push(sent)
			return responder(sent)
		},
		onNode(tag, fn) {
			port.handlers.set(tag, fn)
			return () => port.handlers.delete(tag)
		},
		state() {
			return 'open'
		},
		creds() {
			return { me: { id: USER, name: 'Tester' } }
		}
	}
	return port
}

// HB-975 addendum 58: the converter deep-validates session
// records per file, so the control session files below carry
// a genuine record instead of an empty session map.
const genuineSessionText = async () => {
	const storeA = new InMemorySignalStore()
	const a = new EngineSignalProvider(storeA)
	const b = new EngineSignalProvider(new InMemorySignalStore())
	const bundle = await b.ownPreKeyBundle({ oneTimeCount: 1 })
	await a.processPeerBundle('628222', {
		registrationId: await b.registrationId(),
		identityKey: (await b.identityKeyPair()).publicKey,
		signedPreKey: { keyId: bundle.signedPreKey.keyId, publicKey: bundle.signedPreKey.keyPair.publicKey, signature: bundle.signedPreKey.signature },
		oneTimePreKey: { keyId: bundle.preKeys[0].keyId, publicKey: bundle.preKeys[0].keyPair.publicKey }
	})
	await a.encryptForPeer('628222', enc.encode('seed'))
	return storeA.loadSession('628222.0')
}
const GENUINE_SESSION = await genuineSessionText()
const FIXTURE_CREDS = new URL('./fixtures/migration/legacy-auth/creds.json', import.meta.url)
const writeFixtureCreds = async (dir) => {
	await fs.writeFile(path.join(dir, 'creds.json'), await fs.readFile(FIXTURE_CREDS, 'utf8'))
}
const withTempDir = async (fn) => {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fix320-g6-'))
	try {
		return await fn(dir)
	} finally {
		await fs.rm(dir, { recursive: true, force: true })
	}
}

// ---- HB-982 addendum 37: migration reads only regular files ----

test('HB-982 add. 37: a FIFO session file is rejected, never hangs the conversion', async () => {
	await withTempDir(async (dir) => {
		await writeFixtureCreds(dir)
		execFileSync('mkfifo', [path.join(dir, 'session-628222.json')])
		await fs.writeFile(path.join(dir, 'session-628333.json'), GENUINE_SESSION)
		const result = await Promise.race([
			convertLegacyAuthState(dir),
			new Promise((_, reject) => setTimeout(() => reject(new Error('conversion hung on the FIFO')), 5000))
		])
		const fifo = result.report.find((item) => item.sourceFile === 'session-628222.json')
		assert.equal(fifo?.status, 'rejected')
		assert.match(fifo.detail, /not a regular file/)
		const control = result.report.find((item) => item.sourceFile === 'session-628333.json')
		assert.equal(control?.status, 'moved', 'the regular session file still converts')
	})
})

// ---- HB-982 addendum 38: id enumerations dedupe before the cap ----

test('HB-982 add. 38: duplicate-heavy id enumerations dedupe instead of wedging', async () => {
	class DupPreKeyStore extends InMemorySignalStore {
		async preKeyIds() {
			return Array.from({ length: 10_001 }, () => 1)
		}
	}
	const provider = new EngineSignalProvider(new DupPreKeyStore())
	const bundle = await provider.ownPreKeyBundle({ oneTimeCount: 1 })
	assert.equal(bundle.preKeys.length, 1, '10.001 copies of one id mint fine')

	// Retired-id hydration: 65 copies of one retired id.
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	class DupRetiredStore extends InMemorySignalStore {
		async loadRetiredSenderKeyIds() {
			return Array.from({ length: 65 }, () => 777)
		}
	}
	const bob = new EngineSignalProvider(new DupRetiredStore())
	const dist = await alice.createGroupSession(GROUP)
	await bob.processGroupDistribution(GROUP, '628111.0', dist.distributionMessage)
	const body = await alice.encryptForGroup(GROUP, enc.encode('halo'))
	assert.equal(dec.decode(await bob.decryptFromGroup(GROUP, '628111.0', body)), 'halo')

	// Store save facet: duplicates collapse, distinct overflow still refuses.
	const store = new InMemorySignalStore()
	await store.saveRetiredSenderKeyIds('k', Array.from({ length: 65 }, () => 5))
	assert.deepEqual(await store.loadRetiredSenderKeyIds('k'), [5])
	await assert.rejects(
		store.saveRetiredSenderKeyIds('k', Array.from({ length: 65 }, (_, i) => i + 1)),
		hasCode('signal/invalid-record')
	)
})

// ---- HB-982 addendum 39: group envelope shape + overhead ----

test('HB-982 add. 39: padded or unknown-field group envelopes are refused', async () => {
	const alice = new EngineSignalProvider(new InMemorySignalStore())
	const bob = new EngineSignalProvider(new InMemorySignalStore())
	const dist = await alice.createGroupSession(GROUP)
	await bob.processGroupDistribution(GROUP, '628111.0', dist.distributionMessage)
	const body = await alice.encryptForGroup(GROUP, enc.encode('hello'))
	assert.equal(dec.decode(await bob.decryptFromGroup(GROUP, '628111.0', body)), 'hello', 'control decrypts')

	const parsed = JSON.parse(dec.decode(body))
	const withPadField = enc.encode(JSON.stringify({ ...parsed, pad: 'x'.repeat(1_000_000) }))
	await assert.rejects(bob.decryptFromGroup(GROUP, '628111.0', withPadField), hasCode('signal/invalid-ciphertext'))
	const smallUnknown = enc.encode(JSON.stringify({ ...parsed, extra: 1 }))
	await assert.rejects(bob.decryptFromGroup(GROUP, '628111.0', smallUnknown), hasCode('signal/invalid-ciphertext'))
	const whitespacePadded = enc.encode(`{${' '.repeat(5000)}${dec.decode(body).slice(1)}`)
	await assert.rejects(bob.decryptFromGroup(GROUP, '628111.0', whitespacePadded), hasCode('signal/invalid-ciphertext'))

	// A genuinely large plaintext carries little overhead and still decrypts.
	const big = await alice.encryptForGroup(GROUP, enc.encode('y'.repeat(200_000)))
	assert.equal(dec.decode(await bob.decryptFromGroup(GROUP, '628111.0', big)).length, 200_000)
})

// ---- HB-982 addendum 40: group/community display text caps ----

test('HB-982 add. 40: oversize group display text and encryption keys are dropped or refused', async () => {
	const huge = 'x'.repeat(1_000_000)
	const meta = parseGroupNode(
		node('group', { id: '120363000000000002', subject: huge }, [
			node('description', { id: 'd1' }, [node('body', {}, huge)]),
			node('encryption_keys', {}, [node('group_encryption_key', {}, new Uint8Array(1_000_000).fill(7))])
		])
	)
	assert.equal(meta.subject, '', 'oversize subject is not surfaced')
	assert.equal(meta.description, undefined, 'oversize description is not surfaced')
	assert.equal(meta.encryptionKeys, undefined, 'oversize encryption key is not surfaced')

	const control = parseGroupNode(
		node('group', { id: '120363000000000002', subject: 'S' }, [
			node('description', { id: 'd1' }, [node('body', {}, 'desc')]),
			node('encryption_keys', {}, [node('group_encryption_key', {}, new Uint8Array(32).fill(7))])
		])
	)
	assert.equal(control.subject, 'S')
	assert.equal(control.description, 'desc')
	assert.equal(control.encryptionKeys?.groupEncryptionKey.key.length, 32)

	const community = parseCommunityNode(node('community', { id: '120363000000000002', subject: huge }, []))
	assert.equal(community.subject, '', 'oversize community subject is not surfaced')

	const port = makePort()
	const groups = new GroupsService(port, makeBus())
	await assert.rejects(() => groups.createGroup(huge, [USER]), hasCode('service/invalid-request'))
	await assert.rejects(() => groups.updateSubject(GROUP, huge), hasCode('service/invalid-request'))
	await assert.rejects(() => groups.updateDescription(GROUP, huge), hasCode('service/invalid-request'))
	assert.equal(port.queries.length, 0, 'nothing departed with the oversize text')
})

// ---- HB-982 addendum 41: roster caps count valid unique participants ----

test('HB-982 add. 41: invalid and duplicate roster entries do not spend the participant cap', async () => {
	const invalid = Array.from({ length: 1024 }, () => node('participant', { jid: 'bad' }))
	const meta = parseGroupNode(node('group', { id: '120363000000000002', subject: 'S' }, [...invalid, node('participant', { jid: USER })]))
	assert.deepEqual(meta.participants, [{ id: USER }], 'the valid participant behind 1024 invalid ones is kept')

	const dupA = Array.from({ length: 1024 }, () => node('participant', { jid: USER }))
	const metaDup = parseGroupNode(node('group', { id: '120363000000000002', subject: 'S' }, [...dupA, node('participant', { jid: '628222@s.whatsapp.net' })]))
	assert.deepEqual(
		metaDup.participants.map((p) => p.id),
		[USER, '628222@s.whatsapp.net'],
		'duplicates collapse and the second participant is kept'
	)

	const community = parseCommunityNode(node('community', { id: '120363000000000002', subject: 'C' }, [...invalid, node('participant', { jid: USER })]))
	assert.deepEqual(community.participants, [{ id: USER }])

	// Notification roster: same valid-unique discipline, emitted once.
	const bus = makeBus()
	const port = makePort()
	const notifications = new NotificationsService(port, bus)
	notifications.start()
	const handler = port.handlers.get('notification')
	handler(
		node('notification', { from: GROUP, id: 'N41', type: 'w:gp2' }, [
			node('add', {}, [...invalid, node('participant', { jid: USER }), node('participant', { jid: USER })])
		])
	)
	await settle(10)
	const update = bus.events.find(([name]) => name === 'group-participants.update')
	assert.deepEqual(update?.[1].participants, [USER], 'valid participant emitted once behind the invalid entries')
	notifications.dispose()
})

// ---- HB-982 addendum 42: media locator/auth/mimetype/preview caps ----

class MediaFakePort {
	constructor(hosts = ['up.example.test'], auth = 'auth-token') {
		this.hosts = hosts
		this.auth = auth
	}
	sendNode() {}
	async query() {
		return iq([
			node(
				'media_conn',
				{ auth: this.auth, ttl: '3600' },
				this.hosts.map((hostname) => (typeof hostname === 'string' ? node('host', { hostname }) : hostname))
			)
		])
	}
	onNode() {
		return () => {}
	}
	state() {
		return 'registered'
	}
	creds() {
		return { me: { id: '628111@s.whatsapp.net', name: 'Tester' }, registrationId: 42 }
	}
}

test('HB-982 add. 42: oversize media locators, auth, mimetype and preview fields are refused or dropped', async () => {
	assert.equal(isValidMediaDirectPath(`/${'a'.repeat(1_000_000)}`), false)
	assert.equal(isValidMediaDirectPath('/mms/image/xyz'), true, 'control direct path stays valid')
	assert.equal(isValidMediaDownloadUrl(`https://mmg.whatsapp.net/${'a'.repeat(1_000_000)}`), false)
	assert.equal(isValidMediaDownloadUrl('https://mmg.whatsapp.net/dl/ok'), true)

	// The ready verdict requires the media hash beside the
	// key and locator (fix321 media-inspect envelope rules).
	const inspected = inspectMediaDownload({
		imageMessage: { mediaKey: new Uint8Array(32).fill(7), directPath: '/mms/image/xyz', fileSha256: new Uint8Array(32).fill(5), mimetype: 'x'.repeat(1_000_000) }
	})
	assert.equal(inspected.status, 'ready')
	// HB-974 add. 54: an oversize mimetype substitutes the
	// plain default, media still ready.
	assert.equal(inspected.media?.mimetype, 'image/jpeg', 'oversize mimetype substitutes the default, media still ready')

	assert.throws(() => buildSocialPreview({ text: 'x'.repeat(1_000_000), url: 'https://example.test/page' }), hasCode('content/social-preview-invalid-input'))
	assert.throws(
		() => buildSocialPreview({ text: 'look', url: 'https://example.test/page', jpegThumbnail: new Uint8Array(2 * 1024 * 1024) }),
		hasCode('content/social-preview-invalid-input')
	)
	// Fixture amendment (fix2122): the thumbnail must prove a
	// readable JPEG frame, so the control carries a real
	// SOI + SOF0 frame instead of filler bytes.
	const preview = buildSocialPreview({
		text: 'look',
		url: 'https://example.test/page',
		jpegThumbnail: new Uint8Array([
			0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x10, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9
		])
	})
	assert.equal(preview.content.extendedText.matchedText, 'https://example.test/page')

	// media_conn: 256 empty hostnames must not shadow the valid host behind them.
	const hosts = [...Array.from({ length: 256 }, () => ''), 'up.example.test']
	const media = new MediaService(new MediaFakePort(hosts), undefined, {})
	const info = await media.refreshMediaConn(true)
	assert.deepEqual(
		info.hosts.map((h) => h.hostname),
		['up.example.test']
	)

	const badAuth = new MediaService(new MediaFakePort(['up.example.test'], 'a'.repeat(1_000_000)), undefined, {})
	await assert.rejects(badAuth.refreshMediaConn(true), hasCode('service/invalid-response'))
})

// ---- HB-982 addendum 43: media unwrap depth counts every descent ----

test('HB-982 add. 43: deep content/message chains hit the unwrap depth cap', () => {
	let deep = { imageMessage: { mediaKey: new Uint8Array(32).fill(7), directPath: '/mms/image/xyz' } }
	for (let i = 0; i < 5000; i += 1) {
		deep = { content: deep }
	}
	const deepResult = inspectMediaDownload(deep)
	assert.equal(deepResult.status, 'unavailable')
	assert.equal(deepResult.reason, 'wrapper-too-deep')

	let wrapped = { imageMessage: { mediaKey: new Uint8Array(32).fill(7), directPath: '/mms/image/xyz' } }
	for (let i = 0; i < 20; i += 1) {
		wrapped = { ephemeralMessage: { message: wrapped } }
	}
	assert.equal(inspectMediaDownload(wrapped).reason, 'wrapper-too-deep')

	const shallow = inspectMediaDownload({ content: { message: { imageMessage: { mediaKey: new Uint8Array(32).fill(7), directPath: '/mms/image/xyz', fileSha256: new Uint8Array(32).fill(5) } } } })
	assert.equal(shallow.status, 'ready', 'a shallow chain still resolves')
})

// ---- HB-982 addendum 44: status identifier caps ----

test('HB-982 add. 44: oversize status ids and authors are refused', () => {
	const longId = 'a'.repeat(100_000)
	const extracted = extractStatusEntry({ chatId: 'status@broadcast', id: longId, from: USER, timestamp: 1, content: { text: 'x' } })
	assert.equal(extracted, undefined)
	const extractedAuthor = extractStatusEntry({ chatId: 'status@broadcast', id: 'ok', from: `${'9'.repeat(100_000)}@s.whatsapp.net`, timestamp: 1, content: { text: 'x' } })
	assert.equal(extractedAuthor, undefined)

	const store = makeStatusStore()
	assert.equal(codeOf(() => store.saveStatus({ id: longId, author: USER, timestamp: 1, content: { text: 'x' } })), 'runtime/status-invalid-entry')
	assert.equal(store.size, 0)
	assert.ok(store.saveStatus({ id: 'ok', author: USER, timestamp: 1, content: { text: 'x' } }), 'control entry saves')
})

// ---- HB-982 addendum 45: migration directory entry cap ----

test('HB-982 add. 45: a source directory past the entry cap is refused before conversion', async () => {
	await withTempDir(async (dir) => {
		await writeFixtureCreds(dir)
		const names = Array.from({ length: 25_001 }, (_, i) => `unknown-${i}.json`)
		for (let offset = 0; offset < names.length; offset += 2000) {
			await Promise.all(names.slice(offset, offset + 2000).map((name) => fs.writeFile(path.join(dir, name), '{}')))
		}
		await assert.rejects(convertLegacyAuthState(dir), hasCode('migration/source-too-large'))
	})
	await withTempDir(async (dir) => {
		await writeFixtureCreds(dir)
		await fs.writeFile(path.join(dir, 'session-628222.json'), GENUINE_SESSION)
		const result = await convertLegacyAuthState(dir)
		assert.equal(result.sessions.length, 1, 'a small directory still converts')
	})
})

// ---- HB-982 addendum 46: node children examined budgets ----

const makeMessagesService = () => {
	const bus = new TypedBus()
	const events = { receipts: [], decryptFailure: [], upserts: [] }
	bus.on('message-receipt.update', (p) => events.receipts.push(p))
	bus.on('messages.decrypt-failure', (p) => events.decryptFailure.push(p))
	bus.on('messages.upsert', (p) => events.upserts.push(p))
	const handlers = new Map()
	const sent = []
	let decryptCalls = 0
	const signal = {
		encryptForPeer: async () => ({ kind: 'msg', body: new Uint8Array([1]) }),
		encryptForGroup: async () => new Uint8Array([1]),
		createGroupSession: async () => ({ distributionMessage: new Uint8Array([1]), keyId: 7 }),
		processPeerBundle: async () => {},
		decryptFromPeer: async () => {
			decryptCalls += 1
			return buildMessageProto({ text: 'halo' })
		},
		decryptFromGroup: async () => {
			decryptCalls += 1
			return buildMessageProto({ text: 'halo' })
		},
		processGroupDistribution: async () => {},
		resetPeer: async () => {},
		ownPreKeyBundle: async () => ({}),
		identityKeyPair: async () => ({}),
		registrationId: async () => 1,
		peerSessionInfo: async () => undefined
	}
	const port = {
		signal,
		identity: { pnFor: () => undefined, lidFor: () => undefined, linkAltClaim: () => false },
		sendNode: (n) => {
			sent.push(n)
			return undefined
		},
		onNode: (tag, handler) => {
			if (!handlers.has(tag)) handlers.set(tag, new Set())
			handlers.get(tag).add(handler)
			return () => handlers.get(tag).delete(handler)
		},
		creds: () => ({ me: { id: '628111@s.whatsapp.net' } })
	}
	const svc = new MessagesService(port, bus, { sleep: async () => {}, now: () => 1700000000000 })
	svc.start()
	const inject = (n) => {
		for (const handler of [...(handlers.get(n.tag) ?? [])]) handler(n)
	}
	return { svc, events, inject, sent, decryptCalls: () => decryptCalls }
}

const countingNulls = (count) => {
	let reads = 0
	const entries = new Array(count)
	for (let i = 0; i < count; i += 1) {
		Object.defineProperty(entries, i, {
			get() {
				reads += 1
				return null
			}
		})
	}
	return { entries, reads: () => reads }
}

test('HB-982 add. 46: stanza child scans stop at the examined budget', async () => {
	const h = makeMessagesService()
	try {
		// Receipt participants: 20.000 junk entries are not all read.
		const junk = countingNulls(20_000)
		h.inject({
			tag: 'receipt',
			attrs: { from: GROUP, type: 'read' },
			content: [{ tag: 'participants', attrs: {}, content: junk.entries }]
		})
		await settle()
		assert.ok(junk.reads() <= 9000, `receipt scan read ${junk.reads()} entries`)
		assert.equal(h.events.receipts.length, 0)

		// Control: a valid participant entry still emits.
		h.inject({
			tag: 'receipt',
			attrs: { from: GROUP, type: 'read' },
			content: [{ tag: 'participants', attrs: {}, content: [{ tag: 'participant', attrs: { key: USER, message_id: 'M1' } }] }]
		})
		await settle()
		assert.equal(h.events.receipts.length, 1)
		assert.equal(h.events.receipts[0].receipts[0].participant, USER)

		// Message children: junk ahead of the enc stops at the budget;
		// the enc past it is not reached (and the scan stays bounded).
		const msgJunk = countingNulls(20_000)
		const msgContent = msgJunk.entries
		msgContent.push({ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1]) })
		h.inject({
			tag: 'message',
			attrs: { from: USER, id: 'J1', type: 'text' },
			content: msgContent
		})
		await settle()
		// Two bounded scans touch the raw content: the receive-queue
		// byte estimator at enqueue and the handler snapshot, each
		// stopping at the 8192 examined budget (addendum 46).
		assert.ok(msgJunk.reads() <= 17_000, `message scan read ${msgJunk.reads()} entries`)
		assert.equal(h.decryptCalls(), 0, 'the enc past the examined budget is not decrypted')

		// Control: junk within the budget still reaches the enc.
		const smallJunk = countingNulls(100)
		const smallContent = smallJunk.entries
		smallContent.push({ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1]) })
		h.inject({
			tag: 'message',
			attrs: { from: USER, id: 'J2', type: 'text' },
			content: smallContent
		})
		await settle()
		assert.equal(h.decryptCalls(), 1)
		assert.equal(h.events.upserts.length, 1)
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-982 addendum 47: builder string/collection caps ----

test('HB-982 add. 47: oversize builder strings and collections are refused', () => {
	const long = 'x'.repeat(100_000)
	const money = (amount1000) => ({ currencyCode: 'IDR', amount1000 })
	const participants5000 = Array.from({ length: 5000 }, (_, i) => ({ participant: `628${1000000 + i}@s.whatsapp.net`, amount: money(1000) }))
	assert.equal(
		codeOf(() => buildSplitPayment({ requestId: 'r1', total: money(5_000_000), participants: participants5000 })),
		'payment/invalid-split-payment'
	)
	const two = [
		{ participant: '628111@s.whatsapp.net', amount: money(1000) },
		{ participant: '628222@s.whatsapp.net', amount: money(1000) }
	]
	assert.equal(codeOf(() => buildSplitPayment({ requestId: 'r1', total: money(2000), participants: two, title: long })), 'payment/invalid-split-payment')
	assert.equal(codeOf(() => buildSplitPayment({ requestId: long, total: money(2000), participants: two })), 'payment/invalid-split-payment')
	assert.ok(buildSplitPayment({ requestId: 'r1', total: money(2000), participants: two, title: 'Patungan' }).payload, 'control split builds')

	assert.equal(codeOf(() => buildExternalAdReplyContext({ title: long })), 'content/invalid-external-ad-reply')
	assert.equal(codeOf(() => buildExternalAdReplyContext({ sourceUrl: `https://example.test/${long}` })), 'content/invalid-external-ad-reply')
	assert.ok(buildExternalAdReplyContext({ title: 'Judul' }).contextInfo.externalAdReply.title, 'control ad reply builds')

	assert.equal(
		codeOf(() => buildStatusViewReceiptNode({ id: long, author: '628111@s.whatsapp.net', own: '628222@s.whatsapp.net' })),
		'status-interactions/invalid-input'
	)
	assert.equal(
		codeOf(() => buildStatusReactionPlan({ id: 'S1', author: '628111@s.whatsapp.net', own: '628222@s.whatsapp.net', reaction: long })),
		'status-interactions/invalid-input'
	)
	assert.ok(buildStatusReactionPlan({ id: 'S1', author: '628111@s.whatsapp.net', own: '628222@s.whatsapp.net', reaction: '👍' }).content, 'control reaction builds')

	const rows64 = Array.from({ length: 64 }, (_, i) => ({ title: `R${i}`, rowId: `r${i}` }))
	const sections64 = Array.from({ length: 64 }, (_, i) => ({ title: `S${i}`, rows: rows64 }))
	assert.equal(
		codeOf(() => convertLegacyInteractive({ list: { title: 'Daftar', buttonText: 'Buka', sections: sections64 } })),
		'content/legacy-interactive-invalid'
	)
	assert.equal(
		codeOf(() => convertLegacyInteractive({ buttons: { contentText: long, buttons: [{ buttonId: 'b1', displayText: 'OK' }] } })),
		'content/legacy-interactive-invalid'
	)
	const converted = convertLegacyInteractive({
		list: { title: 'Daftar', buttonText: 'Buka', sections: [{ title: 'Utama', rows: [{ title: 'Nasi', rowId: 'r1' }] }] }
	})
	assert.ok(converted.interactive, 'control list converts')
})

// ---- HB-982 addendum 48: websocket header caps ----

test('HB-982 add. 48: oversize websocket headers are refused at construction', () => {
	const manyHeaders = {}
	for (let i = 0; i < 10_001; i += 1) {
		manyHeaders[`x-h-${i}`] = 'v'
	}
	assert.throws(() => new WsTransport({ url: 'ws://127.0.0.1:1', headers: manyHeaders }), hasCode('transport/bad-options'))
	assert.throws(() => new WsTransport({ url: 'ws://127.0.0.1:1', headers: { 'x-big': 'x'.repeat(100_000) } }), hasCode('transport/bad-options'))

	const ok = new WsTransport({ url: 'ws://127.0.0.1:1', headers: { 'x-ok': 'v' } })
	ok.dispose()

	assert.throws(() => createClient({ url: 'ws://127.0.0.1:1', headers: manyHeaders }), hasCode('config/bad-client-options'))
	assert.throws(() => createClient({ url: 'ws://127.0.0.1:1', headers: { 'x-big': 'x'.repeat(100_000) } }), hasCode('config/bad-client-options'))
})

// ---- HB-982 addendum 49: response caps count valid entries ----

test('HB-982 add. 49: valid response entries behind invalid ones are kept', async () => {
	// participantsUpdate: 1024 unrequested answers must not shadow the requested one.
	const unrequested = Array.from({ length: 1024 }, (_, i) => node('participant', { jid: `628${2000000 + i}@s.whatsapp.net` }))
	const port = makePort(() => iq([node('add', {}, [...unrequested, node('participant', { jid: USER })])]))
	const groups = new GroupsService(port, makeBus())
	const outcomes = await groups.participantsUpdate(GROUP, [USER], 'add')
	assert.deepEqual(outcomes, [{ jid: USER, status: '200' }])

	// fetchAllParticipating: 2048 malformed groups must not shadow the valid one.
	const malformed = Array.from({ length: 2048 }, () => node('group', {}))
	const bulkPort = makePort(() => iq([node('groups', {}, [...malformed, node('group', { id: '555', subject: 'G' })])]))
	const bulkGroups = new GroupsService(bulkPort, makeBus())
	const data = await bulkGroups.fetchAllParticipating()
	assert.deepEqual(Object.keys(data), ['555@g.us'])

	// Blocklist: 1024 blank items must not shadow the valid entry.
	const bus = makeBus()
	const notifPort = makePort()
	const notifications = new NotificationsService(notifPort, bus)
	notifications.start()
	const handler = notifPort.handlers.get('notification')
	const blankItems = Array.from({ length: 1024 }, () => node('item', { jid: ' ' }))
	handler(
		node('notification', { from: 's.whatsapp.net', id: 'N49', type: 'account_sync' }, [
			node('blocklist', {}, [...blankItems, node('item', { jid: USER, action: 'block' })])
		])
	)
	await settle(10)
	const blocklistEvents = bus.events.filter(([name]) => name === 'blocklist.update')
	assert.deepEqual(
		blocklistEvents.map(([, payload]) => payload.blocklist),
		[[USER]]
	)
	notifications.dispose()

	// Devices: 1024 blank device entries must not shadow the sender's device.
	// (HB-657 addendum 8 amended the fixture spelling: the device JID
	// now uses the canonical user:device@server form the domain
	// binding accepts; the add. 49 cap mechanism is unchanged.)
	const updates = []
	const devBus = makeBus()
	const devPort = makePort()
	const devNotifications = new NotificationsService(devPort, devBus, { onDevicesUpdate: (update) => updates.push(update) })
	devNotifications.start()
	const devHandler = devPort.handlers.get('notification')
	const blankDevices = Array.from({ length: 1024 }, () => node('device', { jid: ' ' }))
	devHandler(
		node('notification', { from: USER, id: 'N49D', type: 'devices' }, [
			node('update', {}, [...blankDevices, node('device', { jid: '6281234567890:1@s.whatsapp.net' })])
		])
	)
	await settle(10)
	assert.deepEqual(updates, [{ user: USER, action: 'update', devices: ['6281234567890:1@s.whatsapp.net'] }])
	devNotifications.dispose()
})

// ---- HB-982 addendum 51: version-store file read is size-checked first ----

test('HB-982 add. 51: a FIFO version file reads as nothing stored, never hangs', async () => {
	await withTempDir(async (dir) => {
		const fifoPath = path.join(dir, 'version.json')
		execFileSync('mkfifo', [fifoPath])
		const store = createVersionStore({ file: fifoPath })
		const remembered = await Promise.race([
			store.remembered(),
			new Promise((_, reject) => setTimeout(() => reject(new Error('remembered() hung on the FIFO')), 3000))
		])
		assert.equal(remembered, undefined)
	})
	await withTempDir(async (dir) => {
		const filePath = path.join(dir, 'version.json')
		await fs.writeFile(filePath, JSON.stringify({ version: [2, 3000, 1] }))
		const store = createVersionStore({ file: filePath })
		assert.deepEqual(await store.remembered(), [2, 3000, 1], 'a regular stored file still reads')
	})
})

// ---- HB-982 addendum 52: migration record depth cap ----

test('HB-982 add. 52: deeply nested migration records are rejected per file', async () => {
	await withTempDir(async (dir) => {
		await writeFixtureCreds(dir)
		const deep = `${'{"a":'.repeat(5000)}1${'}'.repeat(5000)}`
		await fs.writeFile(path.join(dir, 'session-628222.json'), `{"_sessions":{},"x":${deep}}`)
		await fs.writeFile(path.join(dir, 'session-628333.json'), GENUINE_SESSION)
		await fs.writeFile(path.join(dir, 'app-state-sync-version-critical.json'), `{"version":3,"x":${deep}}`)
		const result = await convertLegacyAuthState(dir)
		const deepSession = result.report.find((item) => item.sourceFile === 'session-628222.json')
		assert.equal(deepSession?.status, 'rejected')
		assert.match(deepSession.detail, /depth cap/)
		const shallow = result.report.find((item) => item.sourceFile === 'session-628333.json')
		assert.equal(shallow?.status, 'moved', 'the shallow session still converts')
		const deepVersion = result.report.find((item) => item.sourceFile === 'app-state-sync-version-critical.json')
		assert.equal(deepVersion?.status, 'rejected')
		assert.equal(result.appStateSyncVersions.length, 0)
	})
})

// ---- HB-982 addendum 53: receive-path identifier caps ----

test('HB-982 add. 53: oversize message ids and participants commit nothing', async () => {
	const h = makeMessagesService()
	try {
		h.inject({
			tag: 'message',
			attrs: { from: USER, id: 'A'.repeat(100_000), type: 'text' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1]) }]
		})
		h.inject({
			tag: 'message',
			attrs: { from: GROUP, participant: `${'9'.repeat(100_000)}@s.whatsapp.net`, id: 'P1', type: 'text' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: new Uint8Array([1]) }]
		})
		await settle()
		assert.equal(h.events.upserts.length, 0, 'no oversize commit')
		assert.equal(h.decryptCalls(), 0, 'no oversize decrypt')
		assert.equal(h.sent.filter((n) => n.tag === 'receipt').length, 0, 'no oversize receipt')
		assert.deepEqual(
			h.events.decryptFailure.map((e) => e.code),
			['messages/missing-address', 'messages/missing-participant']
		)

		h.inject({
			tag: 'message',
			attrs: { from: USER, id: 'OK1', type: 'text' },
			content: [{ tag: 'enc', attrs: { v: '2', type: 'msg' }, content: new Uint8Array([1]) }]
		})
		await settle()
		assert.equal(h.events.upserts.length, 1, 'control message commits')
		assert.ok(h.sent.some((n) => n.tag === 'receipt'), 'control receipt sent')
	} finally {
		h.svc.dispose()
	}
})

// ---- HB-982 addendum 54: reconcile mention person cap ----

test('HB-982 add. 54: reconcile refuses past the mention person cap', () => {
	const identity = new IdentityMap()
	const text300 = Array.from({ length: 300 }, (_, i) => `@628${1000000 + i}`).join(' ')
	assert.equal(codeOf(() => reconcileMentions({ extendedText: { text: text300 } }, identity)), 'content/invalid-mentions')

	const text256 = Array.from({ length: 256 }, (_, i) => `@628${1000000 + i}`).join(' ')
	const result = reconcileMentions({ extendedText: { text: text256 } }, identity)
	assert.equal(result.extendedText.mentions.length, 256, 'exactly at the cap still reconciles')

	// Repeated mentions of one person collapse instead of spending the cap.
	const repeated = Array.from({ length: 1000 }, () => '@6281111111').join(' ')
	const collapsed = reconcileMentions({ extendedText: { text: repeated } }, identity)
	assert.deepEqual(collapsed.extendedText.mentions, ['6281111111@s.whatsapp.net'])
})

// ---- HB-982 addendum 55: signed pre-key enumeration dedupes ----

test('HB-982 add. 55: duplicate signed pre-key ids load once during reseed', async () => {
	const base = new InMemorySignalStore()
	const seedProvider = new EngineSignalProvider(base)
	const seedBundle = await seedProvider.ownPreKeyBundle({ oneTimeCount: 1 })
	const signedId = seedBundle.signedPreKey.keyId

	let signedLoads = 0
	const wrap = (ids) => ({
		loadIdentity: () => base.loadIdentity(),
		saveIdentity: (id) => base.saveIdentity(id),
		loadRegistrationId: () => base.loadRegistrationId(),
		saveRegistrationId: (id) => base.saveRegistrationId(id),
		loadPreKey: (id) => base.loadPreKey(id),
		savePreKey: (r) => base.savePreKey(r),
		removePreKey: (id) => base.removePreKey(id),
		preKeyIds: () => base.preKeyIds(),
		loadSignedPreKey: (id) => {
			signedLoads += 1
			return base.loadSignedPreKey(id)
		},
		saveSignedPreKey: (r) => base.saveSignedPreKey(r),
		signedPreKeyIds: async () => ids,
		loadPreKeyHighWater: () => base.loadPreKeyHighWater(),
		savePreKeyHighWater: (m) => base.savePreKeyHighWater(m),
		loadSession: (a) => base.loadSession(a),
		saveSession: (a, s) => base.saveSession(a, s),
		removeSession: (a) => base.removeSession(a),
		sessionAddresses: () => base.sessionAddresses(),
		loadPeerIdentity: (i) => base.loadPeerIdentity(i),
		savePeerIdentity: (i, k) => base.savePeerIdentity(i, k),
		removePeerIdentity: (i) => base.removePeerIdentity(i),
		peerIdentityIds: () => base.peerIdentityIds(),
		loadRetiredSenderKeyIds: (k) => base.loadRetiredSenderKeyIds(k),
		saveRetiredSenderKeyIds: (k, ids2) => base.saveRetiredSenderKeyIds(k, ids2),
		loadSenderKeyState: (k) => base.loadSenderKeyState(k),
		saveSenderKeyState: (k, s) => base.saveSenderKeyState(k, s)
	})
	const donor = new EngineSignalProvider(new InMemorySignalStore())
	const reseed = async (ids) => {
		signedLoads = 0
		const provider = new EngineSignalProvider(wrap(ids))
		await provider.reseedIdentity({ identity: await donor.identityKeyPair(), registrationId: 888 })
		return signedLoads
	}

	const loads1000 = await reseed(Array.from({ length: 1000 }, () => signedId))
	assert.ok(loads1000 <= 3, `1000 duplicate ids loaded the signed pre-key ${loads1000} times`)
	const loads1001 = await reseed(Array.from({ length: 1001 }, () => signedId))
	assert.ok(loads1001 <= 3, '1001 copies of one id still reseed')
})

// ---- HB-982 addendum 56: community bulk caps count valid entries ----

test('HB-982 add. 56: valid communities and linked groups behind invalid ones are kept', async () => {
	const malformed = Array.from({ length: 2048 }, () => node('community', {}))
	const port = makePort(() => iq([node('communities', {}, [...malformed, node('community', { id: '555', subject: 'C' })])]))
	const communities = new CommunitiesService(port, makeBus())
	const data = await communities.communityFetchAllParticipating()
	assert.deepEqual(Object.keys(data), ['555@g.us'])

	const linkedPort = makePort((sent) => {
		const childTag = sent.content?.[0]?.tag
		if (childTag === 'sub_groups') {
			const invalid = Array.from({ length: 2048 }, () => node('group', { id: ' ' }))
			return iq([node('sub_groups', {}, [...invalid, node('group', { id: '777', subject: 'Linked' })])])
		}
		return iq([node('group', { id: '555', subject: 'Community' }, [node('parent', {}, [])])])
	})
	const linkedCommunities = new CommunitiesService(linkedPort, makeBus())
	const linked = await linkedCommunities.communityFetchLinkedGroups('555@g.us')
	assert.deepEqual(
		linked.linkedGroups.map((g) => g.id),
		['777@g.us']
	)
})

// ---- HB-982 addendum 57: stub parameters and custom hosts count valid entries ----

test('HB-982 add. 57: stub reasons and custom hosts behind junk entries are kept', async () => {
	const junkParams = Array.from({ length: 64 }, () => 42)
	const result = inspectMediaDownload({ messageStubParameters: [...junkParams, 'view once unavailable'] })
	assert.equal(result.status, 'unavailable')
	assert.equal(result.reason, 'view-once-unavailable')

	const urls = []
	const fetch = async (url) => {
		urls.push(String(url))
		const body = enc.encode(JSON.stringify({ direct_path: '/dl/ok', url: 'https://mmg.whatsapp.net/dl/ok' }))
		return {
			ok: true,
			status: 200,
			json: async () => JSON.parse(dec.decode(body)),
			arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
			headers: { get: () => null }
		}
	}
	const customUploadHosts = [...Array.from({ length: 256 }, () => ''), 'custom.example.test']
	const media = new MediaService(new MediaFakePort(), undefined, { fetch, customUploadHosts })
	await media.uploadMedia(new Uint8Array([1, 2, 3]), { mediaType: 'image', mediaKey: new Uint8Array(32).fill(9) })
	assert.ok(urls.length >= 1)
	assert.match(urls[0], /^https:\/\/custom\.example\.test\//, 'the valid custom host behind 256 empties is used first')
})

// ---- HB-982 addendum 58: status fetch counts extracted entries ----

test('HB-982 add. 58: status fetch keeps valid entries behind non-status and duplicate pulls', () => {
	const nonStatus = Array.from({ length: 10_000 }, (_, i) => ({
		chatId: 'x@g.us',
		id: `n${i}`,
		from: USER,
		timestamp: 1,
		content: { text: 'x' }
	}))
	const tail = { chatId: 'status@broadcast', id: 'tail', from: USER, timestamp: 2, content: { text: 'tail' } }
	const store = makeStatusStore()
	const saved = store.fetchStatuses([...nonStatus, tail])
	assert.deepEqual(
		saved.map((entry) => entry.id),
		['tail']
	)
	assert.equal(store.size, 1)

	const dup = { chatId: 'status@broadcast', id: 'dup', from: USER, timestamp: 1, content: { text: 'd' } }
	const store2 = makeStatusStore()
	const saved2 = store2.fetchStatuses([...Array.from({ length: 10_000 }, () => dup), tail])
	assert.deepEqual(
		saved2.map((entry) => entry.id),
		['dup', 'tail']
	)
	assert.equal(store2.size, 2)
})

// ---- HB-982 addendum 50 (guard: closed by addendum 31) -----------------------

test('HB-982 add. 50: status content copy breadth is capped, not just depth', () => {
	const store = makeStatusStore()
	assert.equal(
		codeOf(() =>
			store.saveStatus({
				id: 'wide',
				author: USER,
				timestamp: 1,
				content: { items: Array.from({ length: 200_000 }, () => 1) }
			})
		),
		'runtime/status-invalid-entry'
	)
	assert.equal(store.size, 0, 'the over-breadth entry is not stored')
	assert.ok(store.saveStatus({ id: 'narrow', author: USER, timestamp: 1, content: { items: [1, 2, 3] } }))
	assert.deepEqual(store.getStatuses()[0].content, { items: [1, 2, 3] })
})
