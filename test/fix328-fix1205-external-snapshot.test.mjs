// fix328-fix1205-external-snapshot.test.mjs — batch 3.0.28
// G1 item 39 (HB-1035 addendum 45): a large collection's
// snapshot arrives as an ExternalBlobReference (mediaKey,
// directPath, fileSha256, ...) naming an encrypted media
// blob, not as an inline SyncdSnapshot. The fold read the
// reference bytes as a snapshot and failed with "sync
// snapshot is not well-formed protobuf", so the
// collection never synced. The patcher must detect the
// reference shape, download the blob through the media
// downloader port ('md-app-state'), and fold the
// downloaded SyncdSnapshot; inline snapshots keep working
// and a corrupt blob fails structured.

import assert from 'node:assert/strict'
import { createHash, createHmac } from 'node:crypto'
import test from 'node:test'

import { AppStatePatcher } from '../dist/esm/services/appstate.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
}

class FakePort {
	constructor() {
		this.queries = []
		this.responder = null
	}

	sendNode() {}

	async query(queriedNode) {
		this.queries.push(queriedNode)
		return this.responder(queriedNode)
	}

	onNode() {
		return () => {}
	}

	state() {
		return 'registered'
	}

	creds() {
		return { me: { id: '628111@s.whatsapp.net' }, registrationId: 42 }
	}

	get signal() {
		return undefined
	}

	get identity() {
		return undefined
	}
}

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

// Minimal protobuf writer for the snapshot/reference
// shapes under test.
const varint = (value) => {
	const out = []
	let rest = value
	do {
		let byte = rest & 0x7f
		rest >>>= 7
		if (rest > 0) byte |= 0x80
		out.push(byte)
	} while (rest > 0)
	return Buffer.from(out)
}

const bytesField = (field, bytes) => Buffer.concat([varint((field << 3) | 2), varint(bytes.length), Buffer.from(bytes)])
const varintField = (field, value) => Buffer.concat([varint((field << 3) | 0), varint(value)])

// A zero-record SyncdSnapshot at the given version: the
// folded hash is 128 zero bytes and the snapshot MAC is
// HMAC(snapshotMacKey, hash || version64be || collection).
const snapshotBytes = (collection, version) => {
	const keys = testKeys()
	const hash = Buffer.alloc(128)
	const version64 = Buffer.alloc(8)
	version64.writeUInt32BE(version, 4)
	const mac = createHmac('sha256', keys.snapshotMacKey)
		.update(Buffer.concat([hash, version64, Buffer.from(collection, 'utf8')]))
		.digest()
	return Buffer.concat([
		bytesField(1, varintField(1, version)),
		bytesField(3, mac),
		bytesField(4, bytesField(1, keys.keyId))
	])
}

const MEDIA_KEY = Buffer.alloc(32, 0x5a)
const DIRECT_PATH = '/v/t62.7118-24/12345678_snapshot.enc'

const externalRefBytes = (plaintext) =>
	Buffer.concat([
		bytesField(1, MEDIA_KEY),
		bytesField(2, Buffer.from(DIRECT_PATH, 'utf8')),
		varintField(4, plaintext.length),
		bytesField(5, createHash('sha256').update(plaintext).digest()),
		bytesField(6, createHash('sha256').update(Buffer.from('enc-blob')).digest())
	])

const syncReply = (collection, snapshotContent) =>
	node('iq', { type: 'result' }, [
		node('sync', {}, [node('collection', { name: collection, has_more_patches: 'false' }, [node('snapshot', {}, snapshotContent)])])
	])

const makePatcher = (port, downloader) =>
	downloader === undefined
		? new AppStatePatcher(port, { keys: () => testKeys() })
		: new AppStatePatcher(port, { keys: () => testKeys() }, downloader)

test('fix1205: an ExternalBlobReference snapshot is downloaded and folded', async () => {
	const collection = 'regular_high'
	const plaintext = snapshotBytes(collection, 5)
	const downloads = []
	const downloader = {
		downloadMedia: async (request) => {
			downloads.push(request)
			return new Uint8Array(plaintext)
		}
	}
	const port = new FakePort()
	port.responder = () => syncReply(collection, externalRefBytes(plaintext))
	const patcher = makePatcher(port, downloader)
	const result = await patcher.fetchCollections([collection])
	assert.deepEqual(result.failed, [])
	assert.equal(patcher.collectionState(collection).version, 5)
	assert.equal(downloads.length, 1)
	assert.equal(downloads[0].mediaType, 'md-app-state')
	assert.equal(downloads[0].directPath, DIRECT_PATH)
	assert.ok(Buffer.from(downloads[0].mediaKey).equals(MEDIA_KEY))
	assert.ok(Buffer.from(downloads[0].fileSha256).equals(createHash('sha256').update(plaintext).digest()))
	patcher.dispose()
})

test('fix1205: an inline SyncdSnapshot still folds without any download', async () => {
	const collection = 'regular_low'
	const port = new FakePort()
	port.responder = () => syncReply(collection, snapshotBytes(collection, 3))
	const patcher = makePatcher(port)
	const result = await patcher.fetchCollections([collection])
	assert.deepEqual(result.failed, [])
	assert.equal(patcher.collectionState(collection).version, 3)
	patcher.dispose()
})

test('fix1205: a corrupt downloaded blob fails the collection structured, state untouched', async () => {
	const collection = 'regular_high'
	const plaintext = snapshotBytes(collection, 5)
	const downloader = { downloadMedia: async () => new Uint8Array(Buffer.from('not a snapshot at all')) }
	const port = new FakePort()
	port.responder = () => syncReply(collection, externalRefBytes(plaintext))
	const patcher = makePatcher(port, downloader)
	const result = await patcher.fetchCollections([collection])
	assert.deepEqual(result.failed, [collection])
	assert.equal(patcher.collectionState(collection).version, 0)
	patcher.dispose()
})

test('fix1205: an external reference with no downloader wired fails structured, not as malformed protobuf', async () => {
	const collection = 'regular_high'
	const plaintext = snapshotBytes(collection, 5)
	const port = new FakePort()
	port.responder = () => syncReply(collection, externalRefBytes(plaintext))
	const patcher = makePatcher(port)
	const result = await patcher.fetchCollections([collection])
	assert.deepEqual(result.failed, [collection])
	assert.equal(patcher.collectionState(collection).version, 0)
	patcher.dispose()
})
