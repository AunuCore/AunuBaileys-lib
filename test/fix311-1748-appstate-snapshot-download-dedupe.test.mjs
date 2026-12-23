// fix1748 (HB-1035 addendum 63): identical ExternalBlobReference
// candidates in one fetchCollections re-downloaded the same blob per
// candidate and per snapshot-retry round. The resolved bytes are
// cached per fileSha256 for the duration of one fetch, so four
// identical candidates whose blob fails the fold download once.

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'

import { AppStatePatcher } from '../dist/esm/services/appstate.js'

const node = (tag, attrs = {}, content) => {
	const built = { tag, attrs }
	if (content !== undefined) {
		built.content = content
	}

	return built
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

test('fix1748: identical snapshot candidates download the blob once per fetch', async () => {
	const collection = 'regular_high'
	const blob = Buffer.alloc(64, 0x41)
	const ref = Buffer.concat([
		bytesField(1, Buffer.alloc(32, 0x5a)),
		bytesField(2, Buffer.from('/v/t62.7118-24/12345678_snapshot.enc', 'utf8')),
		varintField(4, blob.length),
		bytesField(5, createHash('sha256').update(blob).digest()),
		bytesField(6, createHash('sha256').update(Buffer.from('enc-blob')).digest())
	])
	let downloads = 0
	const downloader = {
		downloadMedia: async () => {
			downloads += 1
			return new Uint8Array(blob)
		}
	}
	const candidate = () => node('collection', { name: collection, has_more_patches: 'false' }, [node('snapshot', {}, ref)])
	const port = {
		query: async () => node('iq', { type: 'result' }, [node('sync', {}, [candidate(), candidate(), candidate(), candidate()])]),
		sendNode: () => {},
		onNode: () => () => {},
		state: () => 'registered',
		creds: () => ({ me: { id: '628111@s.whatsapp.net' }, registrationId: 42 })
	}
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() }, downloader)
	const result = await patcher.fetchCollections([collection])
	assert.deepEqual(result.failed, [collection], 'the corrupt blob still fails the collection')
	assert.equal(downloads, 1, 'the identical reference is downloaded once, not per candidate/round')
	patcher.dispose()
})
