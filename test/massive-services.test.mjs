// Massive-update (services layer) regression tests.
//
// Each test here pins one verified hunt finding; every one was proven
// to fail (or hang) against the pre-fix code with an offline probe
// before the fix landed:
// - HB-530 ADDENDUM: the media timeout covered time-to-headers only;
//   a stalled body read (download stream / arrayBuffer, upload
//   json()) hung forever. The timeout now stays armed until the body
//   is fully read.
// - Poll voters: PollManager.voters grew without bound past the
//   10_000-voter cap the votes map enforces.
// - Messages retry receipt: a 1:1 retry re-send called sendWithRetry
//   directly and jumped the per-chat lock; it now goes through send().
// - Messages inbound: a message stanza whose content carried a null
//   child threw a raw TypeError in the enc lookup and died silently
//   (no decrypt-failure event); the lookup is now guarded.
// - Messages restart: start() after dispose() never cleared the
//   disposed latch, so every send after a host restart rejected with
//   'messages/disposed'.
// - Media download: an unknown mediaType was fetched first and only
//   failed later on the MAC; it is now rejected before any fetch.

import assert from 'node:assert/strict'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { IdentityMap } from '../dist/esm/identity/index.js'
import { MediaService } from '../dist/esm/services/media.js'
import { MessagesService } from '../dist/esm/services/messages.js'
import { PollManager } from '../dist/esm/services/poll.js'
import { EngineSignalProvider } from '../dist/esm/signal/index.js'

const A_JID = '628111@s.whatsapp.net'
const B_JID = '628222@s.whatsapp.net'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const instantSleep = async () => {}

const waitFor = async (predicate, label) => {
	for (let i = 0; i < 200; i++) {
		if (predicate()) {
			return
		}

		await sleep(5)
	}

	throw new Error(`timed out waiting for ${label}`)
}

// ---- fake SessionPort for MessagesService -----------------------------------

class FakePort {
	constructor(signal, meJid) {
		this.signal = signal
		this.identity = new IdentityMap()
		this.sent = []
		this.handlers = new Map()
		this.meJid = meJid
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
		return () => { set.delete(handler) } // fix2024: void ack; delete() boolean is a refused primitive ack
	}

	state() {
		return 'registered'
	}

	creds() {
		return this.meJid ? { me: { id: this.meJid } } : undefined
	}

	inject(node) {
		for (const handler of [...(this.handlers.get(node.tag) ?? [])]) {
			handler(node)
		}
	}

	messagesWithId(id) {
		return this.sent.filter((node) => node.tag === 'message' && node.attrs.id === id)
	}
}

const bundleFor = async (provider, preKeyStart = 1) => {
	const identity = await provider.identityKeyPair()
	const registrationId = await provider.registrationId()
	const signed = await provider.generateSignedPreKey(1)
	const preKeys = await provider.generatePreKeys(preKeyStart, 1)
	const first = preKeys[0]
	assert.ok(first)
	return {
		registrationId,
		identityKey: identity.publicKey,
		signedPreKey: { keyId: signed.keyId, publicKey: signed.keyPair.publicKey, signature: signed.signature },
		oneTimePreKey: { keyId: first.keyId, publicKey: first.keyPair.publicKey }
	}
}

const pairedProviders = async () => {
	const a = new EngineSignalProvider()
	const b = new EngineSignalProvider()
	await a.processPeerBundle('628222', await bundleFor(b))
	await b.processPeerBundle('628111', await bundleFor(a, 100))
	return { a, b }
}

// ---- fake SessionPort + fetches for MediaService ----------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

const mediaConnResult = (hostnames) =>
	iqResult([
		node('media_conn', { auth: 'auth-token', ttl: '3600' }, hostnames.map((hostname) => node('host', { hostname })))
	])

class MediaFakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = () => mediaConnResult(['media.example.test'])
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		return this.responder(queriedNode)
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => { this.handlers.get(tag).delete(handler) } // fix1992: void ack; delete() boolean is a refused primitive ack
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net', name: 'Tester' }, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

// ---- HB-530 ADDENDUM: body-phase timeout ------------------------------------

test('HB-530 addendum: a download whose body stream stalls after headers times out (service/media-timeout)', async () => {
	const port = new MediaFakePort()
	const stalledBodyFetch = async () => ({
		ok: true,
		status: 200,
		json: async () => ({}),
		arrayBuffer: async () => new ArrayBuffer(0),
		body: new ReadableStream({ start() {} })
	})
	const media = new MediaService(port, undefined, { fetch: stalledBodyFetch, timeoutMs: 100 })
	const started = Date.now()
	await assert.rejects(
		() =>
			media.downloadMedia({
				url: 'https://mmg.whatsapp.net/mms/image/abc',
				mediaKey: new Uint8Array(32).fill(9),
				mediaType: 'image'
			}),
		(err) => err.code === 'service/media-timeout'
	)
	assert.ok(Date.now() - started < 2000, 'the stalled body must time out, not hang')
})

test('HB-530 addendum: a download whose arrayBuffer() never resolves times out (service/media-timeout)', async () => {
	const port = new MediaFakePort()
	const stalledBufferFetch = async () => ({
		ok: true,
		status: 200,
		json: async () => ({}),
		arrayBuffer: async () => new Promise(() => {})
	})
	const media = new MediaService(port, undefined, { fetch: stalledBufferFetch, timeoutMs: 100 })
	const started = Date.now()
	await assert.rejects(
		() =>
			media.downloadMedia({
				url: 'https://mmg.whatsapp.net/mms/image/abc',
				mediaKey: new Uint8Array(32).fill(9),
				mediaType: 'image'
			}),
		(err) => err.code === 'service/media-timeout'
	)
	assert.ok(Date.now() - started < 2000, 'the stalled body must time out, not hang')
})

test('HB-530 addendum: an upload whose body read never resolves times out (service/media-timeout)', async () => {
	const port = new MediaFakePort()
	// HB-638 moved the upload body read from response.json() to the
	// bounded reader, so the stall point is now arrayBuffer() — the
	// timeout still guards the body phase exactly as before.
	const neverJsonFetch = async () => ({
		ok: true,
		status: 200,
		arrayBuffer: async () => new Promise(() => {})
	})
	const media = new MediaService(port, undefined, { fetch: neverJsonFetch, timeoutMs: 100 })
	const started = Date.now()
	await assert.rejects(
		() => media.uploadMedia(new TextEncoder().encode('hello media world'), { mediaType: 'image' }),
		(err) => err.code === 'service/media-timeout'
	)
	assert.ok(Date.now() - started < 2000, 'the stalled json body must time out, not hang')
})

test('HB-530 addendum control: a prompt body still round-trips after the timeout rework', async () => {
	const port = new MediaFakePort()
	let stored = null
	const fakeFetch = async (url, init) => {
		if (init.method === 'POST') {
			stored = new Uint8Array(init.body)
			// HB-638: the upload path reads the body bounded and
			// JSON.parses it, so the fake must carry the JSON bytes
			// through arrayBuffer like a real Response.
			const body = new TextEncoder().encode(
				JSON.stringify({ direct_path: '/mms/image/abc', url: 'https://mmg.whatsapp.net/mms/image/abc' })
			)
			return {
				ok: true,
				status: 200,
				json: async () => JSON.parse(new TextDecoder().decode(body)),
				arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
			}
		}

		return {
			ok: true,
			status: 200,
			json: async () => ({}),
			arrayBuffer: async () => stored.buffer.slice(stored.byteOffset, stored.byteOffset + stored.byteLength)
		}
	}
	const media = new MediaService(port, undefined, { fetch: fakeFetch, timeoutMs: 5000 })
	const plaintext = new TextEncoder().encode('hello media world')
	const uploaded = await media.uploadMedia(plaintext, { mediaType: 'image' })
	const downloaded = await media.downloadMedia({
		directPath: uploaded.directPath,
		mediaKey: uploaded.mediaKey,
		mediaType: 'image',
		mediaHost: 'media.example.test'
	})
	assert.deepEqual(new Uint8Array(downloaded), plaintext)
})

// ---- media: unknown media type rejected before any fetch ---------------------

test('massive-services: downloadMedia with an unknown media type rejects before fetching', async () => {
	let fetchCalls = 0
	const fakeFetch = async () => {
		fetchCalls += 1
		return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new ArrayBuffer(0) }
	}
	const port = new MediaFakePort()
	const media = new MediaService(port, undefined, { fetch: fakeFetch, timeoutMs: 5000 })
	await assert.rejects(
		() =>
			media.downloadMedia({
				url: 'https://mmg.whatsapp.net/x',
				mediaKey: new Uint8Array(32).fill(1),
				mediaType: 'bogus'
			}),
		(err) => err.code === 'service/invalid-request'
	)
	assert.equal(fetchCalls, 0, 'no fetch may happen for a media type with no recorded keys')
	await assert.rejects(() => media.downloadMedia(null), (err) => err.code === 'service/invalid-request')
	assert.equal(fetchCalls, 0)
})

// ---- poll: voter list stays within the voter cap ------------------------------

test('massive-services: the poll voter list evicts the oldest voter at the 10_000 cap', async () => {
	const stubMessages = { onContent: undefined, send: async () => ({ id: 'POLL-1' }) }
	const manager = new PollManager(stubMessages)
	const created = await manager.createPoll('628222@s.whatsapp.net', 'q?', ['a', 'b'])
	for (let i = 0; i < 10050; i++) {
		manager.ingestDecodedVote({ pollId: created.id, voter: `628${i}@s.whatsapp.net`, selectedHashes: [created.optionHashes[0]] })
	}

	// HB-1004 addendum 172 (G46): createPoll returns a copy,
	// like getPoll always did — the live voter state is read
	// back through getPoll, not through the creation snapshot.
	const poll = manager.getPoll(created.id)
	assert.equal(poll.voters.length, 10000, 'the voter list must not grow past MAX_VOTERS_PER_POLL')
	assert.equal(poll.votes.size, 10000)
	assert.equal(poll.votes.get('6280@s.whatsapp.net'), undefined, 'the oldest voter is evicted with their vote')
	assert.ok(poll.votes.get('62810049@s.whatsapp.net') !== undefined, 'the newest voter is kept')
	const results = manager.getResults(poll.id)
	assert.equal(results.totalVoters, 10000)
	assert.equal(results.counts.a, 10000)
})

// ---- messages: malformed children --------------------------------------------

test('massive-services: a message stanza with a null content child reports no-enc-node instead of dying silently', async () => {
	const { b } = await pairedProviders()
	const port = new FakePort(b, B_JID)
	const bus = new TypedBus()
	const failures = []
	bus.on('messages.decrypt-failure', (payload) => failures.push(payload))
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()
	port.inject({ tag: 'message', attrs: { from: A_JID, id: 'NULLCHILD' }, content: [null] })
	port.inject({ tag: 'message', attrs: { from: A_JID, id: 'UNDEFCHILD' }, content: [undefined] })
	await waitFor(() => failures.length === 2, 'both malformed stanzas to report')
	assert.deepEqual(
		failures.map((failure) => failure.code),
		['messages/no-enc-node', 'messages/no-enc-node']
	)
	assert.equal(port.sent.length, 0, 'no receipt goes out for a stanza with no enc node')
	service.dispose()
})

// ---- messages: retry receipt respects the per-chat lock ------------------------

test('massive-services: a 1:1 retry re-send waits behind an in-flight send to the same chat', async () => {
	let callNo = 0
	const signal = {
		async encryptForPeer() {
			callNo += 1
			if (callNo === 2) {
				// The locked send's encryption holds the per-chat lock.
				await sleep(600)
			}

			return { kind: 'msg', body: new Uint8Array([callNo]) }
		},
		async encryptForGroup() {
			throw new Error('no group')
		},
		// HB-789 addendum 2: the constructor requires the full
		// send-side surface; this test never reaches either method.
		async createGroupSession() {
			throw new Error('no group')
		},
		async processPeerBundle() {
			throw new Error('no bundle')
		},
		// HB-789 add. 3: the constructor now requires the full
		// receive surface too; complete the stub (unused here).
		async decryptFromPeer() {
			throw new Error('unused')
		},
		async decryptFromGroup() {
			throw new Error('unused')
		},
		async processGroupDistribution() {},
		async resetPeer() {},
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
		},
		async identityKeyPair() {
			const out = new Uint8Array(33)
			out[0] = 5
			out.fill(12, 1)
			return { publicKey: out, privateKey: new Uint8Array(32).fill(13) }
		},
		async registrationId() {
			return 4242
		}
	}
	const port = new FakePort(signal, A_JID)
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()
	await service.send(B_JID, { text: 'orig' }, { messageId: 'M-RETRY' })
	const lockedSend = service.send(B_JID, { text: 'locked' }, { messageId: 'M-LOCKED' })
	await sleep(100)
	port.inject({ tag: 'receipt', attrs: { type: 'retry', from: B_JID, id: 'M-RETRY' } })
	await sleep(200)
	assert.equal(
		port.messagesWithId('M-RETRY').length,
		1,
		'while the lock is held only the original copy may be on the wire; the retry must wait'
	)
	assert.equal(port.messagesWithId('M-LOCKED').length, 0, 'the locked send has not finished yet')
	await lockedSend
	await waitFor(() => port.messagesWithId('M-RETRY').length === 2, 'the retry re-send to land after the lock releases')
	assert.equal(port.messagesWithId('M-LOCKED').length, 1)
	service.dispose()
})

// ---- messages: restart after dispose -------------------------------------------

test('massive-services: start() after dispose() clears the disposed latch, so sends work again', async () => {
	const { a } = await pairedProviders()
	const port = new FakePort(a, A_JID)
	const bus = new TypedBus()
	const service = new MessagesService(port, bus, { sleep: instantSleep })
	service.start()
	service.dispose()
	service.start()
	const stored = await service.send(B_JID, { text: 'after-restart' }, { messageId: 'M-RESTART' })
	assert.equal(stored.id, 'M-RESTART')
	assert.ok(service.messageStore.get(B_JID, 'M-RESTART'))
	service.dispose()
})
