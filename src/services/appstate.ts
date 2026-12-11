// App-state patch builder (SyncData subset).
//
// A patch is one mutation against a named collection: the action is
// encoded as a SyncActionData protobuf (index JSON + SyncActionValue),
// encrypted with the value encryption key (AES-256-CBC, IV prefixed),
// MACed, folded into the collection's LT-hash state, and sent as a
// SyncdPatch protobuf inside a 'w:sync:app:state' iq.
//
// Key material is NOT part of the v3 credentials yet, so the patcher
// takes an optional keys provider. Without one, every send throws
// 'service/requires-app-state-keys' — an honest recorded debt, never a
// silently dropped or fabricated patch.
//
// The LT-hash update here is the v3 subset the design brief fixes:
// each value MAC is expanded to the 128-byte hash width with
// HMAC-SHA256 and added/subtracted limb-wise (uint16, mod 2^16). Byte
// compatibility of this expansion with the server-side LT hash is
// verification debt; the MAC chain (index/value/snapshot/patch) follows
// the recorded construction facts exactly.

import { createCipheriv, createHmac, randomBytes } from 'node:crypto'

import type { SessionPort } from '../client/client.js'
import type { BinaryNode } from '../kernel/codec/node.js'
import { KernelError } from '../kernel/errors.js'
import { ProtoWriter } from '../kernel/session/proto.js'
import type { DomainService } from './host.js'
import { SERVER_JID, stanzaErrorOf } from './iq.js'

/** SyncActionValue field numbers (wire facts from the generated schema). */
// HB-988 add. 2: frozen — `as const` is type-level only, and the
// live reads in chats/contacts meant one host mutation of this
// export (archive: 17 -> 2) silently retargeted every later patch
// in the process at the wrong action field.
export const SYNC_ACTION_FIELD = Object.freeze({
	star: 2,
	contact: 3,
	mute: 4,
	pin: 5,
	archive: 17,
	markRead: 20,
	clearChat: 21,
	deleteChat: 22,
	favorites: 56
} as const)

/** Mutation operation values (wire facts): SET = 0, REMOVE = 1. */
export type PatchOperation = 'SET' | 'REMOVE'
const OPERATION_VALUE: Record<PatchOperation, number> = { SET: 0, REMOVE: 1 }
/** MAC operation byte (construction fact): SET = 0x01, REMOVE = 0x02. */
const OPERATION_MAC_BYTE: Record<PatchOperation, number> = { SET: 0x01, REMOVE: 0x02 }

export interface AppStateKeyMaterial {
	/** Raw key-id bytes the server issued for this key set. */
	keyId: Uint8Array
	indexKey: Uint8Array
	valueEncryptionKey: Uint8Array
	valueMacKey: Uint8Array
	snapshotMacKey: Uint8Array
	patchMacKey: Uint8Array
}

export interface AppStateCollectionState {
	version: number
	/** 128-byte LT-hash accumulator. */
	hash: Uint8Array
	/** base64(indexMac) -> valueMac for every live index. */
	indexValueMap: ReadonlyMap<string, Uint8Array>
}

export interface AppStateKeysProvider {
	keys(): AppStateKeyMaterial | undefined
	/** Optional persisted LT state for a collection; a fresh zero state is used when absent. */
	state?(collection: string): AppStateCollectionState | undefined
}

export interface AppStatePatchSpec {
	/** Collection (patch) name, e.g. 'regular_low'. */
	collection: string
	/** Index parts; JSON-encoded verbatim into the patch index. */
	index: string[]
	apiVersion: number
	operation: PatchOperation
	/** SyncActionValue field number carrying the action. */
	actionField: number
	/** Encoded inner action message bytes. */
	actionInner: Uint8Array
	/** Action timestamp in ms; defaults to now. */
	timestampMs?: number
	/**
	 * D-1704-K: the sending device's index, stamped as SyncdPatch
	 * field 8 when present. The donor derives it from the own JID's
	 * device part; this layer takes it from the caller because the
	 * patcher holds no own-JID state.
	 */
	deviceIndex?: number
}

const HASH_WIDTH = 128
const MAX_COLLECTIONS = 16

const hmacSha256 = (key: Uint8Array, data: Uint8Array): Uint8Array => {
	return new Uint8Array(createHmac('sha256', key).update(data).digest())
}

const hmacSha512Truncated = (key: Uint8Array, data: Uint8Array): Uint8Array => {
	return new Uint8Array(createHmac('sha512', key).update(data).digest()).subarray(0, 32)
}

const concatBytes = (parts: Uint8Array[]): Uint8Array => {
	const total = parts.reduce((sum, part) => sum + part.length, 0)
	const out = new Uint8Array(total)
	let offset = 0
	for (const part of parts) {
		out.set(part, offset)
		offset += part.length
	}

	return out
}

/** 8-byte network-order rendering of a version (construction fact: value in the low word). */
const versionBytes = (version: number): Uint8Array => {
	const out = new Uint8Array(8)
	new DataView(out.buffer).setUint32(4, version >>> 0, false)
	return out
}

const aesEncryptPrefixed = (plaintext: Uint8Array, key: Uint8Array): Uint8Array => {
	const iv = randomBytes(16)
	const cipher = createCipheriv('aes-256-cbc', key, iv)
	return concatBytes([new Uint8Array(iv), new Uint8Array(cipher.update(plaintext)), new Uint8Array(cipher.final())])
}

/** Expand a 32-byte value MAC to the hash width with HMAC-SHA256 blocks. */
const expandMac = (valueMac: Uint8Array): Uint8Array => {
	const out = new Uint8Array(HASH_WIDTH)
	for (let block = 0; block < HASH_WIDTH / 32; block++) {
		out.set(hmacSha256(valueMac, new Uint8Array([block])), block * 32)
	}

	return out
}

/** Add (sign=+1) or subtract (sign=-1) an expanded MAC from the hash, limb-wise. */
const mixHash = (hash: Uint8Array, expanded: Uint8Array, sign: 1 | -1): Uint8Array => {
	const out = new Uint8Array(HASH_WIDTH)
	const view = (bytes: Uint8Array): DataView => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
	const hashView = view(hash)
	const expView = view(expanded)
	const outView = view(out)
	for (let limb = 0; limb < HASH_WIDTH / 2; limb++) {
		const value = (hashView.getUint16(limb * 2, false) + sign * expView.getUint16(limb * 2, false)) & 0xffff
		outView.setUint16(limb * 2, value, false)
	}

	return out
}

/**
 * Deep-copy an index value map (HB-928): the map AND each
 * Uint8Array valueMac. A shallow `new Map(map)` left the values
 * aliased with live state, so a host mutating a "read-only
 * snapshot" (or its own snapshot after handing it in) corrupted
 * the LT-hash and the next patch's MACs — the same aliasing class
 * as HB-794's copyGroupMetadata.
 */
const copyIndexValueMap = (map: ReadonlyMap<string, Uint8Array>): Map<string, Uint8Array> =>
	new Map([...map].map(([key, value]) => [key, new Uint8Array(value)] as [string, Uint8Array]))

const freshState = (): { version: number; hash: Uint8Array; indexValueMap: Map<string, Uint8Array> } => {
	return { version: 0, hash: new Uint8Array(HASH_WIDTH), indexValueMap: new Map() }
}

/**
 * The one shape check every adopted collection state must pass,
 * whichever path it arrives by (a resync snapshot or the keys
 * provider): an integer non-negative version, a hash of exactly the
 * LT width, and a real index map. A state that fails is rejected with
 * a structured error — never silently normalised, because folding a
 * patch over a substituted zero hash while keeping the version would
 * poison the collection's LT-hash without any signal (HB-593).
 */
const assertValidCollectionState = (
	collection: string,
	state: AppStateCollectionState | undefined
): { version: number; hash: Uint8Array; indexValueMap: Map<string, Uint8Array> } => {
	// HB-1004 add. 44: snapshot each field exactly once and return
	// the copy. The assert used to read version/hash/indexValueMap
	// and the storage path read them again, so a getter flipping
	// after the assert stored version -9, a 4-byte hash, or a map
	// built from a string — and the next patch then threw a raw
	// RangeError folding over the short hash.
	const version = state?.version
	const hash = state?.hash
	const indexValueMap = state?.indexValueMap
	if (
		!state ||
		typeof version !== 'number' ||
		!Number.isInteger(version) ||
		version < 0 ||
		// HB-593 add. 2: cap below the uint32 wrap. The MACs fold
		// versionBytes' low word while the iq attr, the patch
		// varint and the stored state carry the full value, so a
		// version at or past 2^32 - 1 builds a patch whose MAC the
		// server can never verify against the version it sees.
		version > 0xfffffffe ||
		!(hash instanceof Uint8Array) ||
		hash.length !== HASH_WIDTH ||
		!(indexValueMap instanceof Map)
	) {
		throw new KernelError(
			'service/invalid-request',
			'app-state collection state must carry an integer version, a 128-byte hash and an index map',
			{ collection }
		)
	}

	// HB-593 add. 1: every entry must be a non-empty index key
	// naming a full 32-byte value MAC. A non-bytes or short value
	// used to be coerced by the copy into an empty/short MAC while
	// the version was kept, so the next patch folded expandMac
	// over a fabricated MAC and poisoned the LT-hash silently.
	// Snapshot the entries once so validation and the copy read
	// the same values.
	const entries = [...indexValueMap]
	for (const [key, value] of entries) {
		if (typeof key !== 'string' || key.length === 0 || !(value instanceof Uint8Array) || value.length !== 32) {
			throw new KernelError(
				'service/invalid-request',
				'app-state collection state must carry an integer version, a 128-byte hash and an index map',
				{ collection }
			)
		}
	}

	return {
		version,
		hash: new Uint8Array(hash),
		indexValueMap: new Map(entries.map(([key, value]) => [key, new Uint8Array(value)] as [string, Uint8Array]))
	}
}

export class AppStatePatcher implements DomainService {
	readonly name = 'appstate'
	private readonly states = new Map<string, { version: number; hash: Uint8Array; indexValueMap: Map<string, Uint8Array> }>()
	/** Per-collection tail of the apply queue: patches to one collection run in order. */
	private readonly applyQueue = new Map<string, Promise<void>>()
	/** Bumped by dispose() so patches still queued at dispose never compute or send (HB-631 add. 2). */
	private generation = 0

	constructor(
		private readonly port: SessionPort,
		private readonly keysProvider?: AppStateKeysProvider
	) {
		// HB-785: a null port used to be stored verbatim and surface
		// as a raw TypeError on the first applyPatch (port.query), so
		// refuse it at construction with a structured error instead
		// (mirrors HB-776 GroupsService).
		if (typeof port !== 'object' || port === null) {
			throw new KernelError('service/invalid-request', 'AppStatePatcher requires a session port', {})
		}
	}

	start(): void {}
	dispose(): void {
		this.states.clear()
		this.applyQueue.clear()
		// HB-631 add. 2: clearing the queue map does not cancel the
		// promise chains already scheduled on it. A patch queued
		// behind an in-flight one used to compute and SEND after
		// dispose from a fresh version-0 state the server never
		// held, resurrecting state in the disposed patcher. The
		// generation bump makes every queued run refuse before it
		// computes; a call made after dispose captures the new
		// generation and works as before.
		this.generation += 1
	}

	/** True when key material is available and patches can be sent. */
	get hasKeys(): boolean {
		return this.callKeys() !== undefined
	}

	/**
	 * HB-676 add. 16: the keys provider is a host injection — a
	 * keys()/state() that THROWS when called used to escape
	 * buildPatchNode/applyPatch as a raw host error. Wrap both
	 * call sites into a structured KernelError, the
	 * MediaService.clockNow pattern.
	 */
	private callKeys(): AppStateKeyMaterial | undefined {
		try {
			return this.keysProvider?.keys()
		} catch (error) {
			throw new KernelError('service/app-state-provider-failed', 'the app-state keys provider threw when its keys were read', {
				reason: error instanceof Error ? error.message : String(error)
			})
		}
	}

	private callState(collection: string): AppStateCollectionState | undefined {
		try {
			return this.keysProvider?.state?.(collection)
		} catch (error) {
			throw new KernelError('service/app-state-provider-failed', 'the app-state keys provider threw when its collection state was read', {
				collection,
				reason: error instanceof Error ? error.message : String(error)
			})
		}
	}

	private requireKeys(): AppStateKeyMaterial {
		const provided = this.callKeys()
		if (!provided || typeof provided !== 'object') {
			throw new KernelError(
				'service/requires-app-state-keys',
				'app-state patches need app-state sync keys, which the v3 credentials do not carry yet; supply an AppStateKeysProvider to enable this surface',
				{}
			)
		}

		// HB-1004 add. 25: snapshot each field exactly once (and
		// copy the bytes). The gates below used to read the
		// provider's object and the encoder read it again, so a
		// valueEncryptionKey getter returning 32 bytes at the gate
		// and 16 at aesEncryptPrefixed surfaced the raw crypto
		// RangeError the length gate exists to prevent.
		const snapshotField = (field: keyof AppStateKeyMaterial): Uint8Array => {
			const value = provided[field]
			return value instanceof Uint8Array ? new Uint8Array(value) : value
		}
		const keys: AppStateKeyMaterial = {
			keyId: snapshotField('keyId'),
			indexKey: snapshotField('indexKey'),
			valueEncryptionKey: snapshotField('valueEncryptionKey'),
			valueMacKey: snapshotField('valueMacKey'),
			snapshotMacKey: snapshotField('snapshotMacKey'),
			patchMacKey: snapshotField('patchMacKey')
		}
		for (const field of ['indexKey', 'valueEncryptionKey', 'valueMacKey', 'snapshotMacKey', 'patchMacKey'] as const) {
			if (!(keys[field] instanceof Uint8Array) || keys[field].length === 0) {
				throw new KernelError('service/requires-app-state-keys', `app-state key material is missing a usable ${field}`, { field })
			}
		}

		if (!(keys.keyId instanceof Uint8Array) || keys.keyId.length === 0) {
			throw new KernelError('service/requires-app-state-keys', 'app-state key material is missing a usable keyId', { field: 'keyId' })
		}

		// aes-256-cbc hard-gates its key at exactly 32 bytes. A shorter or
		// longer valueEncryptionKey would otherwise reach createCipheriv and
		// surface as a raw crypto RangeError, so it is rejected here with the
		// same structured code as the other unusable-key cases. The MAC keys
		// are length-free (HMAC accepts any length) and stay ungated.
		if (keys.valueEncryptionKey.length !== 32) {
			throw new KernelError(
				'service/requires-app-state-keys',
				`app-state valueEncryptionKey must be exactly 32 bytes for aes-256-cbc, got ${keys.valueEncryptionKey.length}`,
				{ field: 'valueEncryptionKey' }
			)
		}

		return keys
	}

	private stateFor(collection: string): { version: number; hash: Uint8Array; indexValueMap: Map<string, Uint8Array> } {
		const existing = this.states.get(collection)
		if (existing) {
			return existing
		}

		if (this.states.size >= MAX_COLLECTIONS) {
			throw new KernelError('service/invalid-request', `app-state collection budget of ${MAX_COLLECTIONS} is exhausted`, { collection })
		}

		const provided = this.callState(collection)
		const state = provided ? assertValidCollectionState(collection, provided) : freshState()
		this.states.set(collection, state)
		return state
	}

	/**
	 * Build the full patch iq node for a spec without sending it.
	 * Pure with respect to local state: building consumes no version
	 * and folds no hash — only a successful `applyPatch` advances the
	 * collection. The node is therefore a preview: send it through
	 * `applyPatch`, not by hand, or the version it carries will be
	 * reused by the next patch.
	 * Throws 'service/requires-app-state-keys' when no keys are available.
	 */
	buildPatchNode(spec: AppStatePatchSpec): BinaryNode {
		return this.computePatch(spec).node
	}

	/** Read-only snapshot of a collection's local LT state, or undefined when never patched. */
	collectionState(collection: string): AppStateCollectionState | undefined {
		const state = this.states.get(collection)
		if (!state) {
			return undefined
		}

		return { version: state.version, hash: new Uint8Array(state.hash), indexValueMap: copyIndexValueMap(state.indexValueMap) }
	}

	/**
	 * Replace a collection's local LT state with a snapshot the server
	 * is known to hold (for example after a snapshot fetch). Use this
	 * when the local version is suspected to have diverged from the
	 * server — for example after repeated patch failures against a
	 * collection whose server state moved on without us. The snapshot
	 * is copied in; later patches build on it.
	 */
	resyncCollection(collection: string, snapshot: AppStateCollectionState): void {
		if (typeof collection !== 'string' || collection.length === 0) {
			throw new KernelError('service/invalid-request', 'resync needs a non-empty collection name', {})
		}

		const adopted = assertValidCollectionState(collection, snapshot)

		// The collection budget binds every path that stores a state,
		// not just the patch path: a resync of a NEW collection past
		// the cap is rejected, while replacing an already-tracked
		// collection stays allowed (HB-593).
		if (!this.states.has(collection) && this.states.size >= MAX_COLLECTIONS) {
			throw new KernelError('service/invalid-request', `app-state collection budget of ${MAX_COLLECTIONS} is exhausted`, { collection })
		}

		this.states.set(collection, adopted)
	}

	/**
	 * HB-1004 add. 44: read every spec field exactly once into a
	 * plain copy. The guards and the encoder used to re-read the
	 * caller's object (index elements, timestampMs, deviceIndex,
	 * collection), so a getter flipping between reads defeated
	 * the index-element guard, fed NaN to the timestamp varint,
	 * or committed the patch against a different collection.
	 */
	private snapshotSpec(spec: AppStatePatchSpec): AppStatePatchSpec {
		if (!spec || typeof spec !== 'object') {
			return spec
		}

		const index = spec.index
		const actionInner = spec.actionInner
		const timestampMs = spec.timestampMs
		const deviceIndex = spec.deviceIndex
		return {
			collection: spec.collection,
			index: Array.isArray(index) ? [...index] : index,
			apiVersion: spec.apiVersion,
			operation: spec.operation,
			actionField: spec.actionField,
			actionInner: actionInner instanceof Uint8Array ? new Uint8Array(actionInner) : actionInner,
			...(timestampMs !== undefined ? { timestampMs } : {}),
			...(deviceIndex !== undefined ? { deviceIndex } : {})
		}
	}

	/**
	 * Compute the patch node and the post-patch state for a spec,
	 * without touching live state. Everything is folded on copies of
	 * the collection's version, hash and index map; the caller commits
	 * `nextState` only after the server accepts the patch.
	 */
	private computePatch(spec: AppStatePatchSpec): {
		node: BinaryNode
		nextState: { version: number; hash: Uint8Array; indexValueMap: Map<string, Uint8Array> }
		/** The exact live state object `nextState` was folded from; the commit compares it by identity (HB-631). */
		base: { version: number; hash: Uint8Array; indexValueMap: Map<string, Uint8Array> }
	} {
		spec = this.snapshotSpec(spec)
		const keys = this.requireKeys()
		if (!spec || typeof spec.collection !== 'string' || spec.collection.length === 0 || !Array.isArray(spec.index) || spec.index.length === 0) {
			throw new KernelError('service/invalid-request', 'a patch needs a collection name and a non-empty index', {})
		}

		// HB-935: the index is JSON-encoded verbatim into the patch,
		// so a non-string element (["contact", 42]) departed as a
		// well-formed patch against an index naming nothing. The
		// spec types the parts as strings; enforce that at this
		// choke point so every patch caller is covered.
		for (const [position, part] of spec.index.entries()) {
			if (typeof part !== 'string') {
				throw new KernelError('service/invalid-request', 'a patch index element must be a string', { position, entryType: typeof part })
			}
		}

		// The operation drives two record lookups (value and MAC byte);
		// an unrecorded one would resolve to undefined and surface as a
		// raw TypeError deep in the protobuf writer, so it is rejected
		// here at the boundary (HB-594).
		if (!Object.prototype.hasOwnProperty.call(OPERATION_VALUE, spec.operation)) {
			throw new KernelError('service/invalid-request', `a patch operation must be SET or REMOVE, got "${String(spec.operation)}"`, {
				operation: String(spec.operation)
			})
		}

		const base = this.stateFor(spec.collection)
		let version = base.version
		// Plain Uint8Array defaults to the ArrayBufferLike buffer type;
		// the copy constructor preserves it, so annotate explicitly —
		// mixHash returns a fresh ArrayBuffer-backed array, which must
		// stay assignable to this variable.
		let hash: Uint8Array = new Uint8Array(base.hash)
		const indexValueMap = new Map(base.indexValueMap)
		const indexBytes = new TextEncoder().encode(JSON.stringify(spec.index))
		const timestamp = spec.timestampMs !== undefined && Number.isFinite(spec.timestampMs) ? Math.trunc(spec.timestampMs) : Date.now()

		const actionValue = new ProtoWriter().varintField(1, timestamp).bytesField(spec.actionField, spec.actionInner).finish()
		const syncData = new ProtoWriter()
			.bytesField(1, indexBytes)
			.bytesField(2, actionValue)
			.bytesField(3, new Uint8Array(0))
			.varintField(4, spec.apiVersion)
			.finish()

		const encValue = aesEncryptPrefixed(syncData, keys.valueEncryptionKey)
		const valueMac = this.generateMac(spec.operation, encValue, keys)
		const indexMac = hmacSha256(keys.indexKey, indexBytes)

		// Fold the mutation into the LT-hash state.
		const indexKey = Buffer.from(indexMac).toString('base64')
		const previous = indexValueMap.get(indexKey)
		if (previous) {
			hash = mixHash(hash, expandMac(previous), -1)
		}

		if (spec.operation === 'SET') {
			hash = mixHash(hash, expandMac(valueMac), 1)
			indexValueMap.set(indexKey, valueMac)
		} else {
			indexValueMap.delete(indexKey)
		}

		version += 1
		const snapshotMac = hmacSha256(
			keys.snapshotMacKey,
			concatBytes([hash, versionBytes(version), new TextEncoder().encode(spec.collection)])
		)
		const patchMac = hmacSha256(
			keys.patchMacKey,
			concatBytes([snapshotMac, valueMac, versionBytes(version), new TextEncoder().encode(spec.collection)])
		)

		const keyIdMessage = new ProtoWriter().bytesField(1, keys.keyId).finish()
		const record = new ProtoWriter()
			.bytesField(1, new ProtoWriter().bytesField(1, indexMac).finish())
			.bytesField(2, new ProtoWriter().bytesField(1, concatBytes([encValue, valueMac])).finish())
			.bytesField(3, keyIdMessage)
			.finish()
		const mutation = new ProtoWriter().varintField(1, OPERATION_VALUE[spec.operation]).bytesField(2, record).finish()
		const patchWriter = new ProtoWriter()
			.bytesField(1, new ProtoWriter().varintField(1, version).finish())
			.bytesField(2, mutation)
			.bytesField(4, snapshotMac)
			.bytesField(5, patchMac)
			.bytesField(6, keyIdMessage)
		if (spec.deviceIndex !== undefined) {
			if (!Number.isSafeInteger(spec.deviceIndex) || spec.deviceIndex < 0) {
				throw new KernelError('service/invalid-request', 'app-state deviceIndex must be a non-negative safe integer when present', {})
			}

			patchWriter.varintField(8, spec.deviceIndex)
		}

		const patch = patchWriter.finish()

		return {
			node: {
				tag: 'iq',
				attrs: { to: SERVER_JID, type: 'set', xmlns: 'w:sync:app:state' },
				content: [
					{
						tag: 'sync',
						attrs: {},
						content: [
							{
								tag: 'collection',
								attrs: { name: spec.collection, version: String(version - 1), return_snapshot: 'false' },
								content: [{ tag: 'patch', attrs: {}, content: patch }]
							}
						]
					}
				]
			},
			nextState: { version, hash, indexValueMap },
			base
		}
	}

	/**
	 * Build and send one patch; resolves only after the server answers.
	 * Patches to the same collection run in order: two concurrent
	 * patches must not compute from the same base version, and a
	 * failed patch must not consume a version the next patch then
	 * skips. The local version, hash and index map advance only after
	 * the server accepts the patch.
	 */
	async applyPatch(spec: AppStatePatchSpec): Promise<void> {
		spec = this.snapshotSpec(spec)
		if (!spec || typeof spec.collection !== 'string' || spec.collection.length === 0) {
			throw new KernelError('service/invalid-request', 'a patch needs a collection name and a non-empty index', {})
		}

		const generation = this.generation
		const prior = this.applyQueue.get(spec.collection) ?? Promise.resolve()
		const run = prior.catch(() => {}).then(() => {
			if (generation !== this.generation) {
				throw new KernelError('service/disposed', 'the app-state patcher was disposed before this patch ran', {
					collection: spec.collection
				})
			}

			return this.applyPatchOnce(spec)
		})
		this.applyQueue.set(spec.collection, run)
		void run.then(
			() => {
				if (this.applyQueue.get(spec.collection) === run) this.applyQueue.delete(spec.collection)
			},
			() => {
				if (this.applyQueue.get(spec.collection) === run) this.applyQueue.delete(spec.collection)
			}
		)
		return run
	}

	private async applyPatchOnce(spec: AppStatePatchSpec): Promise<void> {
		const { node, nextState, base } = this.computePatch(spec)
		const result = await this.port.query(node)
		if (!result || result.tag !== 'iq') {
			throw new KernelError('service/invalid-response', 'app-state patch received no usable iq response', { collection: spec.collection })
		}

		// The shared stanza-error rule (iq.ts): a stanza of type
		// "error" OR carrying an <error> child is a rejection. Checking
		// only the type attribute would let a result stanza with an
		// <error> child commit the patch and advance the local state
		// past a patch the server never accepted (HB-520 facet).
		const stanzaError = stanzaErrorOf(result)
		if (stanzaError) {
			throw new KernelError('iq/error', 'app-state patch was rejected by the server', {
				collection: spec.collection,
				...(stanzaError.code !== undefined ? { stanzaCode: stanzaError.code } : {}),
				...(stanzaError.text !== undefined ? { stanzaText: stanzaError.text } : {})
			})
		}

		// Commit only now that the server accepted the patch: a failed
		// send leaves the local version, hash and index map exactly as
		// they were, so the next patch reuses the same base version
		// instead of desyncing permanently.
		//
		// The commit is also conditional on the base still being the
		// collection's live state (HB-631): resyncCollection replaces
		// the state object outright and dispose() drops it, both
		// bypassing this collection's apply queue, so either can land
		// while this patch is in flight. If the live entry is no longer
		// the exact object the patch was computed from, the commit is
		// dropped — the patch WAS accepted by the server, but folding
		// its stale nextState over the resynced snapshot (or
		// resurrecting state after dispose) would desync the
		// collection again; the next patch recomputes from the
		// resynced state, which is the correct base.
		if (this.states.get(spec.collection) === base) {
			base.version = nextState.version
			base.hash = nextState.hash
			base.indexValueMap = nextState.indexValueMap
		}
	}

	private generateMac(operation: PatchOperation, data: Uint8Array, keys: AppStateKeyMaterial): Uint8Array {
		const keyData = concatBytes([new Uint8Array([OPERATION_MAC_BYTE[operation]]), keys.keyId])
		const trailer = new Uint8Array(8)
		trailer[7] = keyData.length
		return hmacSha512Truncated(keys.valueMacKey, concatBytes([keyData, data, trailer]))
	}
}

/** Encode a one-bool-field inner action message (star/pin/archive/read shape). */
export const boolAction = (value: boolean): Uint8Array => {
	return new ProtoWriter().boolField(1, value).finish()
}
