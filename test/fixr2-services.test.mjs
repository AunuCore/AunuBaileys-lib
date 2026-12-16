// Fix batch R2 regression tests (services):
// - HB-622: <created_membership_requests> / <revoked_membership_requests>
//   children of a w:gp2 group notification must emit group.join-request
//   like their <request> sibling instead of being swallowed.
// - HB-637: <modify> must emit group-participants.update with action
//   'modify', and <create> must emit groups.upsert + chats.upsert with
//   the parsed <group> child, instead of being swallowed.
// - HB-631: an app-state patch commit must be dropped when a resync (or
//   dispose) replaced the collection state while the patch was in
//   flight; the stale nextState must not clobber the resynced snapshot.
// - HB-632: the view-once envelope gate accepts only the actual version
//   values ('v1' | 'v2' | 'v2ext'); any other defined value is not a
//   mark, and a malformed media content entry yields the structured
//   runtime/not-view-once refusal, never a raw TypeError.
// - HB-633: inspectMediaDownload counts only a non-empty Uint8Array as
//   a media key; a string key classifies as missing-media-key.
// Fully offline, against fake SessionPorts / download ports.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { TypedBus } from '../dist/esm/bus/index.js'
import { AppStatePatcher, boolAction } from '../dist/esm/services/appstate.js'
import { inspectMediaDownload } from '../dist/esm/services/media-inspect.js'
import { NotificationsService } from '../dist/esm/services/notifications.js'
import { ViewOnceDownloader } from '../dist/esm/services/view-once-download.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

const iqResult = (content) => node('iq', { type: 'result' }, content)

const flush = async () => {
	await new Promise((resolve) => setImmediate(resolve))
	await new Promise((resolve) => setImmediate(resolve))
}

const isCode = (code) => (err) => err?.code === code

// ---- notifications (HB-622 / HB-637) ----------------------------------------

const GROUP = '120363012345678901@g.us'
const ACTOR = '6281111111111@s.whatsapp.net'
const REQUESTER = '6289999999999@s.whatsapp.net'

class FakePort {
	constructor() {
		this.sent = []
		this.handlers = new Map()
	}

	sendNode(sentNode) {
		this.sent.push(sentNode)
	}

	async query() {
		throw new Error('notifications never query')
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
		return { me: { id: '628111@s.whatsapp.net' }, registrationId: 42 }
	}
}

const EVENT_NAMES = ['group-participants.update', 'groups.update', 'groups.upsert', 'chats.upsert', 'group.join-request', 'group.member-tag.update']

const makeNotifications = () => {
	const port = new FakePort()
	const bus = new TypedBus()
	const events = []
	for (const name of EVENT_NAMES) {
		bus.on(name, (payload) => events.push({ name, payload }))
	}

	const service = new NotificationsService(port, bus)
	service.start()
	return { port, events, service }
}

const gp2 = (id, children) => node('notification', { from: GROUP, id, t: '1793000000', type: 'w:gp2', participant: ACTOR }, children)

// HB-1035 add. 1 (F3): the client core owns the notification ack
// and acks after the handlers ran; NotificationsService sends no
// ack of its own, so ack counts below assert 0 where they once
// counted the service's own ack per stanza.
const ackCount = (port) => port.sent.filter((entry) => entry.tag === 'ack').length

test('HB-622: created_membership_requests emits group.join-request with the requester and the service sends no ack', async () => {
	const { port, events, service } = makeNotifications()
	port.emitNode(
		'notification',
		gp2('R2-created', [node('created_membership_requests', { request_method: 'invite_link' }, [node('participant', { jid: REQUESTER })])])
	)
	await flush()
	assert.deepEqual(events, [{ name: 'group.join-request', payload: { id: GROUP, participant: REQUESTER, action: 'created_membership_requests', author: ACTOR } }])
	assert.equal(ackCount(port), 0, 'no service ack; the core owns it')
	service.dispose()
})

test('HB-622: revoked_membership_requests emits group.join-request with the requester and the service sends no ack', async () => {
	const { port, events, service } = makeNotifications()
	port.emitNode('notification', gp2('R2-revoked', [node('revoked_membership_requests', {}, [node('participant', { jid: REQUESTER })])]))
	await flush()
	assert.deepEqual(events, [{ name: 'group.join-request', payload: { id: GROUP, participant: REQUESTER, action: 'revoked_membership_requests', author: ACTOR } }])
	assert.equal(ackCount(port), 0, 'no service ack; the core owns it')
	service.dispose()
})

test('HB-622 control: request still emits group.join-request unchanged', async () => {
	const { port, events, service } = makeNotifications()
	port.emitNode('notification', gp2('R2-request', [node('request', {}, [node('participant', { jid: REQUESTER })])]))
	await flush()
	assert.deepEqual(events, [{ name: 'group.join-request', payload: { id: GROUP, participant: REQUESTER, action: 'request', author: ACTOR } }])
	assert.equal(ackCount(port), 0, 'no service ack; the core owns it')
	service.dispose()
})

test('HB-637: modify emits group-participants.update with action modify and the service sends no ack', async () => {
	const { port, events, service } = makeNotifications()
	port.emitNode('notification', gp2('R2-modify', [node('modify', {}, [node('participant', { jid: REQUESTER })])]))
	await flush()
	assert.deepEqual(events, [{ name: 'group-participants.update', payload: { id: GROUP, participants: [REQUESTER], action: 'modify', author: ACTOR } }])
	assert.equal(ackCount(port), 0, 'no service ack; the core owns it')
	service.dispose()
})

test('HB-637: create emits groups.upsert and chats.upsert carrying the group id/subject and the service sends no ack', async () => {
	const { port, events, service } = makeNotifications()
	port.emitNode(
		'notification',
		gp2('R2-create', [
			node('create', {}, [
				node('group', { id: GROUP, subject: 'Grup Baru', creator: ACTOR, creation: '1793000000' }, [node('participant', { jid: ACTOR })])
			])
		])
	)
	await flush()
	assert.equal(events.length, 2)
	const upsert = events.find((entry) => entry.name === 'groups.upsert')
	assert.ok(upsert, 'groups.upsert must be emitted')
	assert.equal(upsert.payload.groups.length, 1)
	assert.equal(upsert.payload.groups[0].id, GROUP)
	assert.equal(upsert.payload.groups[0].subject, 'Grup Baru')
	assert.equal(upsert.payload.groups[0].owner, ACTOR)
	assert.equal(upsert.payload.groups[0].creation, 1793000000)
	assert.deepEqual(
		upsert.payload.groups[0].participants.map((entry) => entry.id),
		[ACTOR]
	)
	const chatUpsert = events.find((entry) => entry.name === 'chats.upsert')
	assert.ok(chatUpsert, 'chats.upsert must be emitted')
	assert.deepEqual(chatUpsert.payload.chats, [{ id: GROUP, name: 'Grup Baru', conversationTimestamp: 1793000000 }])
	assert.equal(ackCount(port), 0, 'no service ack; the core owns it')
	service.dispose()
})

test('HB-637 control: add still emits group-participants.update unchanged', async () => {
	const { port, events, service } = makeNotifications()
	port.emitNode('notification', gp2('R2-add', [node('add', {}, [node('participant', { jid: REQUESTER })])]))
	await flush()
	assert.deepEqual(events, [{ name: 'group-participants.update', payload: { id: GROUP, participants: [REQUESTER], action: 'add', author: ACTOR } }])
	assert.equal(ackCount(port), 0, 'no service ack; the core owns it')
	service.dispose()
})

// ---- appstate (HB-631) -------------------------------------------------------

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

const patchSpec = {
	collection: 'regular_low',
	index: ['favorites'],
	apiVersion: 5,
	operation: 'SET',
	actionField: 56,
	actionInner: boolAction(true)
}

const snapshot = (version) => ({ version, hash: new Uint8Array(128).fill(3), indexValueMap: new Map() })

/** Fake port whose query parks until resolve() is called. */
class ParkedPort {
	constructor() {
		this.queries = []
		this.deferred = new Promise((resolve) => {
			this.resolve = resolve
		})
	}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		return this.deferred
	}

	sendNode() {}
}

test('HB-631 control: idle resync to version 7, then a patch advances to version 8', async () => {
	const port = new ParkedPort()
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	patcher.resyncCollection('regular_low', snapshot(7))
	assert.equal(patcher.collectionState('regular_low').version, 7)
	port.resolve(iqResult([]))
	await patcher.applyPatch(patchSpec)
	assert.equal(patcher.collectionState('regular_low').version, 8)
})

test('HB-631: a resync landing mid-flight survives the patch commit (stale commit dropped)', async () => {
	const port = new ParkedPort()
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const run = patcher.applyPatch(patchSpec)
	await flush()
	assert.equal(port.queries.length, 1, 'the patch must be in flight before the resync lands')
	// Batch 3.0.25 amendment (HB-631 add. 10, item 68): a
	// live version past the accepted one counts as landed
	// by fetch, so the stale-commit shape is a resync AT
	// the accepted version (1) without this patch's fold.
	patcher.resyncCollection('regular_low', snapshot(1))
	assert.equal(patcher.collectionState('regular_low').version, 1)
	port.resolve(iqResult([]))
	// The stale commit is refused with the divergence
	// verdict instead of landing over the resynced state.
	await assert.rejects(run, isCode('service/app-state-diverged'))
	assert.equal(patcher.collectionState('regular_low').version, 1, 'the stale commit must not overwrite the resynced state')
})

test('HB-631: dispose mid-flight is not undone by the patch commit (no state resurrects)', async () => {
	const port = new ParkedPort()
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() })
	const run = patcher.applyPatch(patchSpec)
	await flush()
	assert.equal(port.queries.length, 1)
	patcher.dispose()
	assert.equal(patcher.collectionState('regular_low'), undefined)
	port.resolve(iqResult([]))
	// Disposed during the send: the commit refuses instead
	// of resurrecting the collection.
	await assert.rejects(run, isCode('service/disposed'))
	assert.equal(patcher.collectionState('regular_low'), undefined, 'the commit must not resurrect a disposed collection')
})

// ---- view-once download (HB-632) --------------------------------------------

const MEDIA_KEY = new Uint8Array(32).fill(7)

const voMessage = (overrides = {}) => ({
	id: 'm1',
	chatId: 'c628001@s.whatsapp.net',
	from: 's@s.whatsapp.net',
	fromMe: false,
	content: { image: { mediaKey: MEDIA_KEY, url: 'https://mmg.whatsapp.net/x' } },
	timestamp: 1,
	...overrides
})

const makeDownloader = () => {
	const calls = []
	const downloader = new ViewOnceDownloader(async (request) => {
		calls.push(request)
		return new Uint8Array([1, 2, 3])
	})
	return { downloader, calls }
}

test('HB-632: envelope viewOnce false refuses runtime/not-view-once and never calls the download port', async () => {
	const { downloader, calls } = makeDownloader()
	await assert.rejects(() => downloader.downloadViewOnce(voMessage({ viewOnce: false })), isCode('runtime/not-view-once'))
	assert.equal(calls.length, 0)
})

test('HB-632: envelope viewOnce null refuses runtime/not-view-once and never calls the download port', async () => {
	const { downloader, calls } = makeDownloader()
	await assert.rejects(() => downloader.downloadViewOnce(voMessage({ viewOnce: null })), isCode('runtime/not-view-once'))
	assert.equal(calls.length, 0)
})

test('HB-632: a non-view-once direct message does not shadow a quoted v2 message', async () => {
	const { downloader, calls } = makeDownloader()
	const direct = voMessage({ viewOnce: false })
	direct.content.image.url = 'https://mmg.whatsapp.net/DIRECT'
	const quoted = voMessage({ id: 'm0', viewOnce: 'v2' })
	quoted.content.image.url = 'https://mmg.whatsapp.net/QUOTED'
	const result = await downloader.downloadViewOnce(direct, quoted)
	assert.equal(result.type, 'image')
	assert.equal(calls.length, 1)
	assert.equal(calls[0].url, 'https://mmg.whatsapp.net/QUOTED', 'the quoted media is downloaded, not the direct one')
})

test('HB-632: content { image: undefined } yields the structured refusal, never a raw TypeError', async () => {
	const { downloader, calls } = makeDownloader()
	await assert.rejects(
		() => downloader.downloadViewOnce(voMessage({ content: { image: undefined } })),
		(err) => err?.code === 'runtime/not-view-once' && !(err instanceof TypeError)
	)
	assert.equal(calls.length, 0)
})

test('HB-632 control: envelope v1 downloads', async () => {
	const { downloader, calls } = makeDownloader()
	const result = await downloader.downloadViewOnce(voMessage({ viewOnce: 'v1' }))
	assert.equal(result.type, 'image')
	assert.equal(calls.length, 1)
})

test('HB-632 control: media viewOnce true downloads', async () => {
	const { downloader, calls } = makeDownloader()
	const message = voMessage()
	message.content.image.viewOnce = true
	const result = await downloader.downloadViewOnce(message)
	assert.equal(result.type, 'image')
	assert.equal(calls.length, 1)
})

test('HB-632 control: media viewOnce false without an envelope refuses', async () => {
	const { downloader, calls } = makeDownloader()
	const message = voMessage()
	message.content.image.viewOnce = false
	await assert.rejects(() => downloader.downloadViewOnce(message), isCode('runtime/not-view-once'))
	assert.equal(calls.length, 0)
})

// ---- media inspect (HB-633) ---------------------------------------------------

test('HB-633: a base64 string media key classifies as missing-media-key', () => {
	const base64Key = Buffer.from(new Uint8Array(32).fill(7)).toString('base64')
	const result = inspectMediaDownload({ imageMessage: { mediaKey: base64Key, directPath: '/x/y', mimetype: 'image/jpeg' } })
	assert.equal(result.status, 'unavailable')
	assert.equal(result.reason, 'missing-media-key')
})

test('HB-633 control: a bytes media key is ready with a 32-byte mediaKey', () => {
	// The ready verdict requires the media hash beside the
	// key and locator (fix321 media-inspect envelope rules).
	const result = inspectMediaDownload({ imageMessage: { mediaKey: new Uint8Array(32).fill(7), directPath: '/x/y', fileSha256: new Uint8Array(32).fill(5), mimetype: 'image/jpeg' } })
	assert.equal(result.status, 'ready')
	assert.equal(result.media?.mediaKey?.length, 32)
})

test('HB-633 control: an empty-string media key classifies as missing-media-key', () => {
	const result = inspectMediaDownload({ imageMessage: { mediaKey: '', directPath: '/x/y' } })
	assert.equal(result.status, 'unavailable')
	assert.equal(result.reason, 'missing-media-key')
})
