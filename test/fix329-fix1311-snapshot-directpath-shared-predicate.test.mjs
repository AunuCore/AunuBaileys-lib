// fix329-fix1311 — batch 3.0.29 item 44 (HB-633 addendum 11):
// isValidSnapshotDirectPath was a looser local copy of the
// media downloader's predicate — it admitted '/v/../secret',
// '/v/%2e%2e/x', '/v//x', smuggling queries and C1 controls
// the downloader then refused, landing as a snapshot failure
// with the retry skipped. The snapshot reference now judges
// by the shared downloader predicate (HB-1035 addendum 50:
// the with-query variant, so a genuine server auth query
// passes while a smuggling query still refuses), so an
// unusable locator refuses here, before any download is
// attempted.
//
// fix1508 (HB-1035 addendum 52): the shared predicate is now
// the server-issued variant — an encoded '/' inside a query
// VALUE is part of the base64 auth alphabet and no longer a
// smuggling shape (it cannot move the fetch off the
// allowlisted host or reshape the pathname), so the fixture
// below judges the encoded-backslash shape instead, which
// the shared predicate still refuses.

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

const externalRefBytes = (plaintext, directPath) =>
	Buffer.concat([
		bytesField(1, Buffer.alloc(32, 0x5a)),
		bytesField(2, Buffer.from(directPath, 'utf8')),
		varintField(4, plaintext.length),
		bytesField(5, createHash('sha256').update(plaintext).digest()),
		bytesField(6, createHash('sha256').update(Buffer.from('enc-blob')).digest())
	])

const syncReply = (collection, snapshotContent) =>
	node('iq', { type: 'result' }, [
		node('sync', {}, [node('collection', { name: collection, has_more_patches: 'false' }, [node('snapshot', {}, snapshotContent)])])
	])

const runWithPath = async (directPath) => {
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
	port.responder = () => syncReply(collection, externalRefBytes(plaintext, directPath))
	const patcher = new AppStatePatcher(port, { keys: () => testKeys() }, downloader)
	const result = await patcher.fetchCollections([collection])
	const version = patcher.collectionState(collection).version
	patcher.dispose()
	return { result, version, downloads }
}

test('fix1311: locators the downloader refuses are judged unusable at the reference, with no download attempted', async () => {
	for (const directPath of ['/v/../secret', '/v/%2e%2e/x', '/v//x', '/v/x?oh=a%5cb', '/v/x\u0085y', '/v/./x', '/v\\..\\secret']) {
		const { result, version, downloads } = await runWithPath(directPath)
		assert.deepEqual(result.failed, ['regular_high'], directPath)
		assert.equal(version, 0, directPath)
		assert.equal(downloads.length, 0, `no download attempted for ${directPath}`)
	}
})

test('fix1311 control: a recorded-shape directPath still downloads and folds', async () => {
	const { result, version, downloads } = await runWithPath('/v/t62.7118-24/12345678_snapshot.enc')
	assert.deepEqual(result.failed, [])
	assert.equal(version, 5)
	assert.equal(downloads.length, 1)
})
