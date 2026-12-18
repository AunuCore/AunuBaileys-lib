// fix329-fix1310 — batch 3.0.29 item 43 (HB-1043 addendum 44):
// resolveSnapshotBytes awaited the external snapshot download
// with no bound and no settle-on-dispose — a download port
// that never settled wedged the app-state resync (and every
// caller coalesced onto it) forever, past dispose. The
// download now races its bound and dispose.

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

const snapshotBytes = (collection, version) => {
	const keys = testKeys()
	const hash = Buffer.alloc(128)
	const version64 = Buffer.alloc(8)
	version64.writeUInt32BE(version, 4)
	const mac = createHmac('sha256', keys.snapshotMacKey)
		.update(Buffer.concat([hash, version64, Buffer.from(collection, 'utf8')]))
		.digest()
	return Buffer.concat([bytesField(1, varintField(1, version)), bytesField(3, mac), bytesField(4, bytesField(1, keys.keyId))])
}

const externalRefBytes = (plaintext) =>
	Buffer.concat([
		bytesField(1, Buffer.alloc(32, 0x5a)),
		bytesField(2, Buffer.from('/v/t62.7118-24/12345678_snapshot.enc', 'utf8')),
		varintField(4, plaintext.length),
		bytesField(5, createHash('sha256').update(plaintext).digest()),
		bytesField(6, createHash('sha256').update(Buffer.from('enc-blob')).digest())
	])

const syncReply = (collection, snapshotContent) =>
	node('iq', { type: 'result' }, [
		node('sync', {}, [node('collection', { name: collection, has_more_patches: 'false' }, [node('snapshot', {}, snapshotContent)])])
	])

const settleWithin = async (promise, ms) => {
	let timer
	const verdict = await Promise.race([
		promise.then(
			(value) => ({ settled: true, value }),
			(error) => ({ settled: true, error })
		),
		new Promise((resolve) => {
			timer = setTimeout(() => resolve({ settled: false }), ms)
		})
	])
	clearTimeout(timer)
	return verdict
}

test('fix1310: a download that never settles fails the collection at the bound instead of wedging the resync', async () => {
	const collection = 'regular_high'
	const plaintext = snapshotBytes(collection, 5)
	const downloader = { downloadMedia: () => new Promise(() => {}) }
	const port = new FakePort()
	port.responder = () => syncReply(collection, externalRefBytes(plaintext))
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() }, downloader, { snapshotDownloadTimeoutMs: 60 })
	const keepalive = setInterval(() => {}, 1000)
	try {
		const verdict = await settleWithin(patcher.fetchCollections([collection]), 5000)
		assert.equal(verdict.settled, true, 'the resync settled')
		assert.deepEqual(verdict.value.failed, [collection])
		assert.equal(patcher.collectionState(collection).version, 0)
	} finally {
		clearInterval(keepalive)
		patcher.dispose()
	}
})

test('fix1310: dispose settles a hung download immediately, without waiting for the bound', async () => {
	const collection = 'regular_high'
	const plaintext = snapshotBytes(collection, 5)
	let downloadStarted
	const started = new Promise((resolve) => {
		downloadStarted = resolve
	})
	const downloader = {
		downloadMedia: () => {
			downloadStarted()
			return new Promise(() => {})
		}
	}
	const port = new FakePort()
	port.responder = () => syncReply(collection, externalRefBytes(plaintext))
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() }, downloader, { snapshotDownloadTimeoutMs: 60_000 })
	const keepalive = setInterval(() => {}, 1000)
	try {
		const fetching = patcher.fetchCollections([collection])
		await started
		const disposedAt = performance.now()
		patcher.dispose()
		const verdict = await settleWithin(fetching, 5000)
		assert.equal(verdict.settled, true, 'the resync settled on dispose')
		assert.ok(performance.now() - disposedAt < 3000, 'dispose settled it promptly, not the 60 s bound')
		// The collection either reports failed or the fetch
		// refuses structured as disposed — either way it
		// settled on dispose, adopted nothing, and did not
		// wait for the download.
		if (verdict.error !== undefined) {
			assert.equal(typeof verdict.error.code, 'string')
		} else {
			assert.deepEqual(verdict.value.failed, [collection])
		}
	} finally {
		clearInterval(keepalive)
	}
})

test('fix1310 control: a settling download still folds', async () => {
	const collection = 'regular_high'
	const plaintext = snapshotBytes(collection, 5)
	const downloader = { downloadMedia: async () => new Uint8Array(plaintext) }
	const port = new FakePort()
	port.responder = () => syncReply(collection, externalRefBytes(plaintext))
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() }, downloader, { snapshotDownloadTimeoutMs: 60_000 })
	const result = await patcher.fetchCollections([collection])
	assert.deepEqual(result.failed, [])
	assert.equal(patcher.collectionState(collection).version, 5)
	patcher.dispose()
})
