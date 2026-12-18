// L5 domain services tests (Gelombang 4): groups, app-state, chats,
// contacts helpers, presence, newsletter, media, calls/AntiTeleGuard,
// unsupported families, and the events/config surface — all against a
// scriptable fake SessionPort, fully offline.

import assert from 'node:assert/strict'
import { createDecipheriv, createHash, createHmac, hkdfSync } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { readProtoFields } from '../dist/esm/kernel/session/proto.js'
import { AppStatePatcher, boolAction } from '../dist/esm/services/appstate.js'
import { BusinessService } from '../dist/esm/services/business.js'
import { AntiTeleGuard, CallsService } from '../dist/esm/services/calls.js'
import { ChatsService } from '../dist/esm/services/chats.js'
import { ContactsService } from '../dist/esm/services/contacts.js'
import { EXCLUDED_CONFIG_OPTIONS, SERVICE_EVENT_NAMES } from '../dist/esm/services/events-config.js'
import { GroupsService } from '../dist/esm/services/groups.js'
import { MediaService } from '../dist/esm/services/media.js'
import { NewsletterService } from '../dist/esm/services/newsletter.js'
import { PresenceService } from '../dist/esm/services/presence.js'
import { PrivacyService } from '../dist/esm/services/privacy.js'
import { createUnsupportedServices } from '../dist/esm/services/unsupported.js'

// ---- fake SessionPort -------------------------------------------------------

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

class FakePort {
	constructor() {
		this.sent = []
		this.queries = []
		this.handlers = new Map()
		this.responder = null
		this.me = { id: '628111@s.whatsapp.net', name: 'Tester' }
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		if (!this.responder) {
			throw new Error('fake port has no responder configured')
		}

		return this.responder(queriedNode)
	}

	onNode(tag, handler) {
		if (!this.handlers.has(tag)) {
			this.handlers.set(tag, new Set())
		}

		this.handlers.get(tag).add(handler)
		return () => this.handlers.get(tag).delete(handler)
	}

	emitNode(tag, incoming) {
		for (const handler of [...(this.handlers.get(tag) ?? [])]) {
			handler(incoming)
		}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: this.me, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

// ---- groups -----------------------------------------------------------------

const groupResponse = () =>
	iqResult([
		node(
			'group',
			{
				id: '12345@g.us',
				subject: 'Test Group',
				creator: '628111@s.whatsapp.net',
				creation: '1700000000',
				size: '2'
			},
			[
				node('announcement', {}),
				node('participant', { jid: '628111@s.whatsapp.net', type: 'superadmin' }),
				node('participant', { jid: '628222@s.whatsapp.net' }),
				node('description', { id: 'desc1' }, [node('body', {}, new TextEncoder().encode('hello group'))]),
				node('ephemeral', { expiration: '86400' })
			]
		)
	])

test('groups: getGroupMetadata parses a sample response', async () => {
	const port = new FakePort()
	port.responder = () => groupResponse()
	const groups = new GroupsService(port)
	const meta = await groups.getGroupMetadata('12345@g.us')
	assert.equal(meta.id, '12345@g.us')
	assert.equal(meta.subject, 'Test Group')
	assert.equal(meta.owner, '628111@s.whatsapp.net')
	assert.equal(meta.creation, 1700000000)
	assert.equal(meta.announce, true)
	assert.equal(meta.restrict, false)
	assert.equal(meta.ephemeralDuration, 86400)
	assert.equal(meta.description, 'hello group')
	assert.equal(meta.participants.length, 2)
	assert.equal(meta.participants[0].admin, 'superadmin')
	assert.equal(meta.participants[1].admin, undefined)
})

test('groups: participantsUpdate reflects per-participant status, including a 403', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node('add', {}, [
				node('participant', { jid: '628222@s.whatsapp.net' }),
				node('participant', { jid: '628333@s.whatsapp.net', error: '403' })
			])
		])
	const groups = new GroupsService(port)
	const outcomes = await groups.participantsUpdate('12345@g.us', ['628222@s.whatsapp.net', '628333@s.whatsapp.net'], 'add')
	assert.deepEqual(outcomes, [
		{ jid: '628222@s.whatsapp.net', status: '200' },
		{ jid: '628333@s.whatsapp.net', status: '403' }
	])
})

test('groups: an iq error response becomes iq/error with the stanza code', async () => {
	const port = new FakePort()
	port.responder = () => node('iq', { type: 'error' }, [node('error', { code: '401', text: 'not authorized' })])
	const groups = new GroupsService(port)
	await assert.rejects(
		() => groups.getGroupMetadata('12345@g.us'),
		(err) => err.code === 'iq/error' && err.context.stanzaCode === '401'
	)
})

test('groups: a response without a group node is a structured error, not fabricated metadata', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const groups = new GroupsService(port)
	await assert.rejects(
		() => groups.getGroupMetadata('12345@g.us'),
		(err) => err.code === 'groups/invalid-response'
	)
})

// ---- app-state / chats --------------------------------------------------------

const testKeys = () => {
	const seed = (label) => new Uint8Array(createHash('sha256').update(label).digest())
	return {
		keyId: new Uint8Array(Buffer.from('a2V5LWlk', 'base64')),
		indexKey: seed('index'),
		valueEncryptionKey: seed('enc'),
		valueMacKey: seed('vmac'),
		snapshotMacKey: seed('smac'),
		patchMacKey: seed('pmac')
	}
}

const patchFromQuery = (queryNode) => {
	const sync = queryNode.content[0]
	const collection = sync.content[0]
	const patchNode = collection.content[0]
	return { collection, patchBytes: patchNode.content }
}

const decodePatch = (patchBytes) => {
	const fields = readProtoFields(patchBytes)
	const mutationBytes = fields.find((f) => f.field === 2)?.bytes
	const mutation = readProtoFields(mutationBytes)
	const operation = Number(mutation.find((f) => f.field === 1)?.varint ?? -1)
	const recordBytes = mutation.find((f) => f.field === 2)?.bytes
	const record = readProtoFields(recordBytes)
	return {
		operation,
		indexBlob: record.find((f) => f.field === 1)?.bytes,
		valueBlob: record.find((f) => f.field === 2)?.bytes,
		snapshotMac: fields.find((f) => f.field === 4)?.bytes,
		patchMac: fields.find((f) => f.field === 5)?.bytes
	}
}

test('appstate: without keys the patcher throws requires-app-state-keys', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const chats = new ChatsService(port)
	await assert.rejects(
		() => chats.addToFavorites(['628222@s.whatsapp.net']),
		(err) => err.code === 'service/requires-app-state-keys'
	)
	assert.equal(port.queries.length, 0)
})

test('appstate: favorites add sends a SET patch, remove sends a REMOVE patch', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const chats = new ChatsService(port, undefined, patcher)

	await chats.addToFavorites(['628222@s.whatsapp.net'])
	assert.equal(port.queries.length, 1)
	const addQuery = port.queries[0]
	assert.equal(addQuery.attrs.xmlns, 'w:sync:app:state')
	const { collection, patchBytes } = patchFromQuery(addQuery)
	assert.equal(collection.attrs.name, 'regular_low')
	const addPatch = decodePatch(patchBytes)
	assert.equal(addPatch.operation, 0) // SET
	const addRecordIndex = readProtoFields(addPatch.indexBlob)
	assert.equal(addRecordIndex.find((f) => f.field === 1)?.bytes?.length, 32) // index MAC
	const addRecordValue = readProtoFields(addPatch.valueBlob)
	const blob = addRecordValue.find((f) => f.field === 1)?.bytes
	assert.ok(blob.length > 32) // encrypted value || value MAC
	assert.equal(addPatch.snapshotMac.length, 32)
	assert.equal(addPatch.patchMac.length, 32)

	await chats.removeFromFavorites(['628222@s.whatsapp.net'])
	const removePatch = decodePatch(patchFromQuery(port.queries[1]).patchBytes)
	assert.equal(removePatch.operation, 1) // REMOVE
})

test('fix: a transport failure leaves the local version untouched; the next patch reuses base version 0 (HB-519 P1a)', async () => {
	const port = new FakePort()
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const chats = new ChatsService(port, undefined, patcher)
	port.responder = () => {
		throw new Error('transport down')
	}

	await assert.rejects(() => chats.addToFavorites(['628222@s.whatsapp.net']), /transport down/)
	assert.equal(patcher.collectionState('regular_low').version, 0)

	port.responder = () => iqResult([])
	await chats.addToFavorites(['628222@s.whatsapp.net'])
	assert.equal(patchFromQuery(port.queries[1]).collection.attrs.version, '0')
	assert.equal(patcher.collectionState('regular_low').version, 1)
})

test('fix: a server iq error leaves the local version untouched; the next patch reuses base version 0 (HB-519 P1c)', async () => {
	const port = new FakePort()
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const chats = new ChatsService(port, undefined, patcher)
	port.responder = () => node('iq', { type: 'error' }, [node('error', { code: '500', text: 'boom' })])

	await assert.rejects(
		() => chats.addToFavorites(['628222@s.whatsapp.net']),
		(err) => err.code === 'iq/error'
	)
	assert.equal(patcher.collectionState('regular_low').version, 0)

	port.responder = () => iqResult([])
	await chats.addToFavorites(['628222@s.whatsapp.net'])
	assert.equal(patchFromQuery(port.queries[1]).collection.attrs.version, '0')
	assert.equal(patcher.collectionState('regular_low').version, 1)
})

test('fix: building a patch node twice without sending consumes no version (HB-519 P1b)', async () => {
	const port = new FakePort()
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const spec = {
		collection: 'regular_low',
		index: ['favorites'],
		apiVersion: 5,
		operation: 'SET',
		actionField: 56,
		actionInner: boolAction(true)
	}
	const first = patcher.buildPatchNode(spec)
	const second = patcher.buildPatchNode(spec)
	assert.equal(patchFromQuery(first).collection.attrs.version, '0')
	assert.equal(patchFromQuery(second).collection.attrs.version, '0')
	// HB-593 addendum 4: a preview consumes no collection
	// slot at all — no state is stored for it.
	assert.equal(patcher.collectionState('regular_low'), undefined)
})

test('fix: sequential successful patches advance the base version 0 then 1 (HB-519)', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const chats = new ChatsService(port, undefined, patcher)
	await chats.addToFavorites(['628222@s.whatsapp.net'])
	await chats.addToFavorites(['628333@s.whatsapp.net'])
	assert.equal(patchFromQuery(port.queries[0]).collection.attrs.version, '0')
	assert.equal(patchFromQuery(port.queries[1]).collection.attrs.version, '1')
	assert.equal(patcher.collectionState('regular_low').version, 2)
})

test('fix: resyncCollection replaces local state; the next patch builds on the resynced version (HB-519)', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const chats = new ChatsService(port, undefined, patcher)
	await chats.addToFavorites(['628222@s.whatsapp.net'])
	assert.equal(patcher.collectionState('regular_low').version, 1)

	patcher.resyncCollection('regular_low', { version: 7, hash: new Uint8Array(128), indexValueMap: new Map() })
	assert.equal(patcher.collectionState('regular_low').version, 7)
	await chats.addToFavorites(['628333@s.whatsapp.net'])
	assert.equal(patchFromQuery(port.queries[1]).collection.attrs.version, '7')
	assert.equal(patcher.collectionState('regular_low').version, 8)

	assert.throws(
		() => patcher.resyncCollection('regular_low', { version: -1, hash: new Uint8Array(128), indexValueMap: new Map() }),
		(err) => err.code === 'service/invalid-request'
	)
	assert.throws(
		() => patcher.resyncCollection('regular_low', { version: 1, hash: new Uint8Array(16), indexValueMap: new Map() }),
		(err) => err.code === 'service/invalid-request'
	)
})

test('fix: addToFavorites with 300 jids sends two batches and emits one update per batch sent (HB-521)', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const bus = new TypedBus()
	const updates = []
	bus.on('chats.update', (payload) => updates.push(payload))
	const chats = new ChatsService(port, bus, patcher)
	const jids = Array.from({ length: 300 }, (_, i) => `${200 + i}@s.whatsapp.net`)
	await chats.addToFavorites(jids)

	// Two patches went out, not one truncated patch.
	assert.equal(port.queries.length, 2)
	// Each patch's wire action carries exactly its batch's entries:
	// decrypt the value blob (last 32 bytes are the value MAC) and
	// count the repeated field-1 favorites entries inside field 56.
	const countFavorites = (queryNode) => {
		const { valueBlob } = decodePatch(patchFromQuery(queryNode).patchBytes)
		// Record field 2 is a nested message whose field 1 is the
		// encrypted value followed by the 32-byte value MAC.
		const blob = readProtoFields(valueBlob).find((f) => f.field === 1)?.bytes
		const encValue = blob.subarray(0, blob.length - 32)
		const decipher = createDecipheriv('aes-256-cbc', testKeys().valueEncryptionKey, encValue.subarray(0, 16))
		const syncData = Buffer.concat([decipher.update(encValue.subarray(16)), decipher.final()])
		const actionValue = readProtoFields(syncData).find((f) => f.field === 2)?.bytes
		const actionInner = readProtoFields(actionValue).find((f) => f.field === 56)?.bytes
		return readProtoFields(actionInner).filter((f) => f.field === 1).length
	}
	assert.equal(countFavorites(port.queries[0]), 256)
	assert.equal(countFavorites(port.queries[1]), 44)
	// One emit per batch, covering exactly the jids that were sent.
	assert.equal(updates.length, 2)
	assert.equal(updates[0].chats.length, 256)
	assert.equal(updates[1].chats.length, 44)
	assert.deepEqual(
		updates.flatMap((update) => update.chats.map((chat) => chat.id)),
		jids
	)
})

test('chats: chatModify archive rides the same patch path', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const chats = new ChatsService(port, undefined, patcher)
	await chats.chatModify('628222@s.whatsapp.net', { archive: true })
	assert.equal(port.queries.length, 1)
	assert.equal(port.queries[0].attrs.xmlns, 'w:sync:app:state')
})

test('chats: direct-chat theme methods are explicit unsupported errors', async () => {
	const port = new FakePort()
	const chats = new ChatsService(port)
	await assert.rejects(
		() => chats.setDirectChatWallpaper('628222@s.whatsapp.net'),
		(err) => err.code === 'service/unsupported' && /direct-chat theme/.test(err.message)
	)
	await assert.rejects(
		() => chats.setDirectChatColorScheme('628222@s.whatsapp.net', 'scheme-1'),
		(err) => err.code === 'service/unsupported'
	)
})

// ---- contacts -----------------------------------------------------------------

test('contacts: fetchStatus parses a usync status response', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node('usync', {}, [
				node('list', {}, [
					node('user', { jid: '628222@s.whatsapp.net' }, [node('status', { t: '1700000000' }, 'busy right now')])
				])
			])
		])
	const contacts = new ContactsService(port)
	const status = await contacts.fetchStatus('628222@s.whatsapp.net')
	assert.equal(status.status, 'busy right now')
	assert.equal(status.setAt.getTime(), 1700000000000)
})

test('contacts: onWhatsApp parses contact protocol results', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node('usync', {}, [
				node('list', {}, [
					node('user', { jid: '628222@s.whatsapp.net' }, [node('contact', { type: 'in' })]),
					node('user', { jid: '628333@s.whatsapp.net' }, [node('contact', { type: 'out' })])
				])
			])
		])
	const contacts = new ContactsService(port)
	const results = await contacts.onWhatsApp(['628222', '628333'])
	assert.deepEqual(results, [
		{ jid: '628222@s.whatsapp.net', exists: true },
		{ jid: '628333@s.whatsapp.net', exists: false }
	])
})

// ---- presence -------------------------------------------------------------------

test('presence: global types send a presence node, chatstate types send a chatstate node', async () => {
	const port = new FakePort()
	const presence = new PresenceService(port)
	await presence.sendPresenceUpdate('available')
	assert.equal(port.sent[0].tag, 'presence')
	assert.equal(port.sent[0].attrs.type, 'available')

	await presence.sendPresenceUpdate('composing', '628222@s.whatsapp.net')
	assert.equal(port.sent[1].tag, 'chatstate')
	assert.equal(port.sent[1].attrs.to, '628222@s.whatsapp.net')
	assert.equal(port.sent[1].content[0].tag, 'composing')

	await presence.sendPresenceUpdate('recording', '628222@s.whatsapp.net')
	assert.equal(port.sent[2].content[0].tag, 'composing')
	assert.equal(port.sent[2].content[0].attrs.media, 'audio')

	await assert.rejects(
		() => presence.sendPresenceUpdate('composing'),
		(err) => err.code === 'service/invalid-request'
	)
})

// ---- newsletter -------------------------------------------------------------------

const mexResponder = (payloadByPath) => (queryNode) => {
	const queryChild = queryNode.content[0]
	const body = JSON.parse(Buffer.from(queryChild.content).toString('utf-8'))
	const queryId = queryChild.attrs.query_id
	const data = payloadByPath[queryId]
	return iqResult([node('result', {}, JSON.stringify({ data }))])
}

test('newsletter: metadata parses the create-shaped mex payload and follow issues the follow query', async () => {
	const port = new FakePort()
	port.responder = mexResponder({
		'6563316087068696': {
			xwa2_newsletter: {
				id: '999@newsletter',
				thread_metadata: {
					name: { text: 'Channel One' },
					description: { text: 'about' },
					subscribers_count: '12',
					creation_time: '1700000000'
				},
				viewer_metadata: { mute: 'OFF' }
			}
		},
		'24404358912487870': { xwa2_newsletter_join_v2: { id: '999@newsletter' } }
	})
	const newsletter = new NewsletterService(port)
	const meta = await newsletter.getNewsletterMetadata('999@newsletter')
	assert.equal(meta.id, '999@newsletter')
	assert.equal(meta.name, 'Channel One')
	assert.equal(meta.description, 'about')
	assert.equal(meta.subscribers, 12)
	assert.equal(meta.muteState, 'OFF')

	await newsletter.followNewsletter('999@newsletter')
	assert.equal(port.queries.length, 2)
	assert.equal(port.queries[1].content[0].attrs.query_id, '24404358912487870')
})

// ---- media -------------------------------------------------------------------------

test('media: upload then download round-trips through a fake fetch; a corrupted MAC fails', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'media.example.test' })])
		])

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
			// HB-877 addendum 19: the body proves its
			// completeness (content-length), so a corrupted
			// MAC is the terminal verdict this test pins;
			// without a proven total the same corruption
			// fails over to the next host instead.
			headers: { get: (name) => (name === 'content-length' ? String(stored.length) : null) },
			json: async () => ({}),
			arrayBuffer: async () => stored.buffer.slice(stored.byteOffset, stored.byteOffset + stored.byteLength)
		}
	}

	const media = new MediaService(port, undefined, { fetch: fakeFetch })
	const plaintext = new TextEncoder().encode('hello media world')
	const uploaded = await media.uploadMedia(plaintext, { mediaType: 'image' })
	assert.equal(uploaded.directPath, '/mms/image/abc')
	assert.equal(uploaded.mediaKey.length, 32)

	const downloaded = await media.downloadMedia({
		directPath: uploaded.directPath,
		mediaKey: uploaded.mediaKey,
		mediaType: 'image',
		mediaHost: 'media.example.test'
	})
	assert.deepEqual(new Uint8Array(downloaded), plaintext)

	// Corrupt one MAC byte: verification must fail before decryption.
	const corrupted = new Uint8Array(stored)
	corrupted[corrupted.length - 1] ^= 0xff
	stored = corrupted
	await assert.rejects(
		() =>
			media.downloadMedia({
				directPath: uploaded.directPath,
				mediaKey: uploaded.mediaKey,
				mediaType: 'image',
				mediaHost: 'media.example.test'
			}),
		(err) => err.code === 'service/media-mac-mismatch'
	)
})

test('media: key derivation matches the recorded HKDF layout', () => {
	// Guards the test rig itself: HKDF expansion of a known key yields a
	// 112-byte stream whose iv/cipher/mac slices are stable.
	const key = new Uint8Array(32).fill(7)
	const expanded = new Uint8Array(hkdfSync('sha256', key, new Uint8Array(0), new TextEncoder().encode('WhatsApp Image Keys'), 112))
	assert.equal(expanded.length, 112)
	const mac = createHmac('sha256', expanded.subarray(48, 80)).update('x').digest()
	assert.equal(mac.length, 32)
})

test('fix: downloadMedia refuses non-https urls and foreign hosts before fetching (HB-522)', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node('media_conn', { auth: 'auth-token', ttl: '3600' }, [node('host', { hostname: 'mmg.whatsapp.net' })])
		])

	let stored = null
	const requestedUrls = []
	const fakeFetch = async (url, init) => {
		requestedUrls.push(url)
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
			// HB-877 addendum 19: the body proves its
			// completeness (content-length), so a corrupted
			// MAC is the terminal verdict this test pins;
			// without a proven total the same corruption
			// fails over to the next host instead.
			headers: { get: (name) => (name === 'content-length' ? String(stored.length) : null) },
			json: async () => ({}),
			arrayBuffer: async () => stored.buffer.slice(stored.byteOffset, stored.byteOffset + stored.byteLength)
		}
	}

	const media = new MediaService(port, undefined, { fetch: fakeFetch })
	const plaintext = new TextEncoder().encode('hello media world')
	const uploaded = await media.uploadMedia(plaintext, { mediaType: 'image' })
	const key = uploaded.mediaKey

	// P1a: plain http to a loopback host is refused without any fetch.
	await assert.rejects(
		() => media.downloadMedia({ url: 'http://127.0.0.1:9/evil.bin', mediaKey: key, mediaType: 'image' }),
		(err) => err.code === 'service/invalid-request'
	)
	// P1c: https on a foreign host is refused without any fetch.
	await assert.rejects(
		() => media.downloadMedia({ url: 'https://not-wa.evil.example/x.bin', mediaKey: key, mediaType: 'image' }),
		(err) => err.code === 'service/invalid-request'
	)
	// A suffix trick does not smuggle a foreign host past the allowlist.
	await assert.rejects(
		() => media.downloadMedia({ url: 'https://evilwhatsapp.net/x.bin', mediaKey: key, mediaType: 'image' }),
		(err) => err.code === 'service/invalid-request'
	)
	// A malformed url is a structured error, never a raw TypeError.
	await assert.rejects(
		() => media.downloadMedia({ url: 'not a url', mediaKey: key, mediaType: 'image' }),
		(err) => err.code === 'service/invalid-request'
	)
	// Nothing was fetched at all yet: only the upload POST went out.
	assert.equal(requestedUrls.length, 1)
	assert.equal(requestedUrls.filter((url) => url.includes('evil')).length, 0)

	// P1b: a foreign mediaHost with a directPath falls back to the default host.
	const downloaded = await media.downloadMedia({
		directPath: '/mms/image/abc',
		mediaKey: key,
		mediaType: 'image',
		mediaHost: 'evil.example.test'
	})
	assert.deepEqual(new Uint8Array(downloaded), plaintext)
	assert.equal(requestedUrls.at(-1), 'https://mmg.whatsapp.net/mms/image/abc')

	// Allowlisted hosts pass: the operator host and the CDN host.
	await media.downloadMedia({ url: 'https://mmg.whatsapp.net/mms/image/abc', mediaKey: key, mediaType: 'image' })
	await media.downloadMedia({ url: 'https://scontent.fbcdn.net/mms/image/abc', mediaKey: key, mediaType: 'image' })
	assert.equal(requestedUrls.at(-1), 'https://scontent.fbcdn.net/mms/image/abc')
})

test('fix: a download past the size cap aborts mid-stream and never buffers the whole blob (HB-522)', async () => {
	const port = new FakePort()
	let yielded = 0
	let cancelled = false
	const body = new ReadableStream({
		pull(controller) {
			if (yielded >= 4) {
				controller.close()
				return
			}

			yielded += 1
			controller.enqueue(new Uint8Array(1024).fill(yielded))
		},
		cancel() {
			cancelled = true
		}
	})
	const fakeFetch = async () => ({
		ok: true,
		status: 200,
		json: async () => ({}),
		arrayBuffer: async () => {
			throw new Error('arrayBuffer must not be used when a stream is present')
		},
		body
	})
	const media = new MediaService(port, undefined, { fetch: fakeFetch, maxDownloadBytes: 1024 })
	await assert.rejects(
		() =>
			media.downloadMedia({
				url: 'https://mmg.whatsapp.net/mms/image/abc',
				mediaKey: new Uint8Array(32).fill(9),
				mediaType: 'image'
			}),
		(err) => err.code === 'service/media-too-large'
	)
	// The reader was cancelled the moment the cap was crossed, and the
	// stream was never drained: at most one speculative chunk past the
	// crossing was pulled, never all four.
	assert.equal(cancelled, true)
	assert.ok(yielded < 4, `expected the stream to stop early, but ${yielded} chunks were pulled`)
})

test('fix: a download past the size cap is refused on the arrayBuffer fallback too (HB-522)', async () => {
	const port = new FakePort()
	const fakeFetch = async () => ({
		ok: true,
		status: 200,
		json: async () => ({}),
		arrayBuffer: async () => new ArrayBuffer(2048)
	})
	const media = new MediaService(port, undefined, { fetch: fakeFetch, maxDownloadBytes: 1024 })
	await assert.rejects(
		() =>
			media.downloadMedia({
				url: 'https://mmg.whatsapp.net/mms/image/abc',
				mediaKey: new Uint8Array(32).fill(9),
				mediaType: 'image'
			}),
		(err) => err.code === 'service/media-too-large'
	)
})

// ---- privacy -------------------------------------------------------------------------

test('privacy: settings parse per category and the mex family is unsupported', async () => {
	const port = new FakePort()
	port.responder = (queryNode) => {
		if (queryNode.attrs.type === 'get') {
			return iqResult([
				node('privacy', {}, [node('category', { name: 'last', value: 'all' }), node('category', { name: 'profile', value: 'contacts' })])
			])
		}

		return iqResult([])
	}
	const privacy = new PrivacyService(port)
	const settings = await privacy.fetchPrivacySettings()
	assert.deepEqual(settings, { last: 'all', profile: 'contacts' })
	await privacy.setLastSeenPrivacy('none')
	assert.equal(port.queries[1].content[0].content[0].attrs.name, 'last')
	await assert.rejects(
		() => privacy.updateTextStatus(),
		(err) => err.code === 'service/unsupported'
	)
})

// ---- business ----------------------------------------------------------------------------

test('business: catalog parses products and the paging cursor', async () => {
	const port = new FakePort()
	port.responder = () =>
		iqResult([
			node('product_catalog', {}, [
				node('product', {}, [
					node('id', {}, 'p1'),
					node('name', {}, 'Shoes'),
					node('price', {}, '1500'),
					node('currency', {}, 'USD')
				]),
				node('paging', {}, [node('after', {}, 'cursor-2')])
			])
		])
	const business = new BusinessService(port)
	const catalog = await business.getCatalog('628111@s.whatsapp.net')
	assert.equal(catalog.products.length, 1)
	assert.equal(catalog.products[0].name, 'Shoes')
	assert.equal(catalog.products[0].price, 1500)
	assert.equal(catalog.nextPageCursor, 'cursor-2')
})

// ---- calls / AntiTeleGuard ------------------------------------------------------------------

const callOffer = (from, callId, video = false) =>
	node('call', { from, t: '1700000000' }, [
		node('offer', { 'call-id': callId, from }, video ? [node('video', {})] : [])
	])

const makeGuard = (port, options) => {
	const bus = new TypedBus()
	const events = []
	bus.on('call.rejected', (payload) => events.push(payload))
	const guard = new AntiTeleGuard(port, bus, options)
	guard.start()
	return { guard, events }
}

test('calls: rejectCall builds the recorded reject stanza', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const calls = new CallsService(port)
	await calls.rejectCall('628222@s.whatsapp.net', 'call-1')
	const sent = port.queries[0]
	assert.equal(sent.tag, 'call')
	assert.equal(sent.content[0].tag, 'reject')
	assert.equal(sent.content[0].attrs['call-id'], 'call-1')
	assert.equal(sent.content[0].attrs['call-creator'], '628222@s.whatsapp.net')
})

test('fix: rejectCall throws iq/error when the server rejects the call stanza (HB-520)', async () => {
	const port = new FakePort()
	port.responder = () => node('iq', { type: 'error' }, [node('error', { code: '404', text: 'not found' })])
	const calls = new CallsService(port)
	await assert.rejects(
		() => calls.rejectCall('628222@s.whatsapp.net', 'call-1'),
		(err) => err.code === 'iq/error' && err.context.stanzaCode === '404'
	)
})

test('fix: reactToMessage throws iq/error when the server rejects the reaction (HB-520)', async () => {
	const port = new FakePort()
	port.responder = () => node('iq', { type: 'error' }, [node('error', { code: '404', text: 'not found' })])
	const newsletter = new NewsletterService(port)
	await assert.rejects(
		() => newsletter.reactToMessage('999@newsletter', 'msg-1', '❤️'),
		(err) => err.code === 'iq/error' && err.context.stanzaCode === '404'
	)

	// A non-error reply still resolves: the reaction stanza is not an
	// iq, so only the error shape is validated, never the tag.
	port.responder = () => iqResult([])
	await newsletter.reactToMessage('999@newsletter', 'msg-1', '❤️')
	assert.equal(port.queries.length, 2)
})

test('anti-tele: an offer is rejected and auto-replied once per cooldown window', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	let now = 1_000_000
	const replies = []
	const { guard, events } = makeGuard(port, {
		autoReplyText: 'no calls please',
		cooldownMs: 60_000,
		now: () => now,
		sendText: async (jid, text) => {
			replies.push({ jid, text })
		}
	})

	port.emitNode('call', callOffer('628222@s.whatsapp.net', 'c1'))
	await flush()
	assert.equal(port.queries.length, 1)
	assert.deepEqual(replies, [{ jid: '628222@s.whatsapp.net', text: 'no calls please' }])
	assert.deepEqual(events, [{ from: '628222@s.whatsapp.net', callId: 'c1', video: false, replied: true }])

	// Second offer inside the cooldown: still rejected, no second reply.
	port.emitNode('call', callOffer('628222@s.whatsapp.net', 'c2'))
	await flush()
	assert.equal(port.queries.length, 2)
	assert.equal(replies.length, 1)
	assert.equal(events[1].replied, false)

	// After the cooldown lapses the reply goes out again.
	now += 61_000
	port.emitNode('call', callOffer('628222@s.whatsapp.net', 'c3'))
	await flush()
	assert.equal(replies.length, 2)
	guard.dispose()
})

test('anti-tele: disabled guard does nothing; video offers are rejected when rejectVideo is on', async () => {
	const port = new FakePort()
	port.responder = () => iqResult([])
	const { guard } = makeGuard(port, { enabled: false })
	port.emitNode('call', callOffer('628222@s.whatsapp.net', 'c1'))
	await flush()
	assert.equal(port.queries.length, 0)
	guard.dispose()

	const port2 = new FakePort()
	port2.responder = () => iqResult([])
	const second = makeGuard(port2, { rejectVideo: true })
	port2.emitNode('call', callOffer('628333@s.whatsapp.net', 'v1', true))
	await flush()
	assert.equal(port2.queries.length, 1)
	assert.equal(second.events[0].video, true)
	second.guard.dispose()

	const port3 = new FakePort()
	port3.responder = () => iqResult([])
	const third = makeGuard(port3, { rejectVideo: false })
	port3.emitNode('call', callOffer('628333@s.whatsapp.net', 'v2', true))
	await flush()
	assert.equal(port3.queries.length, 0)
	third.guard.dispose()
})

// ---- unsupported ----------------------------------------------------------------------------

test('unsupported: one method per family throws service/unsupported', async () => {
	const services = createUnsupportedServices()
	const calls = [
		() => services.graphql.listEvents(),
		() => services.interop.sendInteropMessage(),
		() => services.managedAccount.managedAccountQuery(),
		() => services.registration.hasPassword()
	]
	for (const call of calls) {
		await assert.rejects(call, (err) => err.code === 'service/unsupported')
	}
})

// ---- events-config -----------------------------------------------------------------------------

// Batch 3.0.25 amendment: three additive service events
// landed this batch — broadcast-lists.upsert/delete
// (HB-1062) and group.member-tag.update (item 148) — so
// the recorded count moves 39 → 42.
// Batch 3.0.28 feature amendment: reachout-timelock.update
// landed with the reachout-timelock allocation, so the
// recorded count moves 42 → 43.
test('events-config: SERVICE_EVENT_NAMES has exactly 43 unique entries and exclusions are recorded', () => {
	assert.equal(SERVICE_EVENT_NAMES.length, 43)
	assert.equal(new Set(SERVICE_EVENT_NAMES).size, 43)
	assert.ok(SERVICE_EVENT_NAMES.includes('interop'))
	assert.ok(SERVICE_EVENT_NAMES.includes('session.watchdog'))
	assert.ok(EXCLUDED_CONFIG_OPTIONS.some((entry) => entry.name === 'mobile'))
})
