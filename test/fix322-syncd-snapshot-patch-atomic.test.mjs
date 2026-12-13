// fix322-syncd-snapshot-patch-atomic.test.mjs — HB-1035
// addendum 16 (batch 3.0.22 fold-in item 105).
//
// Defect: applyFetchedCollection adopted the fetched snapshot
// into live state BEFORE foldPatches ran. When a patch MAC
// then failed verification, the throw discarded the
// snapshot's actions from the fetch result while the adopted
// snapshot version stayed live (and the client resync path
// persisted it) — the next fetch resumed past the snapshot,
// so its actions were lost permanently: version advanced,
// actions never applied.
//
// Fix: per-entry atomicity — snapshot and patches fold into
// a working state and adopt into live state only after both
// folds pass every MAC check. On any failure the live state
// and version remain exactly as before the fetch.
//
// The rig is a fake port at the AppStatePatcher level with
// an independent oracle (HKDF derivation, value/snapshot/
// patch MACs and the LT-hash fold reimplemented from the
// recorded constructions), so a payload the client folds
// wrong fails verification here exactly like a real
// server's. The fake server is version-aware: it returns
// the snapshot only when the fetch asks for one (version 0
// or return_snapshot), mirroring how a wrongly-adopted
// version would strand the snapshot actions for good.
// Fully offline.

import assert from 'node:assert/strict'
import { createCipheriv, createHmac, hkdfSync } from 'node:crypto'
import test from 'node:test'

import { ProtoWriter } from '../dist/esm/kernel/session/proto.js'
import { AppStatePatcher, deriveAppStateKeyMaterial } from '../dist/esm/services/appstate.js'

const KEY_ID = Buffer.from('appstate-key-1', 'utf8')
const KEY_DATA = Buffer.alloc(32, 0x2a)
const HASH_WIDTH = 128
const COLLECTION = 'regular'

// ---- oracle: recorded constructions, reimplemented --------------------------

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

const valueMacFor = (operationByte, encValue) => {
	const keyDataMac = Buffer.concat([Buffer.from([operationByte]), KEY_ID])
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
		const value = (hash.readUInt16BE(limb * 2) + sign * expanded.readUInt16BE(limb * 2)) & 0xffff
		out.writeUInt16BE(value, limb * 2)
	}

	return out
}

const keyIdMessage = () => new ProtoWriter().bytesField(1, KEY_ID).finish()
const versionMessage = (version) => new ProtoWriter().varintField(1, version).finish()

/** One sync record (SET) for an index, built the recorded way. */
const recordFor = (indexParts, actionField, timestampMs) => {
	const indexBytes = Buffer.from(JSON.stringify(indexParts), 'utf8')
	const indexMac = hmac256(oracleKeys.indexKey, indexBytes)
	const actionInner = new ProtoWriter().boolField(1, true).finish()
	const actionValue = new ProtoWriter().varintField(1, timestampMs).bytesField(actionField, actionInner).finish()
	const syncActionData = new ProtoWriter().bytesField(1, indexBytes).bytesField(2, actionValue).finish()
	const iv = Buffer.alloc(16, 0x11)
	const cipher = createCipheriv('aes-256-cbc', oracleKeys.valueEncryptionKey, iv)
	const encValue = Buffer.concat([iv, cipher.update(syncActionData), cipher.final()])
	const valueMac = valueMacFor(0x01, encValue)
	const bytes = new ProtoWriter()
		.bytesField(1, new ProtoWriter().bytesField(1, indexMac).finish())
		.bytesField(2, new ProtoWriter().bytesField(1, Buffer.concat([encValue, valueMac])).finish())
		.bytesField(3, keyIdMessage())
		.finish()
	return { bytes, indexMac, valueMac }
}

const foldRecord = (state, record) => {
	const mapKey = record.indexMac.toString('base64')
	const previous = state.map.get(mapKey)
	let hash = state.hash
	if (previous) {
		hash = mixHash(hash, expandMac(previous), -1)
	}

	hash = mixHash(hash, expandMac(record.valueMac), 1)
	state.map.set(mapKey, record.valueMac)
	state.hash = hash
}

/** Server state at version 1: one snapshot record. */
const snapshotState = () => {
	const state = { version: 0, hash: Buffer.alloc(HASH_WIDTH), map: new Map(), records: [] }
	const record = recordFor(['archive', '628222'], 17, 1765000000000)
	foldRecord(state, record)
	state.records.push(record)
	state.version = 1
	return state
}

const snapshotBytesFor = (name, state) => {
	const mac = hmac256(oracleKeys.snapshotMacKey, Buffer.concat([state.hash, versionBytes(state.version), Buffer.from(name, 'utf8')]))
	const writer = new ProtoWriter().bytesField(1, versionMessage(state.version))
	for (const record of state.records) {
		writer.bytesField(2, record.bytes)
	}

	return writer.bytesField(3, mac).bytesField(4, keyIdMessage()).finish()
}

/**
 * A patch carrying one record onto `state`, advancing it to
 * version + 1. With `tamperPatchMac`, the patch MAC (and
 * only it) is corrupted: the value and snapshot MACs still
 * verify, so the failure lands exactly on patch MAC
 * verification, after the snapshot fold has succeeded.
 */
const patchBytesFor = (name, state, record, tamperPatchMac = false) => {
	const next = { version: state.version + 1, hash: Buffer.from(state.hash), map: new Map(state.map), records: [...state.records] }
	foldRecord(next, record)
	next.records.push(record)
	const snapshotMac = hmac256(
		oracleKeys.snapshotMacKey,
		Buffer.concat([next.hash, versionBytes(next.version), Buffer.from(name, 'utf8')])
	)
	const patchMac = hmac256(
		oracleKeys.patchMacKey,
		Buffer.concat([snapshotMac, record.valueMac, versionBytes(next.version), Buffer.from(name, 'utf8')])
	)
	if (tamperPatchMac) {
		patchMac[0] ^= 0xff
	}

	const bytes = new ProtoWriter()
		.bytesField(1, versionMessage(next.version))
		.bytesField(2, new ProtoWriter().varintField(1, 0).bytesField(2, record.bytes).finish())
		.bytesField(4, snapshotMac)
		.bytesField(5, patchMac)
		.bytesField(6, keyIdMessage())
		.finish()
	return { bytes, next }
}

// ---- fake fetch port ----------------------------------------------------------

/**
 * A version-aware fake sync server behind the patcher port.
 * `mode.patchMacValid` flips the patch MAC leg. A fetch
 * naming version 0 (or return_snapshot) gets the snapshot
 * plus its accompanying patch in one entry — the ledger
 * scenario; a fetch already at version 1 gets the patch
 * alone, so snapshot actions stranded by a wrongly-adopted
 * version can never be re-emitted.
 */
const makePatcher = () => {
	const mode = { patchMacValid: true }
	const requests = []
	const snap = snapshotState()
	const patchRecord = recordFor(['mute', '628222'], 4, 1765000100000)
	const port = {
		query: async (node) => {
			const requested = node.content[0].content[0]
			requests.push({ ...requested.attrs })
			const clientVersion = Number(requested.attrs.version ?? '0')
			const patch = patchBytesFor(COLLECTION, snap, patchRecord, !mode.patchMacValid)
			let entry
			if (requested.attrs.return_snapshot === 'true' || clientVersion === 0) {
				entry = {
					tag: 'collection',
					attrs: { name: COLLECTION, version: '2' },
					content: [
						{ tag: 'snapshot', attrs: {}, content: snapshotBytesFor(COLLECTION, snap) },
						{ tag: 'patches', attrs: {}, content: [{ tag: 'patch', attrs: {}, content: patch.bytes }] }
					]
				}
			} else if (clientVersion < 2) {
				entry = {
					tag: 'collection',
					attrs: { name: COLLECTION, version: '2' },
					content: [{ tag: 'patches', attrs: {}, content: [{ tag: 'patch', attrs: {}, content: patch.bytes }] }]
				}
			} else {
				entry = {
					tag: 'collection',
					attrs: { name: COLLECTION, version: '2' },
					content: [{ tag: 'patches', attrs: {}, content: [] }]
				}
			}

			return { tag: 'iq', attrs: { type: 'result' }, content: [{ tag: 'sync', attrs: {}, content: [entry] }] }
		}
	}
	const patcher = new AppStatePatcher(port, { keys: () => deriveAppStateKeyMaterial(KEY_ID, KEY_DATA) })
	return { patcher, mode, requests, snap, patchRecord }
}

test('HB-1035 add. 16: a patch MAC failure beside a snapshot adopts nothing — live version and state stay put, no snapshot actions emitted', async () => {
	const { patcher, mode } = makePatcher()
	mode.patchMacValid = false
	const result = await patcher.fetchCollections([COLLECTION])
	assert.deepEqual(result.failed, [COLLECTION], 'the collection reports failed')
	assert.equal(result.collections[0].version, 0, 'the fetch result stands at the pre-fetch version')
	assert.equal(result.collections[0].snapshotApplied, false, 'no snapshot adoption is claimed')
	assert.equal(result.collections[0].patchesApplied, 0)
	assert.equal(result.collections[0].actions.length, 0, 'no snapshot actions are emitted for a failed entry')
	const state = patcher.collectionState(COLLECTION)
	assert.equal(state.version, 0, 'the live version did not advance past the unapplied snapshot')
	assert.deepEqual(Buffer.from(state.hash), Buffer.alloc(HASH_WIDTH), 'the live hash is untouched')
	assert.equal(state.indexValueMap.size, 0, 'the live index map is untouched')

	// The stranded-actions leg: with the patch repaired, a
	// fresh fetch must still receive the snapshot actions —
	// the failed entry consumed nothing.
	mode.patchMacValid = true
	const recovered = await patcher.fetchCollections([COLLECTION])
	assert.deepEqual(recovered.failed, [], 'the recovery fetch syncs')
	assert.equal(recovered.collections[0].version, 2)
	assert.deepEqual(
		recovered.collections[0].actions.map((action) => action.index),
		[
			['archive', '628222'],
			['mute', '628222']
		],
		'the snapshot action lands on recovery, then the patch action'
	)
	assert.equal(patcher.collectionState(COLLECTION).version, 2)
})

test('HB-1035 add. 16 control: a valid patch MAC beside the snapshot lands both action sets and advances the version', async () => {
	const { patcher, snap, patchRecord } = makePatcher()
	const result = await patcher.fetchCollections([COLLECTION])
	assert.deepEqual(result.failed, [], 'nothing failed')
	assert.equal(result.collections[0].snapshotApplied, true)
	assert.equal(result.collections[0].patchesApplied, 1)
	assert.equal(result.collections[0].version, 2, 'snapshot v1 plus patch v2 advance the version to 2')
	assert.deepEqual(
		result.collections[0].actions.map((action) => action.index),
		[
			['archive', '628222'],
			['mute', '628222']
		],
		'snapshot actions and patch actions both land'
	)
	const expected = patchBytesFor(COLLECTION, snap, patchRecord, false).next
	const state = patcher.collectionState(COLLECTION)
	assert.equal(state.version, 2)
	assert.deepEqual(Buffer.from(state.hash), expected.hash, 'the adopted hash is the oracle fold of snapshot plus patch')
	assert.equal(state.indexValueMap.size, 2, 'both records are folded into the live index map')
})
