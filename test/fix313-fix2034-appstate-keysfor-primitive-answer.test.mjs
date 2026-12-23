// fix2034 (HB-1015 addendum 101): a primitive/array
// keysFor() answer blocked the newest-material fallback
// in resolveKeys and reported a held key as missing, the
// primitive twin of fix1950. Every primitive/array answer
// now takes the provider verdict in callKeysFor; only
// undefined is absent and falls back. Fully offline.

import assert from 'node:assert/strict'
import { createCipheriv, createHmac, hkdfSync } from 'node:crypto'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { AppStatePatcher, deriveAppStateKeyMaterial } from '../dist/esm/services/appstate.js'

const KEY_ID = Buffer.from('appstate-key-1', 'utf8')
const KEY_DATA = Buffer.alloc(32, 0x2a)
const COLLECTION = 'regular_low'
const TS = 1765000000000

const derived = Buffer.from(hkdfSync('sha256', KEY_DATA, Buffer.alloc(32), Buffer.from('WhatsApp Mutation Keys', 'utf8'), 160))
const oracleKeys = {
	indexKey: derived.subarray(0, 32),
	valueEncryptionKey: derived.subarray(32, 64),
	valueMacKey: derived.subarray(64, 96),
	snapshotMacKey: derived.subarray(96, 128),
	patchMacKey: derived.subarray(128, 160)
}
const hmac256 = (key, data) => createHmac('sha256', key).update(data).digest()
const hmac512Trunc32 = (key, data) => createHmac('sha512', key).update(data).digest().subarray(0, 32)
const versionBytes = (version) => {
	const out = Buffer.alloc(8)
	out.writeUInt32BE(version >>> 0, 4)
	return out
}
const keyIdMessage = () => new ProtoWriter().bytesField(1, KEY_ID).finish()
const versionMessage = (version) => new ProtoWriter().varintField(1, version).finish()

const recordFor = (indexParts) => {
	const indexBytes = Buffer.from(JSON.stringify(indexParts), 'utf8')
	const indexMac = hmac256(oracleKeys.indexKey, indexBytes)
	const actionValue = new ProtoWriter().varintField(1, TS).bytesField(5, new ProtoWriter().boolField(1, true).finish()).finish()
	const syncActionData = new ProtoWriter().bytesField(1, indexBytes).bytesField(2, actionValue).finish()
	const iv = Buffer.alloc(16, 0x11)
	const cipher = createCipheriv('aes-256-cbc', oracleKeys.valueEncryptionKey, iv)
	const encValue = Buffer.concat([iv, cipher.update(syncActionData), cipher.final()])
	const keyDataMac = Buffer.concat([Buffer.from([0x01]), KEY_ID])
	const trailer = Buffer.alloc(8)
	trailer.writeBigUInt64BE(BigInt(keyDataMac.length))
	const valueMac = hmac512Trunc32(oracleKeys.valueMacKey, Buffer.concat([keyDataMac, encValue, trailer]))
	const bytes = new ProtoWriter()
		.bytesField(1, new ProtoWriter().bytesField(1, indexMac).finish())
		.bytesField(2, new ProtoWriter().bytesField(1, Buffer.concat([encValue, valueMac])).finish())
		.bytesField(3, keyIdMessage())
		.finish()
	return { bytes, indexMac, valueMac }
}

const expandMac = (valueMac) => Buffer.from(hkdfSync('sha256', valueMac, new Uint8Array(0), Buffer.from('WhatsApp Patch Integrity', 'utf8'), 128))
const snapshotBytesFor = (record) => {
	const hash = Buffer.alloc(128)
	const expanded = expandMac(record.valueMac)
	for (let limb = 0; limb < 64; limb += 1) {
		hash.writeUInt16LE((hash.readUInt16LE(limb * 2) + expanded.readUInt16LE(limb * 2)) & 0xffff, limb * 2)
	}
	const mac = hmac256(oracleKeys.snapshotMacKey, Buffer.concat([hash, versionBytes(1), Buffer.from(COLLECTION, 'utf8')]))
	return new ProtoWriter().bytesField(1, versionMessage(1)).bytesField(2, record.bytes).bytesField(3, mac).bytesField(4, keyIdMessage()).finish()
}

const material = deriveAppStateKeyMaterial(KEY_ID, KEY_DATA)
const snapshot = snapshotBytesFor(recordFor(['mute', '628111@s.whatsapp.net']))

const fetchWithKeysFor = async (answer) => {
	const patcher = new AppStatePatcher(
		{
			query: async (node) => ({
				tag: 'iq',
				attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' },
				content: [
					{
						tag: 'sync',
						attrs: {},
						content: [{ tag: 'collection', attrs: { name: COLLECTION, version: '1' }, content: [{ tag: 'snapshot', attrs: {}, content: snapshot }] }]
					}
				]
			})
		},
		{ keys: () => material, keysFor: () => answer }
	)
	try {
		return await patcher.fetchCollections([COLLECTION])
	} finally {
		patcher.dispose()
	}
}

for (const [label, answer] of [['zero', 0], ['empty-string', ''], ['err-string', 'ERR'], ['true', true], ['nan', NaN], ['array', []], ['false', false], ['null', null]]) {
	test(`fix2034: a keysFor() answer of ${label} fails the resync without adopting`, async () => {
		const result = await fetchWithKeysFor(answer)
		assert.deepEqual(result.failed, [COLLECTION])
		assert.equal(result.collections[0].version, 0)
		assert.equal(result.collections[0].snapshotApplied, false)
		assert.equal(result.missingKeyIds.length, 1)
	})
}

test('fix2034 control: an absent keysFor() answer falls back to the newest material', async () => {
	const result = await fetchWithKeysFor(undefined)
	assert.deepEqual(result.failed, [])
	assert.equal(result.collections[0].version, 1)
	assert.equal(result.collections[0].snapshotApplied, true)
	assert.equal(result.missingKeyIds.length, 0)
})

test('fix2034 control: a material keysFor() answer adopts the snapshot', async () => {
	const result = await fetchWithKeysFor(material)
	assert.deepEqual(result.failed, [])
	assert.equal(result.collections[0].version, 1)
	assert.equal(result.collections[0].snapshotApplied, true)
})
