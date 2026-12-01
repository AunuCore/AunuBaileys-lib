// Auth-state backends (spec/catalog-fragments/p2-auth-proto.md, Bagian A).
//
// An auth state in this tree is the pair of contracts that already
// exist: CredsStore (+ PairingWindowStore) for credentials and
// SignalStore for signal keys. Every backend below provides ONE
// string key/value store (AuthKeyValueStore); the generic adapter
// makeAuthStateFromStore maps both contracts onto it under a namespace
// prefix, so creds and keys share one backend, one namespace and one
// isolation rule instead of six near-identical typed implementations.
//
// External database backends take a minimal host-injected client: the
// host owns the driver (and its license), this package adds no hard
// dependency for them. The single-file backend is fully in-tree on
// node:fs and writes atomically (temp file in the same directory,
// then rename), as the CredsStore contract requires.

import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { ConfigError, KernelError } from '../kernel/errors.js'
import {
	normalizeCredentials,
	snapshotCredentials,
	type Credentials,
	type CredsStore,
	type PairingAttemptWindow,
	type PairingWindowStore,
	type RawCredentials
} from '../kernel/session/creds.js'
import type { PreKeyRecord, SignedPreKeyRecord } from '../signal/provider.js'
import type { SenderKeyState, SignalStore, StoredIdentityKeyPair } from '../signal/signal-store.js'

// ---- errors, guards ---------------------------------------------------------

const fail = (code: string, message: string, context?: Record<string, unknown>): never => {
	throw new KernelError(`auth-state/${code}`, message, context)
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const BASE64_SHAPE = /^[A-Za-z0-9+/]+={0,2}$/

const encodeB64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')

const decodeB64 = (value: unknown, what: string): Buffer => {
	if (typeof value !== 'string' || !BASE64_SHAPE.test(value) || value.length % 4 !== 0) {
		fail('corrupt-record', `${what} is not valid base64 in the stored record`, { what })
	}

	return Buffer.from(value as string, 'base64')
}

const reqStoredString = (value: unknown, what: string): string => {
	if (typeof value !== 'string' || value.length === 0) {
		fail('corrupt-record', `${what} must be a non-empty string in the stored record`, { what })
	}

	return value as string
}

const reqId = (value: unknown, what: string): number => {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || (value as number) < 0) {
		fail('invalid-id', `${what} must be a non-negative safe integer, got ${String(value)}`, { what })
	}

	return value as number
}

const parseJsonRecord = (text: string, what: string): Record<string, unknown> => {
	let parsed: unknown
	try {
		parsed = JSON.parse(text)
	} catch {
		fail('corrupt-record', `${what} is not valid JSON in the store`, { what })
	}

	if (!isRecord(parsed)) {
		fail('corrupt-record', `${what} must be a JSON object in the store`, { what })
	}

	return parsed as Record<string, unknown>
}

// ---- the key/value contract ---------------------------------------------------

/** Largest single stored value (characters); auth records are keys and small blobs, never bulk data. */
const MAX_VALUE_LENGTH = 8 * 1024 * 1024

/** Largest store key (characters); keys embed addresses and state keys, which are short by construction. */
const MAX_KEY_LENGTH = 1024

const checkKey = (key: string): void => {
	if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH || key.includes('\0')) {
		fail('invalid-key', 'a store key must be a non-empty string without NUL, within the length cap', { length: typeof key === 'string' ? key.length : -1 })
	}
}

const checkValue = (value: string): void => {
	if (typeof value !== 'string' || value.length > MAX_VALUE_LENGTH) {
		fail('invalid-value', 'a store value must be a string within the length cap', { length: typeof value === 'string' ? value.length : -1 })
	}
}

/**
 * The one persistence contract every backend implements. Keys and
 * values are strings; byte material is base64 inside JSON records
 * built by the adapter, never by backends. `list` returns every FULL
 * key starting with `prefix` (order unspecified). `dispose`, when
 * present, closes the backend's own resources.
 */
export interface AuthKeyValueStore {
	get(key: string): Promise<string | undefined>
	set(key: string, value: string): Promise<void>
	delete(key: string): Promise<void>
	list(prefix: string): Promise<string[]>
	dispose?: () => void
}

/** In-tree in-memory AuthKeyValueStore: the reference backend and the one tests diff the others against. */
export class MemoryAuthKeyValueStore implements AuthKeyValueStore {
	private readonly entries = new Map<string, string>()

	async get(key: string): Promise<string | undefined> {
		checkKey(key)
		return this.entries.get(key)
	}

	async set(key: string, value: string): Promise<void> {
		checkKey(key)
		checkValue(value)
		this.entries.set(key, value)
	}

	async delete(key: string): Promise<void> {
		checkKey(key)
		this.entries.delete(key)
	}

	async list(prefix: string): Promise<string[]> {
		return [...this.entries.keys()].filter((key) => key.startsWith(prefix))
	}
}

// ---- credential / record codecs ----------------------------------------------

const credentialsToRawView = (creds: Credentials): RawCredentials => {
	if (!creds || typeof creds !== 'object' || !creds.identityKey || typeof creds.identityKey !== 'object' || !creds.noiseKey || typeof creds.noiseKey !== 'object') {
		fail('invalid-credentials', 'cannot save credentials without identityKey and noiseKey pairs')
	}

	return {
		identityKey: { public: creds.identityKey.publicKey, private: creds.identityKey.privateKey },
		noiseKey: { public: creds.noiseKey.publicKey, private: creds.noiseKey.privateKey },
		registrationId: creds.registrationId,
		...(creds.me ? { me: creds.me } : {}),
		...(creds.advSecretKey ? { advSecretKey: creds.advSecretKey } : {}),
		...(creds.accountDetails ? { accountDetails: creds.accountDetails } : {}),
		// The provisional pairing markers travel with the creds (SCAN-S1):
		// dropping them here silently promoted a never-registered
		// placeholder `me` to a registration on the next load, defeating
		// the HB-611 load-side defence for every adapter-backed store.
		...(creds.pairingCode !== undefined ? { pairingCode: creds.pairingCode } : {}),
		...(creds.pairingEphemeralKeyPair
			? { pairingEphemeralKeyPair: { public: creds.pairingEphemeralKeyPair.publicKey, private: creds.pairingEphemeralKeyPair.privateKey } }
			: {}),
		...(creds.pairingCodeRef !== undefined ? { pairingCodeRef: creds.pairingCodeRef } : {}),
		...(creds.pairingCodeGeneratedAt !== undefined ? { pairingCodeGeneratedAt: creds.pairingCodeGeneratedAt } : {})
	}
}

const encodeCredentials = (creds: Credentials): string => {
	// Re-run the tree's single normalization boundary on the way in, so a
	// hand-assembled object is validated exactly like raw host input.
	const normalized = snapshotCredentials(normalizeCredentials(credentialsToRawView(creds)))
	const record: Record<string, unknown> = {
		identityKey: { public: encodeB64(normalized.identityKey.publicKey), private: encodeB64(normalized.identityKey.privateKey) },
		noiseKey: { public: encodeB64(normalized.noiseKey.publicKey), private: encodeB64(normalized.noiseKey.privateKey) },
		registrationId: normalized.registrationId
	}
	if (normalized.me) {
		record['me'] = normalized.me
	}

	if (normalized.advSecretKey) {
		record['advSecretKey'] = encodeB64(normalized.advSecretKey)
	}

	if (normalized.accountDetails) {
		record['accountDetails'] = encodeB64(normalized.accountDetails)
	}

	if (normalized.pairingCode !== undefined) {
		record['pairingCode'] = normalized.pairingCode
	}

	if (normalized.pairingEphemeralKeyPair) {
		record['pairingEphemeralKeyPair'] = {
			public: encodeB64(normalized.pairingEphemeralKeyPair.publicKey),
			private: encodeB64(normalized.pairingEphemeralKeyPair.privateKey)
		}
	}

	if (normalized.pairingCodeRef) {
		record['pairingCodeRef'] = encodeB64(normalized.pairingCodeRef)
	}

	if (normalized.pairingCodeGeneratedAt !== undefined) {
		record['pairingCodeGeneratedAt'] = normalized.pairingCodeGeneratedAt
	}

	return JSON.stringify(record)
}

const decodeCredentials = (text: string): Credentials => {
	const record = parseJsonRecord(text, 'credentials')
	const pair = (value: unknown, what: string): { public: string; private: string } => {
		if (!isRecord(value)) {
			fail('corrupt-record', `credentials.${what} must be an object in the stored record`, { what })
		}

		const rec = value as Record<string, unknown>
		return { public: reqStoredString(rec['public'], `${what}.public`), private: reqStoredString(rec['private'], `${what}.private`) }
	}
	const raw: RawCredentials = {
		identityKey: pair(record['identityKey'], 'identityKey'),
		noiseKey: pair(record['noiseKey'], 'noiseKey'),
		registrationId: record['registrationId'] as number
	}
	if (record['me'] !== undefined) {
		if (!isRecord(record['me'])) {
			fail('corrupt-record', 'credentials.me must be an object in the stored record')
		}

		const me = record['me'] as Record<string, unknown>
		raw.me = { id: me['id'] as string, ...(me['name'] !== undefined ? { name: me['name'] as string } : {}) }
	}

	if (record['advSecretKey'] !== undefined) {
		raw.advSecretKey = reqStoredString(record['advSecretKey'], 'advSecretKey')
	}

	if (record['accountDetails'] !== undefined) {
		raw.accountDetails = decodeB64(record['accountDetails'], 'accountDetails')
	}

	if (record['pairingCode'] !== undefined) {
		raw.pairingCode = record['pairingCode'] as string
	}

	if (record['pairingEphemeralKeyPair'] !== undefined) {
		raw.pairingEphemeralKeyPair = pair(record['pairingEphemeralKeyPair'], 'pairingEphemeralKeyPair')
	}

	if (record['pairingCodeRef'] !== undefined) {
		raw.pairingCodeRef = decodeB64(record['pairingCodeRef'], 'pairingCodeRef')
	}

	if (record['pairingCodeGeneratedAt'] !== undefined) {
		raw.pairingCodeGeneratedAt = record['pairingCodeGeneratedAt'] as number
	}

	// Decode goes through the same normalization boundary as load: bad
	// lengths or a bad registrationId surface as structured errors.
	return normalizeCredentials(raw)
}

const encodePair = (pair: { publicKey: Uint8Array; privateKey: Uint8Array }): string =>
	JSON.stringify({
		public: encodeB64(reqKeyBytes(pair.publicKey, 'identity public key')),
		private: encodeB64(reqKeyBytes(pair.privateKey, 'identity private key'))
	})

const decodePair = (text: string, what: string): { publicKey: Buffer; privateKey: Buffer } => {
	const record = parseJsonRecord(text, what)
	return { publicKey: decodeB64(record['public'], `${what}.public`), privateKey: decodeB64(record['private'], `${what}.private`) }
}

/**
 * Save-boundary shape guard (HB-625), the same rule `saveIdentity`
 * and `savePeerIdentity` already enforce: every key-material field
 * must be a Uint8Array. Anything else — a missing field, a base64
 * string, a plain array — is rejected with
 * `auth-state/invalid-record` instead of dereferencing into a raw
 * TypeError or silently base64-encoding a string's UTF-8 bytes as
 * if they were key material. Strings are REJECTED, not decoded:
 * accepting them here would store different bytes than the caller
 * meant, and the identity boundary in this same file rejects them.
 */
const reqKeyBytes = (value: unknown, what: string): Uint8Array => {
	if (!(value instanceof Uint8Array)) {
		fail('invalid-record', `${what} must be a byte array`, { what })
	}

	// Zero-length key material is rejected at the same boundary
	// (HB-717): it would encode to an empty base64 string, which the
	// load-side decoder refuses as `auth-state/corrupt-record`, so a
	// record saved here could never be read back by this same store.
	if ((value as Uint8Array).length === 0) {
		fail('invalid-record', `${what} must not be empty`, { what })
	}

	return value as Uint8Array
}

const encodePreKey = (record: PreKeyRecord, signed: boolean): string => {
	if (!isRecord(record) || !isRecord(record.keyPair)) {
		fail('invalid-record', 'a pre-key record needs a keyPair object')
	}

	const pair = record.keyPair as { publicKey: unknown; privateKey: unknown }
	const out: Record<string, unknown> = {
		keyId: reqId(record.keyId, 'pre-key id'),
		public: encodeB64(reqKeyBytes(pair.publicKey, 'pre-key public key')),
		private: encodeB64(reqKeyBytes(pair.privateKey, 'pre-key private key'))
	}
	if (signed) {
		out['signature'] = encodeB64(reqKeyBytes((record as SignedPreKeyRecord).signature, 'signed pre-key signature'))
	}

	return JSON.stringify(out)
}

const decodePreKey = (text: string, expectedId: number, signed: boolean): PreKeyRecord | SignedPreKeyRecord => {
	const record = parseJsonRecord(text, signed ? 'signed pre-key' : 'pre-key')
	const keyId = record['keyId']
	if (typeof keyId !== 'number' || keyId !== expectedId) {
		fail('corrupt-record', 'a stored pre-key record carries a keyId that does not match its store key', { expected: expectedId })
	}

	const base: PreKeyRecord = {
		keyId: expectedId,
		keyPair: { publicKey: decodeB64(record['public'], 'pre-key.public'), privateKey: decodeB64(record['private'], 'pre-key.private') }
	}
	if (!signed) {
		return base
	}

	return { ...base, signature: decodeB64(record['signature'], 'signed-pre-key.signature') }
}

const encodeSenderKeyState = (state: SenderKeyState): string => {
	if (!state || typeof state !== 'object') {
		fail('invalid-record', 'a sender-key state must be an object')
	}

	if (!Array.isArray(state.skippedMessageKeys)) {
		fail('invalid-record', 'a sender-key state needs a skippedMessageKeys array')
	}

	const out: Record<string, unknown> = {
		keyId: reqId(state.keyId, 'sender-key id'),
		iteration: reqId(state.iteration, 'sender-key iteration'),
		chainKey: encodeB64(reqKeyBytes(state.chainKey, 'sender-key chain key')),
		signingPublicKey: encodeB64(reqKeyBytes(state.signingPublicKey, 'sender-key signing public key')),
		skippedMessageKeys: state.skippedMessageKeys.map((entry) => {
			if (!isRecord(entry)) {
				fail('invalid-record', 'a skipped message key entry must be an object')
			}

			const rec = entry as { iteration: unknown; messageKey: unknown }
			return {
				iteration: reqId(rec.iteration, 'skipped message-key iteration'),
				messageKey: encodeB64(reqKeyBytes(rec.messageKey, 'skipped message key'))
			}
		})
	}
	if (state.signingPrivateKey !== undefined) {
		out['signingPrivateKey'] = encodeB64(reqKeyBytes(state.signingPrivateKey, 'sender-key signing private key'))
	}

	if (state.distributionMessage !== undefined) {
		out['distributionMessage'] = encodeB64(reqKeyBytes(state.distributionMessage, 'sender-key distribution message'))
	}

	return JSON.stringify(out)
}

const decodeSenderKeyState = (text: string): SenderKeyState => {
	const record = parseJsonRecord(text, 'sender-key state')
	const skippedRaw = record['skippedMessageKeys']
	if (!Array.isArray(skippedRaw)) {
		fail('corrupt-record', 'a stored sender-key state needs a skippedMessageKeys array')
	}

	const state: SenderKeyState = {
		keyId: typeof record['keyId'] === 'number' ? reqId(record['keyId'], 'sender-key id') : fail('corrupt-record', 'a stored sender-key state needs a numeric keyId'),
		iteration: typeof record['iteration'] === 'number' ? reqId(record['iteration'], 'sender-key iteration') : fail('corrupt-record', 'a stored sender-key state needs a numeric iteration'),
		chainKey: decodeB64(record['chainKey'], 'sender-key.chainKey'),
		signingPublicKey: decodeB64(record['signingPublicKey'], 'sender-key.signingPublicKey'),
		skippedMessageKeys: (skippedRaw as unknown[]).map((entry: unknown) => {
			if (!isRecord(entry) || typeof entry['iteration'] !== 'number') {
				fail('corrupt-record', 'a stored skipped message key needs a numeric iteration')
			}

			const rec = entry as Record<string, unknown>
			return { iteration: reqId(rec['iteration'], 'skipped message-key iteration'), messageKey: decodeB64(rec['messageKey'], 'skipped.messageKey') }
		})
	}
	if (record['signingPrivateKey'] !== undefined) {
		state.signingPrivateKey = decodeB64(record['signingPrivateKey'], 'sender-key.signingPrivateKey')
	}

	if (record['distributionMessage'] !== undefined) {
		state.distributionMessage = decodeB64(record['distributionMessage'], 'sender-key.distributionMessage')
	}

	return state
}

// ---- the generic adapter -------------------------------------------------------

/** Which signal collection an adapter capacity eviction came from (mirrors the in-memory store's kinds). */
export type AuthStoreEvictionKind = 'preKey' | 'signedPreKey' | 'session' | 'peerIdentity' | 'senderKey'

export interface AuthStoreEviction {
	kind: AuthStoreEvictionKind
	/** The evicted record's inner key (without the namespace prefix). Key material itself is never reported. */
	key: string
}

export interface AuthStateOptions {
	/**
	 * Isolation prefix inside the shared store. Two auth states with
	 * different namespaces on one backend never see each other's
	 * records. Charset is restricted so the prefix can never collide
	 * with the adapter's own `:` separator or a backend glob pattern.
	 */
	namespace?: string
	/**
	 * Called once per capacity eviction, after the entry is removed —
	 * the same surfacing the in-memory signal store offers (HB-725):
	 * without it an adapter eviction was silent and a host only
	 * discovered a lost session or pre-key on a later failure. A
	 * throwing hook is swallowed: eviction bookkeeping never breaks
	 * a save.
	 */
	onEvict?: (eviction: AuthStoreEviction) => void
}

export interface AuthState {
	credsStore: CredsStore & PairingWindowStore
	signalStore: SignalStore
	/** The underlying key/value backend, for hosts that need raw access or diagnostics. */
	store: AuthKeyValueStore
	namespace: string
	/** Capacity evictions so far, per collection kind — a read-only snapshot for hosts that poll instead of registering `onEvict`. */
	evictionCounts(): Record<AuthStoreEvictionKind, number>
	/** Deletes every record in this namespace (creds, pairing window and all signal keys). Other namespaces are untouched. */
	clearAll(): Promise<void>
	/** Closes this auth state (and the backend's own dispose, when it has one). Later operations fail with `auth-state/closed`. */
	dispose(): void
}

const NAMESPACE_SHAPE = /^[A-Za-z0-9._-]{1,64}$/

const resolveNamespace = (options: AuthStateOptions): string => {
	const namespace = options.namespace ?? 'default'
	if (typeof namespace !== 'string' || !NAMESPACE_SHAPE.test(namespace)) {
		throw new ConfigError('invalid-namespace', 'auth-state namespace must be 1-64 characters of [A-Za-z0-9._-]', { namespace: String(namespace) })
	}

	return namespace
}

const checkStoreShape = (store: AuthKeyValueStore): void => {
	if (
		!store ||
		typeof store !== 'object' ||
		typeof store.get !== 'function' ||
		typeof store.set !== 'function' ||
		typeof store.delete !== 'function' ||
		typeof store.list !== 'function'
	) {
		throw new ConfigError('invalid-auth-store', 'makeAuthStateFromStore needs an AuthKeyValueStore with get/set/delete/list methods')
	}
}

/**
 * Generic adapter (recorded name: `auth-store` / makeAuthStateFromStore).
 * Maps the tree's CredsStore + SignalStore contracts onto any
 * AuthKeyValueStore under `<namespace>:`.
 */
export const makeAuthStateFromStore = (store: AuthKeyValueStore, options: AuthStateOptions = {}): AuthState => {
	checkStoreShape(store)
	if (options.onEvict !== undefined && typeof options.onEvict !== 'function') {
		throw new ConfigError('invalid-eviction-hook', 'makeAuthStateFromStore onEvict must be a function', { received: typeof options.onEvict })
	}

	const onEvict = options.onEvict
	const evictionCountsByKind = new Map<AuthStoreEvictionKind, number>()
	const namespace = resolveNamespace(options)
	const prefix = `${namespace}:`
	const noteEviction = (kind: AuthStoreEvictionKind, fullKey: string): void => {
		evictionCountsByKind.set(kind, (evictionCountsByKind.get(kind) ?? 0) + 1)
		if (onEvict !== undefined) {
			try {
				onEvict({ kind, key: fullKey.slice(prefix.length) })
			} catch {
				// The count above already recorded the eviction; a
				// failing hook must not break the save in progress.
			}
		}
	}
	let closed = false
	const assertOpen = (): void => {
		if (closed) {
			fail('closed', 'this auth state has been disposed')
		}
	}
	const key = (inner: string): string => `${prefix}${inner}`
	const get = async (inner: string): Promise<string | undefined> => {
		assertOpen()
		return store.get(key(inner))
	}
	const set = async (inner: string, value: string): Promise<void> => {
		assertOpen()
		await store.set(key(inner), value)
	}
	const del = async (inner: string): Promise<void> => {
		assertOpen()
		await store.delete(key(inner))
	}
	const listInner = async (innerPrefix: string): Promise<string[]> => {
		assertOpen()
		const full = await store.list(key(innerPrefix))
		return full.filter((entry) => entry.startsWith(key(innerPrefix)))
	}

	// Collection caps for the signal collections (HB-613), identical
	// to the in-memory store's budgets in src/signal/memory-store.ts:
	// design invariant A requires every collection to be bounded with
	// a written eviction policy, and the two SignalStore
	// implementations must not diverge in how much state they retain.
	// Eviction policy: after each save, while a collection exceeds
	// its cap the excess keys are deleted through the KV contract's
	// own list + delete, in a deterministic order — numeric-aware
	// ascending for the id-keyed collections (pre-keys, signed
	// pre-keys), so the SMALLEST ids are evicted first, and plain
	// lexicographic order for the address/key-string collections
	// (sessions, sender-key states, peer identities). The KV contract
	// carries no insertion order, so key order is the eviction order.
	const MAX_ADAPTER_PRE_KEYS = 10_000
	const MAX_ADAPTER_SIGNED_PRE_KEYS = 1_000
	const MAX_ADAPTER_SESSIONS = 2_000
	const MAX_ADAPTER_SENDER_KEY_STATES = 1_000
	const MAX_ADAPTER_PEER_IDENTITIES = 10_000
	// HB-725: eviction runs AFTER the save it belongs to, so it must
	// never turn that successful save into a failure, and it must
	// never evict the record that was just saved. The deterministic
	// key order below would otherwise happily pick the just-saved
	// key itself (a session whose address sorts first, the smallest
	// pre-key id), and a backend throw mid-eviction would reject a
	// save whose record is already durably stored. So: the
	// just-saved full key is excluded from the victim candidates of
	// this call, every eviction is surfaced through noteEviction,
	// and any eviction failure is swallowed here — the collection
	// may stay over its cap until the next save retries the trim.
	const enforceCap = async (
		innerPrefix: string,
		cap: number,
		numericIds: boolean,
		kind: AuthStoreEvictionKind,
		protectedFullKey: string
	): Promise<void> => {
		try {
			const keys = await listInner(innerPrefix)
			if (keys.length <= cap) {
				return
			}

			const prefixLength = key(innerPrefix).length
			const sorted = [...keys].sort((a, b) => {
				if (numericIds) {
					const aNum = Number(a.slice(prefixLength))
					const bNum = Number(b.slice(prefixLength))
					const aNumeric = Number.isSafeInteger(aNum) && /^\d+$/.test(a.slice(prefixLength))
					const bNumeric = Number.isSafeInteger(bNum) && /^\d+$/.test(b.slice(prefixLength))
					if (aNumeric && bNumeric) {
						return aNum - bNum
					}

					if (aNumeric !== bNumeric) {
						return aNumeric ? -1 : 1
					}
				}

				return a < b ? -1 : a > b ? 1 : 0
			})
			const excess = keys.length - cap
			const victims = sorted.filter((candidate) => candidate !== protectedFullKey).slice(0, excess)
			for (const victim of victims) {
				assertOpen()
				await store.delete(victim)
				noteEviction(kind, victim)
			}
		} catch {
			// Eviction is bookkeeping after a successful save (HB-725):
			// its failure is reported through the missing trim, never
			// by rejecting the save whose record is already stored.
		}
	}

	const credsStore: CredsStore & PairingWindowStore = {
		async load(): Promise<Credentials | undefined> {
			const text = await get('creds')
			return text === undefined ? undefined : decodeCredentials(text)
		},
		async save(creds: Credentials): Promise<void> {
			await set('creds', encodeCredentials(creds))
		},
		async clear(): Promise<void> {
			await del('creds')
		},
		async loadPairingWindow(): Promise<PairingAttemptWindow | undefined> {
			const text = await get('pairing-window')
			if (text === undefined) {
				return undefined
			}

			const record = parseJsonRecord(text, 'pairing window')
			const attempts = record['attempts']
			const windowStartedAt = record['windowStartedAt']
			if (typeof attempts !== 'number' || !Number.isInteger(attempts) || attempts < 0 || typeof windowStartedAt !== 'number' || !Number.isFinite(windowStartedAt) || windowStartedAt < 0) {
				fail('corrupt-record', 'a stored pairing window needs a non-negative integer attempts count and a finite windowStartedAt')
			}

			return { attempts: attempts as number, windowStartedAt: windowStartedAt as number }
		},
		async savePairingWindow(window: PairingAttemptWindow): Promise<void> {
			if (
				!window ||
				typeof window !== 'object' ||
				!Number.isInteger(window.attempts) ||
				window.attempts < 0 ||
				!Number.isFinite(window.windowStartedAt) ||
				window.windowStartedAt < 0
			) {
				fail('invalid-pairing-window', 'a pairing attempt window needs a non-negative integer attempts count and a finite windowStartedAt')
			}

			await set('pairing-window', JSON.stringify({ attempts: window.attempts, windowStartedAt: window.windowStartedAt }))
		},
		async clearPairingWindow(): Promise<void> {
			await del('pairing-window')
		}
	}

	const signalStore: SignalStore = {
		async loadIdentity(): Promise<StoredIdentityKeyPair | undefined> {
			const text = await get('identity')
			return text === undefined ? undefined : decodePair(text, 'identity')
		},
		async saveIdentity(identity: StoredIdentityKeyPair): Promise<void> {
			if (!identity || !(identity.publicKey instanceof Uint8Array) || !(identity.privateKey instanceof Uint8Array)) {
				fail('invalid-record', 'an identity key pair needs byte-array public and private keys')
			}

			await set('identity', encodePair(identity))
		},
		async loadRegistrationId(): Promise<number | undefined> {
			const text = await get('registration-id')
			if (text === undefined) {
				return undefined
			}

			const value = Number(text)
			if (!Number.isSafeInteger(value) || value < 0 || String(value) !== text) {
				fail('corrupt-record', 'a stored registration id is not a non-negative integer')
			}

			return value
		},
		async saveRegistrationId(registrationId: number): Promise<void> {
			await set('registration-id', String(reqId(registrationId, 'registration id')))
		},
		async loadPreKey(keyId: number): Promise<PreKeyRecord | undefined> {
			const id = reqId(keyId, 'pre-key id')
			const text = await get(`pre-key:${id}`)
			return text === undefined ? undefined : (decodePreKey(text, id, false) as PreKeyRecord)
		},
		async savePreKey(record: PreKeyRecord): Promise<void> {
			const inner = `pre-key:${reqId(record?.keyId, 'pre-key id')}`
			await set(inner, encodePreKey(record, false))
			await enforceCap('pre-key:', MAX_ADAPTER_PRE_KEYS, true, 'preKey', key(inner))
		},
		async removePreKey(keyId: number): Promise<void> {
			await del(`pre-key:${reqId(keyId, 'pre-key id')}`)
		},
		async preKeyIds(): Promise<number[]> {
			const keys = await listInner('pre-key:')
			const ids: number[] = []
			for (const fullKey of keys) {
				const suffix = fullKey.slice(key('pre-key:').length)
				if (/^\d+$/.test(suffix)) {
					ids.push(Number(suffix))
				}
			}

			return ids.sort((a, b) => a - b)
		},
		async loadSignedPreKey(keyId?: number): Promise<SignedPreKeyRecord | undefined> {
			if (keyId !== undefined) {
				const id = reqId(keyId, 'signed pre-key id')
				const text = await get(`signed-pre-key:${id}`)
				return text === undefined ? undefined : (decodePreKey(text, id, true) as SignedPreKeyRecord)
			}

			// Signed pre-key ids are minted monotonically, so the highest
			// stored id is the most recently saved one — the key/value
			// contract carries no insertion order to consult instead.
			const keys = await listInner('signed-pre-key:')
			let newest: number | undefined
			for (const fullKey of keys) {
				const suffix = fullKey.slice(key('signed-pre-key:').length)
				if (/^\d+$/.test(suffix)) {
					const id = Number(suffix)
					if (newest === undefined || id > newest) {
						newest = id
					}
				}
			}

			if (newest === undefined) {
				return undefined
			}

			const text = await get(`signed-pre-key:${newest}`)
			return text === undefined ? undefined : (decodePreKey(text, newest, true) as SignedPreKeyRecord)
		},
		async saveSignedPreKey(record: SignedPreKeyRecord): Promise<void> {
			const inner = `signed-pre-key:${reqId(record?.keyId, 'signed pre-key id')}`
			await set(inner, encodePreKey(record, true))
			await enforceCap('signed-pre-key:', MAX_ADAPTER_SIGNED_PRE_KEYS, true, 'signedPreKey', key(inner))
		},
		async loadSession(address: string): Promise<string | undefined> {
			if (typeof address !== 'string' || address.length === 0) {
				fail('invalid-id', 'a session address must be a non-empty string')
			}

			return get(`session:${address}`)
		},
		async saveSession(address: string, serialized: string): Promise<void> {
			if (typeof address !== 'string' || address.length === 0 || typeof serialized !== 'string') {
				fail('invalid-record', 'a session save needs a non-empty address and a serialized string')
			}

			await set(`session:${address}`, serialized)
			await enforceCap('session:', MAX_ADAPTER_SESSIONS, false, 'session', key(`session:${address}`))
		},
		async removeSession(address: string): Promise<void> {
			await del(`session:${address}`)
		},
		async loadPeerIdentity(identifier: string): Promise<Uint8Array | undefined> {
			const text = await get(`peer-identity:${identifier}`)
			return text === undefined ? undefined : decodeB64(text, 'peer identity')
		},
		async savePeerIdentity(identifier: string, identityKey: Uint8Array): Promise<void> {
			// The zero-length check is HB-717: an empty key encodes to an
			// empty string the load path rejects as corrupt, so the pin
			// would poison every later trust check for that peer.
			if (typeof identifier !== 'string' || identifier.length === 0 || !(identityKey instanceof Uint8Array) || identityKey.length === 0) {
				fail('invalid-record', 'a peer identity save needs a non-empty identifier and a non-empty byte-array key')
			}

			await set(`peer-identity:${identifier}`, encodeB64(identityKey))
			await enforceCap('peer-identity:', MAX_ADAPTER_PEER_IDENTITIES, false, 'peerIdentity', key(`peer-identity:${identifier}`))
		},
		async removePeerIdentity(identifier: string): Promise<void> {
			await del(`peer-identity:${identifier}`)
		},
		async loadPreKeyHighWater(): Promise<number | undefined> {
			const text = await get('pre-key-high-water')
			if (text === undefined) {
				return undefined
			}

			const value = Number(text)
			if (!Number.isSafeInteger(value) || value < 0 || String(value) !== text) {
				fail('corrupt-record', 'a stored pre-key high-water mark is not a non-negative integer')
			}

			return value
		},
		async savePreKeyHighWater(mark: number): Promise<void> {
			const value = reqId(mark, 'pre-key high-water mark')
			const currentText = await get('pre-key-high-water')
			const current = currentText === undefined ? undefined : Number(currentText)
			// Monotonic, matching the in-memory store: a stale writer
			// never moves the mark backwards.
			if (current === undefined || value > current) {
				await set('pre-key-high-water', String(value))
			}
		},
		async loadSenderKeyState(stateKey: string): Promise<SenderKeyState | undefined> {
			const text = await get(`sender-key:${stateKey}`)
			return text === undefined ? undefined : decodeSenderKeyState(text)
		},
		async saveSenderKeyState(stateKey: string, state: SenderKeyState): Promise<void> {
			if (typeof stateKey !== 'string' || stateKey.length === 0) {
				fail('invalid-id', 'a sender-key state key must be a non-empty string')
			}

			await set(`sender-key:${stateKey}`, encodeSenderKeyState(state))
			await enforceCap('sender-key:', MAX_ADAPTER_SENDER_KEY_STATES, false, 'senderKey', key(`sender-key:${stateKey}`))
		}
	}

	return {
		credsStore,
		signalStore,
		store,
		namespace,
		evictionCounts(): Record<AuthStoreEvictionKind, number> {
			return {
				preKey: evictionCountsByKind.get('preKey') ?? 0,
				signedPreKey: evictionCountsByKind.get('signedPreKey') ?? 0,
				session: evictionCountsByKind.get('session') ?? 0,
				peerIdentity: evictionCountsByKind.get('peerIdentity') ?? 0,
				senderKey: evictionCountsByKind.get('senderKey') ?? 0
			}
		},
		async clearAll(): Promise<void> {
			assertOpen()
			const keys = await store.list(prefix)
			for (const fullKey of keys) {
				if (fullKey.startsWith(prefix)) {
					await store.delete(fullKey)
				}
			}
		},
		dispose(): void {
			closed = true
			store.dispose?.()
		}
	}
}

// ---- single-file backend ---------------------------------------------------------

const FILE_FORMAT_VERSION = 1

/**
 * Single-file JSON backend (recorded name: `use-single-file-auth-state`).
 * The whole store is one JSON document; every mutation rewrites it
 * atomically — write a temp file in the same directory, then rename
 * over the target — and writes are serialized on an instance-owned
 * promise chain, so concurrent saves can never interleave a torn file.
 * A corrupt or wrong-shaped file fails with `auth-state/corrupt-file`
 * on first use, never as silently-empty state (which would read as
 * "logged out" and trigger a fresh pairing over a healthy account).
 */
export class SingleFileKeyValueStore implements AuthKeyValueStore {
	private readonly path: string
	private cache: Map<string, string> | undefined
	private loading: Promise<Map<string, string>> | undefined
	private tail: Promise<void> = Promise.resolve()
	private writeCounter = 0
	private closed = false

	constructor(path: string) {
		if (typeof path !== 'string' || path.length === 0) {
			throw new ConfigError('invalid-auth-path', 'useSingleFileAuthState needs a non-empty file path')
		}

		this.path = path
	}

	private assertOpen(): void {
		if (this.closed) {
			fail('closed', 'this single-file auth store has been disposed')
		}
	}

	private async loadMap(): Promise<Map<string, string>> {
		this.assertOpen()
		if (this.cache) {
			return this.cache
		}

		if (this.loading) {
			return this.loading
		}

		this.loading = (async (): Promise<Map<string, string>> => {
			let text: string
			try {
				text = await readFile(this.path, 'utf8')
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
					this.cache = new Map()
					return this.cache
				}

				throw error
			}

			let parsed: unknown
			try {
				parsed = JSON.parse(text)
			} catch {
				fail('corrupt-file', 'the single-file auth store is not valid JSON', { path: this.path })
			}

			if (!isRecord(parsed) || parsed['version'] !== FILE_FORMAT_VERSION || !isRecord(parsed['entries'])) {
				fail('corrupt-file', 'the single-file auth store has an unexpected shape or version', { path: this.path })
			}

			const root = parsed as Record<string, unknown>
			const entries = new Map<string, string>()
			for (const [entryKey, entryValue] of Object.entries(root['entries'] as Record<string, unknown>)) {
				if (typeof entryValue !== 'string') {
					fail('corrupt-file', 'the single-file auth store carries a non-string entry', { path: this.path, key: entryKey })
				}

				entries.set(entryKey, entryValue as string)
			}

			this.cache = entries
			return entries
		})()
		return this.loading
	}

	/**
	 * Serialized persist-then-commit (HB-626). Each queued write
	 * snapshots the last COMMITTED map, applies its mutation to the
	 * snapshot, persists that snapshot, and only then swaps it in as
	 * the live cache. Mutating the live cache before the persist (the
	 * old shape) left `get()` returning values that were never on
	 * disk after a failed write; now a failed persist rejects the
	 * caller and the cache keeps exactly the state the disk holds.
	 * Building the snapshot inside the queued run (not at call time)
	 * keeps concurrent writers from snapshotting the same base and
	 * losing each other's changes.
	 */
	private enqueueWrite(mutate: (next: Map<string, string>) => boolean): Promise<void> {
		const run = async (): Promise<void> => {
			const current = await this.loadMap()
			const next = new Map(current)
			if (!mutate(next)) {
				return
			}

			const payload = JSON.stringify({ version: FILE_FORMAT_VERSION, entries: Object.fromEntries(next) })
			await mkdir(dirname(this.path), { recursive: true })
			this.writeCounter += 1
			const tempPath = `${this.path}.tmp-${process.pid}-${this.writeCounter}`
			// The file holds private key material, so it is created
			// owner-only (HB-646 / SCAN-S2) instead of inheriting the
			// process umask, and the rename target is chmodded as well
			// so a file that pre-exists with looser permissions is
			// tightened on the first write. chmod is best-effort:
			// platforms without POSIX modes must not fail the save.
			await writeFile(tempPath, payload, { encoding: 'utf8', mode: 0o600 })
			await rename(tempPath, this.path)
			try {
				await chmod(this.path, 0o600)
			} catch {
				// Permission modes are not supported on every platform.
			}

			this.cache = next
		}
		const task = this.tail.then(run)
		// The chain tail swallows a failed write so one failure does not
		// poison later saves; the caller still receives the rejection
		// through `task`, which it awaits — no orphan promise.
		this.tail = task.catch(() => undefined)
		return task
	}

	async get(key: string): Promise<string | undefined> {
		checkKey(key)
		const map = await this.loadMap()
		return map.get(key)
	}

	async set(key: string, value: string): Promise<void> {
		checkKey(key)
		checkValue(value)
		this.assertOpen()
		await this.enqueueWrite((next) => {
			next.set(key, value)
			return true
		})
	}

	async delete(key: string): Promise<void> {
		checkKey(key)
		this.assertOpen()
		await this.enqueueWrite((next) => next.delete(key))
	}

	async list(prefix: string): Promise<string[]> {
		const map = await this.loadMap()
		return [...map.keys()].filter((entry) => entry.startsWith(prefix))
	}

	dispose(): void {
		this.closed = true
	}
}

export const useSingleFileAuthState = (path: string, options: AuthStateOptions = {}): AuthState => {
	return makeAuthStateFromStore(new SingleFileKeyValueStore(path), options)
}

// ---- SQL backends (sqlite / mysql / postgres) --------------------------------------

/**
 * Minimal SQL client the host injects for the SQL backends. The host
 * adapts its own driver to these two methods; `query` must return rows
 * as `{k, v}` objects (alias the columns that way — the backend's SQL
 * already does). No driver is a dependency of this package.
 */
export interface SqlAuthClient {
	execute(sql: string, params: readonly unknown[]): Promise<void>
	query(sql: string, params: readonly unknown[]): Promise<ReadonlyArray<{ k: string; v: string }>>
}

export interface SqlAuthStateOptions extends AuthStateOptions {
	/** Table name; a plain SQL identifier, validated strictly because it is interpolated. */
	table?: string
}

type SqlDialect = 'sqlite' | 'mysql' | 'postgres'

const TABLE_SHAPE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

const checkSqlClient = (client: SqlAuthClient, factory: string): void => {
	if (!client || typeof client !== 'object' || typeof client.execute !== 'function' || typeof client.query !== 'function') {
		throw new ConfigError('invalid-sql-client', `${factory} needs a SqlAuthClient with execute/query methods`)
	}
}

export class SqlKeyValueStore implements AuthKeyValueStore {
	private readonly client: SqlAuthClient
	private readonly dialect: SqlDialect
	private readonly table: string
	private ready: Promise<void> | undefined

	constructor(client: SqlAuthClient, dialect: SqlDialect, table = 'auth_state') {
		checkSqlClient(client, 'SqlKeyValueStore')
		if (!TABLE_SHAPE.test(table)) {
			throw new ConfigError('invalid-table', 'auth-state table must be a plain SQL identifier of at most 64 characters', { table })
		}

		this.client = client
		this.dialect = dialect
		this.table = table
	}

	private placeholder(index: number): string {
		return this.dialect === 'postgres' ? `$${index}` : '?'
	}

	private ensureTable(): Promise<void> {
		if (!this.ready) {
			const columns =
				this.dialect === 'mysql' ? '(k VARCHAR(512) PRIMARY KEY, v LONGTEXT NOT NULL)' : '(k TEXT PRIMARY KEY, v TEXT NOT NULL)'
			const pending = this.client.execute(`CREATE TABLE IF NOT EXISTS ${this.table} ${columns}`, [])
			this.ready = pending
			// A rejected CREATE TABLE must not wedge the store for its
			// whole lifetime (HB-711): clear the cached promise on
			// rejection so the next operation retries the create. The
			// caller of THIS attempt still receives the rejection
			// through the returned promise; this branch only resets
			// the cache and always resolves, so it is not an orphan.
			pending.catch(() => {
				if (this.ready === pending) {
					this.ready = undefined
				}
			})
		}

		return this.ready
	}

	async get(key: string): Promise<string | undefined> {
		checkKey(key)
		await this.ensureTable()
		const rows = await this.client.query(`SELECT k AS k, v AS v FROM ${this.table} WHERE k = ${this.placeholder(1)}`, [key])
		return rows[0]?.v
	}

	async set(key: string, value: string): Promise<void> {
		checkKey(key)
		checkValue(value)
		await this.ensureTable()
		if (this.dialect === 'mysql') {
			await this.client.execute(`INSERT INTO ${this.table} (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)`, [key, value])
		} else {
			await this.client.execute(
				`INSERT INTO ${this.table} (k, v) VALUES (${this.placeholder(1)}, ${this.placeholder(2)}) ON CONFLICT(k) DO UPDATE SET v = EXCLUDED.v`,
				[key, value]
			)
		}
	}

	async delete(key: string): Promise<void> {
		checkKey(key)
		await this.ensureTable()
		await this.client.execute(`DELETE FROM ${this.table} WHERE k = ${this.placeholder(1)}`, [key])
	}

	async list(prefix: string): Promise<string[]> {
		await this.ensureTable()
		// Auth-state cardinality is the signal store's own budget
		// (thousands, not millions), so a full key scan filtered here is
		// proportionate and keeps the SQL identical across dialects.
		const rows = await this.client.query(`SELECT k AS k, v AS v FROM ${this.table}`, [])
		return rows.map((row) => row.k).filter((entry) => entry.startsWith(prefix))
	}
}

const makeSqlAuthState = (client: SqlAuthClient, dialect: SqlDialect, options: SqlAuthStateOptions): AuthState => {
	return makeAuthStateFromStore(new SqlKeyValueStore(client, dialect, options.table ?? 'auth_state'), options)
}

export const useSqliteAuthState = (client: SqlAuthClient, options: SqlAuthStateOptions = {}): AuthState => makeSqlAuthState(client, 'sqlite', options)

export const useMysqlAuthState = (client: SqlAuthClient, options: SqlAuthStateOptions = {}): AuthState => makeSqlAuthState(client, 'mysql', options)

export const usePostgresAuthState = (client: SqlAuthClient, options: SqlAuthStateOptions = {}): AuthState => makeSqlAuthState(client, 'postgres', options)

// ---- mongo backend ------------------------------------------------------------------

export interface MongoAuthDocument {
	_id: string
	value: string
}

/**
 * Minimal collection surface the host injects for the mongo backend:
 * exactly the four operations the backend performs, shaped like the
 * driver's own collection API so adaptation is a pass-through.
 */
export interface MongoAuthCollection {
	findOne(filter: { _id: string }): Promise<MongoAuthDocument | null>
	updateOne(filter: { _id: string }, update: { $set: { value: string } }, options: { upsert: boolean }): Promise<unknown>
	deleteOne(filter: { _id: string }): Promise<unknown>
	find(filter: Record<string, unknown>): { toArray(): Promise<MongoAuthDocument[]> }
}

export class MongoKeyValueStore implements AuthKeyValueStore {
	private readonly collection: MongoAuthCollection

	constructor(collection: MongoAuthCollection) {
		if (
			!collection ||
			typeof collection !== 'object' ||
			typeof collection.findOne !== 'function' ||
			typeof collection.updateOne !== 'function' ||
			typeof collection.deleteOne !== 'function' ||
			typeof collection.find !== 'function'
		) {
			throw new ConfigError('invalid-mongo-collection', 'useMongoAuthState needs a MongoAuthCollection with findOne/updateOne/deleteOne/find methods')
		}

		this.collection = collection
	}

	async get(key: string): Promise<string | undefined> {
		checkKey(key)
		const doc = await this.collection.findOne({ _id: key })
		return doc?.value
	}

	async set(key: string, value: string): Promise<void> {
		checkKey(key)
		checkValue(value)
		await this.collection.updateOne({ _id: key }, { $set: { value } }, { upsert: true })
	}

	async delete(key: string): Promise<void> {
		checkKey(key)
		await this.collection.deleteOne({ _id: key })
	}

	async list(prefix: string): Promise<string[]> {
		const docs = await this.collection.find({}).toArray()
		return docs.map((doc) => doc._id).filter((entry) => entry.startsWith(prefix))
	}
}

export const useMongoAuthState = (collection: MongoAuthCollection, options: AuthStateOptions = {}): AuthState => {
	return makeAuthStateFromStore(new MongoKeyValueStore(collection), options)
}

// ---- redis backend --------------------------------------------------------------------

/** Minimal redis client the host injects: the four commands the backend performs. */
export interface RedisAuthClient {
	get(key: string): Promise<string | null>
	set(key: string, value: string): Promise<unknown>
	del(key: string): Promise<unknown>
	keys(pattern: string): Promise<string[]>
}

export interface RedisAuthStateOptions extends AuthStateOptions {
	/** Prefix prepended to every redis key, before the namespace. Default `auth:`. No glob characters. */
	keyPrefix?: string
}

const REDIS_PREFIX_SHAPE = /^[^\s*?[\]\\]{1,64}$/

export class RedisKeyValueStore implements AuthKeyValueStore {
	private readonly client: RedisAuthClient
	private readonly keyPrefix: string

	constructor(client: RedisAuthClient, keyPrefix = 'auth:') {
		if (!client || typeof client !== 'object' || typeof client.get !== 'function' || typeof client.set !== 'function' || typeof client.del !== 'function' || typeof client.keys !== 'function') {
			throw new ConfigError('invalid-redis-client', 'useRedisAuthState needs a RedisAuthClient with get/set/del/keys methods')
		}

		if (typeof keyPrefix !== 'string' || !REDIS_PREFIX_SHAPE.test(keyPrefix)) {
			throw new ConfigError('invalid-redis-prefix', 'redis keyPrefix must be 1-64 characters without whitespace or glob characters', { keyPrefix: String(keyPrefix) })
		}

		this.client = client
		this.keyPrefix = keyPrefix
	}

	async get(key: string): Promise<string | undefined> {
		checkKey(key)
		const value = await this.client.get(`${this.keyPrefix}${key}`)
		return value ?? undefined
	}

	async set(key: string, value: string): Promise<void> {
		checkKey(key)
		checkValue(value)
		await this.client.set(`${this.keyPrefix}${key}`, value)
	}

	async delete(key: string): Promise<void> {
		checkKey(key)
		await this.client.del(`${this.keyPrefix}${key}`)
	}

	async list(prefix: string): Promise<string[]> {
		const keys = await this.client.keys(`${this.keyPrefix}${prefix}*`)
		return keys.filter((entry) => entry.startsWith(this.keyPrefix)).map((entry) => entry.slice(this.keyPrefix.length))
	}
}

export const useRedisAuthState = (client: RedisAuthClient, options: RedisAuthStateOptions = {}): AuthState => {
	return makeAuthStateFromStore(new RedisKeyValueStore(client, options.keyPrefix ?? 'auth:'), options)
}
