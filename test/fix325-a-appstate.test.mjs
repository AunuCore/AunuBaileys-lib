// fix325-a-appstate.test.mjs — batch 3.0.25 group A items
// 17, 66, 68, 69, 70, 71, 72 (HB-593 addenda 6/7, HB-631
// addendum 10, HB-609 addendum 85, HB-974 addendum 48,
// HB-982 addendum 129, HB-1004 addendum 286).
//
// Resync adoption discipline: stale and forked snapshots
// refuse instead of regressing or replacing live state, an
// identical snapshot is a no-op its patches still fold
// through, duplicate collection entries cannot shadow the
// usable one, record timestamps take the epoch domain, the
// missing-key scan is budgeted, hostile name lists refuse
// structured, and the version ceiling refuses one step
// earlier. Fully offline against the recorded oracle
// constructions (same family as fix324).

import assert from 'node:assert/strict'
import { createCipheriv, createHmac, hkdfSync } from 'node:crypto'
import test from 'node:test'

import { KernelError } from '../dist/esm/kernel/errors.js'
import { ProtoWriter } from '../dist/esm/kernel/session/index.js'
import { AppStatePatcher, deriveAppStateKeyMaterial } from '../dist/esm/services/appstate.js'

const KEY_ID = Buffer.from('appstate-key-1', 'utf8')
const KEY_DATA = Buffer.alloc(32, 0x2a)
const HASH_WIDTH = 128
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

const valueMacFor = (operationByte, encValue, keyId = KEY_ID) => {
	const keyDataMac = Buffer.concat([Buffer.from([operationByte]), keyId])
	const trailer = Buffer.alloc(8)
	trailer.writeBigUInt64BE(BigInt(keyDataMac.length))
	return hmac512Trunc32(oracleKeys.valueMacKey, Buffer.concat([keyDataMac, encValue, trailer]))
}

const expandMac = (valueMac) => {
	const out = Buffer.alloc(HASH_WIDTH)
	for (let block = 0; block < HASH_WIDTH / 32; block += 1) {
		hmac256(valueMac, Buffer.from([block])).copy(out, block * 32)
	}

	return out
}

const mixHash = (hash, expanded, sign) => {
	const out = Buffer.alloc(HASH_WIDTH)
	for (let limb = 0; limb < HASH_WIDTH / 2; limb += 1) {
		out.writeUInt16BE((hash.readUInt16BE(limb * 2) + sign * expanded.readUInt16BE(limb * 2)) & 0xffff, limb * 2)
	}

	return out
}

const keyIdMessage = (keyId = KEY_ID) => new ProtoWriter().bytesField(1, keyId).finish()
const versionMessage = (version) => new ProtoWriter().varintField(1, version).finish()

// One SET record. `timestamp` null omits field 1.
const recordFor = (indexParts, timestamp = TS, operationByte = 0x01) => {
	const indexBytes = Buffer.from(JSON.stringify(indexParts), 'utf8')
	const indexMac = hmac256(oracleKeys.indexKey, indexBytes)
	const actionInner = new ProtoWriter().boolField(1, true).finish()
	const valueWriter = new ProtoWriter()
	if (timestamp !== null) {
		valueWriter.varintField(1, timestamp)
	}

	const actionValue = valueWriter.bytesField(5, actionInner).finish()
	const syncActionData = new ProtoWriter().bytesField(1, indexBytes).bytesField(2, actionValue).finish()
	const iv = Buffer.alloc(16, 0x11)
	const cipher = createCipheriv('aes-256-cbc', oracleKeys.valueEncryptionKey, iv)
	const encValue = Buffer.concat([iv, cipher.update(syncActionData), cipher.final()])
	const valueMac = valueMacFor(operationByte, encValue)
	const bytes = new ProtoWriter()
		.bytesField(1, new ProtoWriter().bytesField(1, indexMac).finish())
		.bytesField(2, new ProtoWriter().bytesField(1, Buffer.concat([encValue, valueMac])).finish())
		.bytesField(3, keyIdMessage())
		.finish()
	return { bytes, indexMac, valueMac }
}

// Server-side state: fold records (SET) from zero.
const serverState = (version, records) => {
	let hash = Buffer.alloc(HASH_WIDTH)
	const map = new Map()
	for (const record of records) {
		const key = record.indexMac.toString('base64')
		const previous = map.get(key)
		if (previous) {
			hash = mixHash(hash, expandMac(previous), -1)
		}

		hash = mixHash(hash, expandMac(record.valueMac), 1)
		map.set(key, record.valueMac)
	}

	return { version, hash, map, records }
}

const snapshotBytesFor = (state) => {
	const mac = hmac256(oracleKeys.snapshotMacKey, Buffer.concat([state.hash, versionBytes(state.version), Buffer.from(COLLECTION, 'utf8')]))
	const writer = new ProtoWriter().bytesField(1, versionMessage(state.version))
	for (const record of state.records) {
		writer.bytesField(2, record.bytes)
	}

	return writer.bytesField(3, mac).bytesField(4, keyIdMessage()).finish()
}

// A patch folding `mutations` ([{operation, record}]) from
// `base` state to `version`.
const patchBytesFor = (base, version, mutations) => {
	let hash = Buffer.from(base.hash)
	const map = new Map(base.map)
	const valueMacs = []
	const writer = new ProtoWriter().bytesField(1, versionMessage(version))
	for (const { operation, record } of mutations) {
		const key = record.indexMac.toString('base64')
		const previous = map.get(key)
		if (previous) {
			hash = mixHash(hash, expandMac(previous), -1)
		}

		if (operation === 'SET') {
			hash = mixHash(hash, expandMac(record.valueMac), 1)
			map.set(key, record.valueMac)
		} else {
			map.delete(key)
		}

		valueMacs.push(record.valueMac)
		const mutation = new ProtoWriter()
			.varintField(1, operation === 'SET' ? 0 : 1)
			.bytesField(2, record.bytes)
			.finish()
		writer.bytesField(2, mutation)
	}

	const snapshotMac = hmac256(oracleKeys.snapshotMacKey, Buffer.concat([hash, versionBytes(version), Buffer.from(COLLECTION, 'utf8')]))
	const patchMac = hmac256(oracleKeys.patchMacKey, Buffer.concat([snapshotMac, ...valueMacs, versionBytes(version), Buffer.from(COLLECTION, 'utf8')]))
	return writer.bytesField(4, snapshotMac).bytesField(5, patchMac).bytesField(6, keyIdMessage()).finish()
}

const collectionNode = (content, version = '1') => ({
	tag: 'collection',
	attrs: { name: COLLECTION, version },
	content
})

const fetchResponse = (node, collections) => ({
	tag: 'iq',
	attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' },
	content: [{ tag: 'sync', attrs: {}, content: collections }]
})

const material = deriveAppStateKeyMaterial(KEY_ID, KEY_DATA)
const keysProviderFor = (state, counter) => ({
	keys: () => material,
	keysFor: (keyId) => {
		if (counter) {
			counter.calls += 1
		}

		return Buffer.from(keyId).equals(KEY_ID) ? material : undefined
	},
	state: () => state
})

const liveStateOf = (state) => ({
	version: state.version,
	hash: new Uint8Array(state.hash),
	indexValueMap: new Map([...state.map].map(([key, value]) => [key, new Uint8Array(value)]))
})

const recX = recordFor(['mute', '628111@s.whatsapp.net'])
const recY = recordFor(['mute', '628222@s.whatsapp.net'])
const recZ = recordFor(['mute', '628333@s.whatsapp.net'])
const stateV1 = serverState(1, [recX])
const stateV2 = serverState(2, [recX, recY])
const stateV1Fork = serverState(1, [recZ])

const makePatcher = (respond, state, counter) => {
	const port = {
		query: async (node) => respond(node)
	}
	return new AppStatePatcher(port, keysProviderFor(state, counter))
}

test('item 66 / HB-593 add. 7: a stale snapshot refuses instead of regressing live state', async () => {
	const patcher = makePatcher((node) => fetchResponse(node, [collectionNode([{ tag: 'snapshot', attrs: {}, content: snapshotBytesFor(stateV1) }], '1')]), liveStateOf(stateV2))
	try {
		const result = await patcher.fetchCollections([COLLECTION])
		assert.deepEqual(result.failed, [COLLECTION])
		assert.equal(result.collections[0].version, 2, 'the live version stands')
		assert.equal(result.collections[0].snapshotApplied, false)
		assert.equal(result.collections[0].actions.length, 0)
	} finally {
		patcher.dispose()
	}
})

test('item 66 / HB-593 add. 7: a same-version forked snapshot refuses instead of replacing live state', async () => {
	const patcher = makePatcher((node) => fetchResponse(node, [collectionNode([{ tag: 'snapshot', attrs: {}, content: snapshotBytesFor(stateV1Fork) }], '1')]), liveStateOf(stateV1))
	try {
		const result = await patcher.fetchCollections([COLLECTION])
		assert.deepEqual(result.failed, [COLLECTION])
		assert.equal(result.collections[0].version, 1)
		assert.equal(result.collections[0].snapshotApplied, false)
		assert.equal(result.collections[0].actions.length, 0, 'the fork surfaced no actions')
	} finally {
		patcher.dispose()
	}
})

test('item 66 / HB-593 add. 7: an identical snapshot is a no-op and its patches still fold', async () => {
	const patch = patchBytesFor(stateV1, 2, [{ operation: 'SET', record: recY }])
	const patcher = makePatcher(
		(node) =>
			fetchResponse(node, [
				collectionNode(
					[
						{ tag: 'snapshot', attrs: {}, content: snapshotBytesFor(stateV1) },
						{ tag: 'patches', attrs: {}, content: [{ tag: 'patch', attrs: {}, content: patch }] }
					],
					'2'
				)
			]),
		liveStateOf(stateV1)
	)
	try {
		const result = await patcher.fetchCollections([COLLECTION])
		assert.deepEqual(result.failed, [])
		assert.equal(result.collections[0].snapshotApplied, false, 'the identical snapshot adopted nothing')
		assert.equal(result.collections[0].patchesApplied, 1)
		assert.equal(result.collections[0].version, 2)
		assert.equal(result.collections[0].actions.length, 1, 'only the patch action surfaces, not a snapshot replay')
		assert.deepEqual(result.collections[0].actions[0].index, ['mute', '628222@s.whatsapp.net'])
	} finally {
		patcher.dispose()
	}
})

test('item 66 control: a newer snapshot still adopts wholesale', async () => {
	const patcher = makePatcher((node) => fetchResponse(node, [collectionNode([{ tag: 'snapshot', attrs: {}, content: snapshotBytesFor(stateV2) }], '2')]), liveStateOf(stateV1))
	try {
		const result = await patcher.fetchCollections([COLLECTION])
		assert.deepEqual(result.failed, [])
		assert.equal(result.collections[0].snapshotApplied, true)
		assert.equal(result.collections[0].version, 2)
		assert.equal(result.collections[0].actions.length, 2)
	} finally {
		patcher.dispose()
	}
})

test('item 69 / HB-609 add. 85: an empty duplicate entry cannot shadow the usable collection', async () => {
	const patcher = makePatcher(
		(node) =>
			fetchResponse(node, [
				collectionNode([], '0'),
				collectionNode([], '0'),
				collectionNode([], '0'),
				collectionNode([], '0'),
				collectionNode([], '0'),
				collectionNode([{ tag: 'snapshot', attrs: {}, content: snapshotBytesFor(stateV1) }], '1')
			]),
		undefined
	)
	try {
		const result = await patcher.fetchCollections([COLLECTION])
		assert.deepEqual(result.failed, [])
		assert.equal(result.collections[0].snapshotApplied, true)
		assert.equal(result.collections[0].version, 1)
	} finally {
		patcher.dispose()
	}
})

test('item 69 / HB-609 add. 85: a MAC-broken duplicate does not spend the collection turn', async () => {
	const broken = Buffer.from(snapshotBytesFor(stateV1))
	broken[broken.length - 40] ^= 0xff
	const patcher = makePatcher(
		(node) =>
			fetchResponse(node, [
				collectionNode([{ tag: 'snapshot', attrs: {}, content: broken }], '1'),
				collectionNode([{ tag: 'snapshot', attrs: {}, content: snapshotBytesFor(stateV1) }], '1')
			]),
		undefined
	)
	try {
		const result = await patcher.fetchCollections([COLLECTION])
		assert.deepEqual(result.failed, [])
		assert.equal(result.collections[0].snapshotApplied, true)
	} finally {
		patcher.dispose()
	}
})

test('item 70 / HB-974 add. 48: record timestamps outside the epoch domain fail the sync', async () => {
	for (const bad of ['absent', 0, 4102444800001]) {
		const state = serverState(1, [recordFor(['mute', '628111@s.whatsapp.net'], bad === 'absent' ? null : bad)])
		const patcher = makePatcher((node) => fetchResponse(node, [collectionNode([{ tag: 'snapshot', attrs: {}, content: snapshotBytesFor(state) }], '1')]), undefined)
		try {
			const result = await patcher.fetchCollections([COLLECTION])
			assert.deepEqual(result.failed, [COLLECTION], `timestamp ${bad} must fail the sync`)
			assert.equal(result.collections[0].actions.length, 0)
		} finally {
			patcher.dispose()
		}
	}

	// Control: an in-domain timestamp adopts.
	const patcher = makePatcher((node) => fetchResponse(node, [collectionNode([{ tag: 'snapshot', attrs: {}, content: snapshotBytesFor(stateV1) }], '1')]), undefined)
	try {
		const result = await patcher.fetchCollections([COLLECTION])
		assert.deepEqual(result.failed, [])
		assert.equal(result.collections[0].actions[0].timestampMs, TS)
	} finally {
		patcher.dispose()
	}
})

test('item 71 / HB-982 add. 129: the missing-key scan is budgeted and reports a bounded id set', async () => {
	const writer = new ProtoWriter().bytesField(1, versionMessage(1))
	// 1000 records naming the HELD key: the walk used to
	// consult keysFor once per record (the seen-set only
	// remembered missing ids), ~1002 provider calls for one
	// MAC-failed snapshot.
	for (let i = 0; i < 1000; i += 1) {
		const record = new ProtoWriter()
			.bytesField(1, new ProtoWriter().bytesField(1, Buffer.alloc(32, i & 0xff)).finish())
			.bytesField(2, new ProtoWriter().bytesField(1, Buffer.alloc(80, 1)).finish())
			.bytesField(3, keyIdMessage())
			.finish()
		writer.bytesField(2, record)
	}

	const snapshot = writer.bytesField(3, Buffer.alloc(32, 9)).bytesField(4, keyIdMessage()).finish()
	const counter = { calls: 0 }
	const patcher = makePatcher((node) => fetchResponse(node, [collectionNode([{ tag: 'snapshot', attrs: {}, content: snapshot }], '1')]), undefined, counter)
	try {
		const result = await patcher.fetchCollections([COLLECTION])
		assert.deepEqual(result.failed, [COLLECTION])
		assert.deepEqual(result.missingKeyIds, [])
		assert.ok(counter.calls < 100, `keysFor consulted ${counter.calls} times for 1000 records naming the held key`)
	} finally {
		patcher.dispose()
	}
})

test('item 72 / HB-1004 add. 286: hostile collection-name lists refuse structured', async () => {
	const patcher = makePatcher((node) => fetchResponse(node, []), undefined)
	try {
		const throwing = new Proxy([COLLECTION], {
			get(target, prop, receiver) {
				if (prop === Symbol.iterator) {
					return function* () {
						yield COLLECTION
						throw new Error('iterator boom')
					}
				}

				return Reflect.get(target, prop, receiver)
			}
		})
		await assert.rejects(
			() => patcher.fetchCollections(throwing),
			(err) => err instanceof KernelError && err.code === 'service/invalid-request'
		)

		let pulls = 0
		const endless = new Proxy([COLLECTION], {
			get(target, prop, receiver) {
				if (prop === Symbol.iterator) {
					return function* () {
						for (;;) {
							pulls += 1
							yield COLLECTION
						}
					}
				}

				return Reflect.get(target, prop, receiver)
			}
		})
		await assert.rejects(
			() => patcher.fetchCollections(endless),
			(err) => err instanceof KernelError && err.code === 'service/invalid-request'
		)
		assert.ok(pulls < 1000, `the endless iterator was cut after ${pulls} pulls`)

		// Control: an ordinary list fetches.
		const result = await patcher.fetchCollections([COLLECTION])
		assert.equal(result.collections.length, 1)
	} finally {
		patcher.dispose()
	}
})

test('item 17 / HB-593 add. 6: a base at the adoption ceiling takes the resync verdict', async () => {
	const ceiling = { version: 0xfffffffe, hash: new Uint8Array(128), indexValueMap: new Map() }
	const patcher = makePatcher(() => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }), ceiling)
	try {
		await assert.rejects(
			() =>
				patcher.applyPatch({
					collection: COLLECTION,
					index: ['mute', '628111@s.whatsapp.net'],
					apiVersion: 2,
					operation: 'SET',
					actionField: 5,
					actionInner: new ProtoWriter().boolField(1, true).finish()
				}),
			(err) => err instanceof KernelError && err.code === 'service/invalid-request' && /exhausted/.test(err.message)
		)
	} finally {
		patcher.dispose()
	}
})

test('item 68 / HB-631 add. 10: a REMOVE reflected by a mid-send resync at the accepted version has landed', async () => {
	// Live v1 holds X. The REMOVE patch goes out; mid-send a
	// resync lands v2 (X already removed server-side). The
	// accepted REMOVE is reflected — success, not diverged.
	const stateV2NoX = serverState(2, [recY])
	let patcher
	const port = {
		query: async (node) => {
			const isPatch = JSON.stringify(node, (key, value) => (value instanceof Uint8Array ? undefined : value)).includes('"patch"')
			if (isPatch) {
				await patcher.fetchCollections([COLLECTION])
				return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
			}

			return fetchResponse(node, [collectionNode([{ tag: 'snapshot', attrs: {}, content: snapshotBytesFor(stateV2NoX) }], '2')])
		}
	}
	patcher = new AppStatePatcher(port, keysProviderFor(liveStateOf(stateV1)))
	try {
		await patcher.applyPatch({
			collection: COLLECTION,
			index: ['mute', '628111@s.whatsapp.net'],
			apiVersion: 2,
			operation: 'REMOVE',
			actionField: 5,
			actionInner: new ProtoWriter().boolField(1, true).finish()
		})
	} finally {
		patcher.dispose()
	}
})

test('item 68 / HB-631 add. 10: a SET overwritten by a newer landed SET has landed', async () => {
	// Live v1 holds X. Our SET X (v2) goes out; mid-send a
	// resync lands v3 where X carries a newer value. The
	// accepted SET is reflected by the newer fold — success.
	const recXNewer = recordFor(['mute', '628111@s.whatsapp.net'], TS + 1000)
	const stateV3 = serverState(3, [recXNewer, recY, recZ])
	let patcher
	const port = {
		query: async (node) => {
			const isPatch = JSON.stringify(node, (key, value) => (value instanceof Uint8Array ? undefined : value)).includes('"patch"')
			if (isPatch) {
				await patcher.fetchCollections([COLLECTION])
				return { tag: 'iq', attrs: { id: node.attrs.id, type: 'result', from: '@s.whatsapp.net' }, content: [] }
			}

			return fetchResponse(node, [collectionNode([{ tag: 'snapshot', attrs: {}, content: snapshotBytesFor(stateV3) }], '3')])
		}
	}
	patcher = new AppStatePatcher(port, keysProviderFor(liveStateOf(stateV1)))
	try {
		await patcher.applyPatch({
			collection: COLLECTION,
			index: ['mute', '628111@s.whatsapp.net'],
			apiVersion: 2,
			operation: 'SET',
			actionField: 5,
			actionInner: new ProtoWriter().boolField(1, false).finish()
		})
	} finally {
		patcher.dispose()
	}
})

test('item 73 (appstate slice) / HB-729 add. 21: a typo key on a patch spec refuses instead of vanishing', async () => {
	const patcher = makePatcher(() => ({ tag: 'iq', attrs: { type: 'result' }, content: [] }), undefined)
	const base = {
		collection: COLLECTION,
		index: ['mute', '628111@s.whatsapp.net'],
		apiVersion: 2,
		operation: 'SET',
		actionField: 5,
		actionInner: new ProtoWriter().boolField(1, true).finish(),
		timestampMs: TS
	}
	try {
		// Control: the spelled-right deviceIndex builds.
		const built = patcher.buildPatchNode({ ...base, deviceIndex: 3 })
		assert.equal(built.tag, 'iq')
		// A typo'd key used to drop silently: the patch went
		// out without the device stamp and no signal.
		assert.throws(
			() => patcher.buildPatchNode({ ...base, devceIndex: 3 }),
			(err) => err instanceof KernelError && err.code === 'service/invalid-request'
		)
		assert.throws(
			() => patcher.buildPatchNode({ ...base, timestmpMs: TS }),
			(err) => err instanceof KernelError && err.code === 'service/invalid-request'
		)
	} finally {
		patcher.dispose()
	}
})
