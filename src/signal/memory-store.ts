// Default in-memory SignalStore.
//
// Every collection is bounded (design invariant A): when a cap is hit
// the oldest entry is evicted. Key material is copied on the way in
// and out so callers can never mutate stored bytes by aliasing.

import { ConfigError, SignalError } from '../kernel/errors.js'
import type { PreKeyRecord, SignedPreKeyRecord } from './provider.js'
import {
	assertSenderKeyStateConsistent,
	intrinsicByteLength,
	type SenderKeyState,
	type SignalStore,
	type StoredIdentityKeyPair
} from './signal-store.js'

const MAX_PRE_KEYS = 10_000
const MAX_SIGNED_PRE_KEYS = 1_000
// Session-map budget: spec/resource-budget.md Bagian 4 sets 2.000
// entries per client session.
const MAX_SESSIONS = 2_000
const MAX_PEER_IDENTITIES = 10_000
const MAX_SENDER_KEY_STATES = 1_000
// Per-entry caps mirroring the provider's load guards (HB-625
// addendum 7): a state the provider would refuse on every load must
// not be storable here in the first place.
const MAX_SKIPPED_MESSAGE_KEYS = 200
const MAX_RETIRED_SENDER_KEY_IDS = 64
// HB-625 addendum 11: per-entry size caps mirroring the auth-state
// adapter (key <= 1024 chars, value <= 8 MiB). The collections were
// count-capped, but one oversized entry could overwrite a healthy
// slot and be re-parsed whole on every load — a record this store
// accepted that the adapter would never have written. A genuine
// distribution envelope is ~200 bytes; 4096 leaves generous room.
const MAX_ENTRY_KEY_LENGTH = 1024
const MAX_SESSION_VALUE_LENGTH = 8 * 1024 * 1024
const MAX_DISTRIBUTION_MESSAGE_LENGTH = 4096

const copy = (bytes: Uint8Array): Uint8Array => new Uint8Array(bytes)

/**
 * Save-boundary shape guard (HB-625): every key-material field must
 * be a Uint8Array. Anything else — a missing field, a base64 string,
 * a plain array — is rejected with the structured
 * `signal/invalid-record` error instead of dereferencing into a raw
 * TypeError or silently re-encoding a string's UTF-8 bytes as if
 * they were key material. Strings are REJECTED, not base64-decoded:
 * the same decision the auth-state adapter's identity save makes.
 * (This store's only other structured throw is a ConfigError for a
 * bad constructor option, which does not fit a record failure.)
 *
 * A zero-length array is rejected the same way (HB-717 addendum 1):
 * the auth-state adapter already refuses 0-byte key material at its
 * save boundary, and this store must not diverge — a stored 0-byte
 * TOFU pin makes every trust check for that peer fail (the pin's
 * length never matches a real 32-byte key), and a stored 0-byte
 * pre-key loads back as a key that can never work. No key-material
 * field this guard covers is ever legitimately empty.
 */
const reqBytes = (value: unknown, what: string, exactLength?: number, maxLength?: number): Uint8Array => {
	if (!(value instanceof Uint8Array)) {
		throw new SignalError('invalid-record', `${what} must be a byte array`, { what })
	}

	// HB-1004 addendum 66: measure the view intrinsically — a
	// shadowed byteLength claimed an exact length the view does
	// not have, poisoning the slot it overwrote.
	const byteLength = intrinsicByteLength(value)
	if (byteLength === 0) {
		throw new SignalError('invalid-record', `${what} must not be empty`, { what })
	}

	// HB-625 addendum 7: key material has exactly one legitimate
	// length per field (33-byte prefixed public keys, 32-byte
	// private/chain/message keys, 64-byte signatures). A 1-byte
	// record used to overwrite a healthy slot and only fail at
	// provider load, wedging the slot it replaced.
	if (exactLength !== undefined && byteLength !== exactLength) {
		throw new SignalError('invalid-record', `${what} must be exactly ${exactLength} bytes`, { what })
	}

	// HB-625 addendum 11: the one variable-length byte field (the
	// distribution snapshot) carries a ceiling, not just a floor.
	if (maxLength !== undefined && byteLength > maxLength) {
		throw new SignalError('invalid-record', `${what} must be at most ${maxLength} bytes`, { what })
	}

	return value
}

/**
 * HB-625 addendum 11: a save-boundary map key — session address,
 * peer identifier, sender-key state key — is capped like an
 * adapter store key, on top of the non-empty / whitespace-only
 * refusals (addenda 2/9; whitespace-only is trim().length === 0).
 * An over-cap key overwrote a healthy slot under an address no
 * adapter-backed load could ever name.
 */
// HB-625 addendum 13 / HB-1018 addendum 26: whitespace or a C0/DEL
// control ANYWHERE in the key (padded, internal, embedded) keys a
// ghost slot no real peer lookup can ever name — refuse it like the
// whitespace-only shape, in both stores.
const ENTRY_KEY_FORBIDDEN = /[\s\u0000-\u001f\u007f]/

const reqEntryKey = (value: unknown, what: string): string => {
	// HB-982 addendum 16: the length cap binds before trim/regex
	// scan the whole caller string.
	if (
		typeof value !== 'string' ||
		value.length > MAX_ENTRY_KEY_LENGTH ||
		value.trim().length === 0 ||
		ENTRY_KEY_FORBIDDEN.test(value)
	) {
		throw new SignalError(
			'invalid-record',
			`${what} must be a non-empty string of at most ${MAX_ENTRY_KEY_LENGTH} characters`
		)
	}

	return value
}

/**
 * Same guard for numeric ids (HB-625 addendum 1, extended by
 * addendum 2 to every id-bearing save): an id must be a non-negative
 * safe integer — the adapter's `reqId` domain. NaN, a fraction, or a
 * numeric string stored verbatim would only surface much later as a
 * misleading failure at load — or, for the pre-key high-water mark,
 * as a string-concatenated startId when the engine re-seeds and
 * mints (`ownPreKeyBundle` throws `signal/prekey-failed` for the
 * resulting keyId) — so the save boundary rejects it here. (The
 * engine's narrower 14-bit range is still enforced when the identity
 * is loaded for use.)
 */
// HB-625 addendum 10: the range is per field, mirroring the
// provider's load guards — a sender keyId past the u32 wire field,
// an iteration past MAX_KEY_ID, a pre-key id of 0, or a
// registrationId past the 14-bit domain used to be accepted here,
// overwrite a healthy slot, and then be refused on every provider
// load with no in-API recovery.
const reqId = (value: unknown, what: string, min = 0, max = Number.MAX_SAFE_INTEGER): number => {
	if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
		throw new SignalError('invalid-record', `${what} must be an integer in [${min}, ${max}], got ${String(value)}`)
	}

	return value
}

const reqRegistrationId = (value: unknown): number => reqId(value, 'a registration id', 0, 0x3fff)

/**
 * HB-625 addendum 10: a 33-byte public key without the 0x05 type
 * prefix is not a curve public key — the provider's load guard
 * (isPublicKey) refuses it every time, so the save boundary
 * refuses it first, like the exact-length rule above.
 */
const reqPublicKey = (value: unknown, what: string): Uint8Array => {
	const bytes = reqBytes(value, what, 33)
	if (bytes[0] !== 0x05) {
		throw new SignalError('invalid-record', `${what} must carry the 0x05 public-key prefix`, { what })
	}

	return bytes
}

const copyPreKey = (record: PreKeyRecord): PreKeyRecord => {
	// HB-1004 addendum 15: every field is read exactly once into a
	// local. Re-reading `record.keyPair` for the guard, the public
	// key and the private key let a changing getter store a
	// mismatched pair (public from one pair, private from another).
	const keyId: unknown = record && typeof record === 'object' ? record.keyId : undefined
	const keyPair: unknown = record && typeof record === 'object' ? record.keyPair : undefined
	if (!keyPair || typeof keyPair !== 'object') {
		throw new SignalError('invalid-record', 'a pre-key record needs a keyPair object')
	}
	const publicKey: unknown = (keyPair as { publicKey?: unknown }).publicKey
	const privateKey: unknown = (keyPair as { privateKey?: unknown }).privateKey

	return {
		keyId: reqId(keyId, 'pre-key id', 1, 0x7fffffff),
		keyPair: {
			publicKey: copy(reqPublicKey(publicKey, 'pre-key public key')),
			privateKey: copy(reqBytes(privateKey, 'pre-key private key', 32))
		}
	}
}

const copySignedPreKey = (record: SignedPreKeyRecord): SignedPreKeyRecord => {
	const signature: unknown = record && typeof record === 'object' ? record.signature : undefined
	return {
		...copyPreKey(record),
		signature: copy(reqBytes(signature, 'signed pre-key signature', 64))
	}
}

const copySenderKeyState = (state: SenderKeyState): SenderKeyState => {
	if (!state || typeof state !== 'object') {
		throw new SignalError('invalid-record', 'a sender-key state must be an object')
	}

	// HB-1004 addenda 19/39: every field is read exactly once into
	// a local and validated from that local. Checking
	// `state.skippedMessageKeys` with Array.isArray and then
	// re-reading it for the map let a changing getter throw a raw
	// TypeError; checking `signingPrivateKey !== undefined` and
	// then re-reading it stored bytes that were never the ones
	// checked (the same for distributionMessage).
	const keyId: unknown = state.keyId
	const iteration: unknown = state.iteration
	const chainKey: unknown = state.chainKey
	const signingPublicKey: unknown = state.signingPublicKey
	const signingPrivateKey: unknown = state.signingPrivateKey
	const distributionMessage: unknown = state.distributionMessage
	const skippedRaw: unknown = state.skippedMessageKeys
	if (!Array.isArray(skippedRaw)) {
		throw new SignalError('invalid-record', 'a sender-key state needs a skippedMessageKeys array')
	}
	// HB-982 addendum 12: the cap binds BEFORE the snapshot spread
	// materialises the whole caller array — a 20.000-entry list was
	// read element by element only to be refused whole.
	if (skippedRaw.length > MAX_SKIPPED_MESSAGE_KEYS) {
		throw new SignalError(
			'invalid-record',
			`a sender-key state holds at most ${MAX_SKIPPED_MESSAGE_KEYS} skipped message keys`
		)
	}

	// Snapshot the entries once: the copy below must describe the
	// same list the cap just measured.
	const skippedEntries: unknown[] = [...skippedRaw]
	const out: SenderKeyState = {
		keyId: reqId(keyId, 'sender-key id', 0, 0xffffffff),
		iteration: reqId(iteration, 'sender-key iteration', 0, 0x7fffffff),
		chainKey: copy(reqBytes(chainKey, 'sender-key chain key', 32)),
		signingPublicKey: copy(reqPublicKey(signingPublicKey, 'sender-key signing public key')),
		skippedMessageKeys: (() => {
			// HB-625 addendum 10: duplicate skipped iterations are
			// a replay hole the provider refuses at load (HB-936
			// addendum 1) — refuse them at save instead of
			// persisting a state no load will accept.
			const seen = new Set<number>()
			return skippedEntries.map((entry) => {
				if (!entry || typeof entry !== 'object') {
					throw new SignalError('invalid-record', 'a skipped message key entry must be an object')
				}
				const entryIteration: unknown = (entry as { iteration?: unknown }).iteration
				const entryMessageKey: unknown = (entry as { messageKey?: unknown }).messageKey
				const validIteration = reqId(entryIteration, 'skipped message-key iteration', 0, 0x7fffffff)
				if (seen.has(validIteration)) {
					throw new SignalError('invalid-record', 'skippedMessageKeys holds two entries for one iteration')
				}
				seen.add(validIteration)

				return {
					iteration: validIteration,
					messageKey: copy(reqBytes(entryMessageKey, 'skipped message key', 32))
				}
			})
		})()
	}
	if (signingPrivateKey !== undefined) {
		out.signingPrivateKey = copy(reqBytes(signingPrivateKey, 'sender-key signing private key', 32))
	}
	if (distributionMessage !== undefined) {
		out.distributionMessage = copy(
			reqBytes(distributionMessage, 'sender-key distribution message', undefined, MAX_DISTRIBUTION_MESSAGE_LENGTH)
		)
	}
	// HB-625 addendum 12: shape is not consistency — refuse a state
	// the provider would refuse on every load, before it can
	// overwrite a healthy slot.
	assertSenderKeyStateConsistent(out, (reason) => {
		throw new SignalError('invalid-record', `a sender-key state is inconsistent: ${reason}`)
	})
	return out
}

/**
 * Sets a map entry, evicting oldest entries while the cap is
 * exceeded, and returns the evicted keys. Victims are collected
 * first and the hook is notified only AFTER the eviction loop
 * completes (HB-759 site 2, mirroring BoundedMap and the
 * auth-state adapter): calling the hook from inside the loop let
 * a hook that writes an evicted entry back re-enter the loop
 * mid-flight and cascade through thousands of recursive
 * evictions, losing the entry that was just inserted.
 */
const setBounded = <K, V>(map: Map<K, V>, cap: number, key: K, value: V): K[] => {
	map.delete(key)
	map.set(key, value)
	const evicted: K[] = []
	while (map.size > cap) {
		const oldest = map.keys().next()
		if (oldest.done) break
		const evictedKey = oldest.value
		map.delete(evictedKey)
		evicted.push(evictedKey)
	}
	return evicted
}

/**
 * Which collection an eviction came from. The event carries the kind
 * and the key only — never the evicted value, which is key material
 * (a session blob, a pre-key pair) and must not leak into a log.
 */
export type SignalStoreEvictionKind = 'preKey' | 'signedPreKey' | 'session' | 'peerIdentity' | 'senderKey'

export interface SignalStoreEviction {
	kind: SignalStoreEvictionKind
	key: string | number
}

export interface InMemorySignalStoreOptions {
	/**
	 * Called once per capacity eviction, after the entry is removed.
	 * Silent eviction was the HELD run-1441 observation: a host that
	 * needs to know a session or pre-key is gone (to expect a fresh
	 * pre-key message / retry receipt) registers here instead of
	 * discovering the loss on a failed encrypt. A throwing hook is
	 * swallowed: eviction bookkeeping never breaks a save.
	 */
	onEvict?: (eviction: SignalStoreEviction) => void
}

export class InMemorySignalStore implements SignalStore {
	private readonly onEvict: ((eviction: SignalStoreEviction) => void) | undefined
	private readonly evictionCountsByKind = new Map<SignalStoreEvictionKind, number>()
	private identity: StoredIdentityKeyPair | undefined
	private registration: number | undefined
	private preKeyHighWater: number | undefined
	private readonly preKeys = new Map<number, PreKeyRecord>()
	private readonly signedPreKeys = new Map<number, SignedPreKeyRecord>()
	private readonly sessions = new Map<string, string>()
	private readonly peerIdentities = new Map<string, Uint8Array>()
	private readonly senderKeyStates = new Map<string, SenderKeyState>()
	private readonly retiredSenderKeyIds = new Map<string, number[]>()

	constructor(options: InMemorySignalStoreOptions = {}) {
		// HB-774: the default parameter only covers `undefined`; a
		// null (or otherwise non-object) options value would deref
		// into a raw TypeError below, before the onEvict guard runs.
		if (options === null || typeof options !== 'object') {
			throw new ConfigError('invalid-options', 'InMemorySignalStore options must be an object', {
				received: options === null ? 'null' : typeof options
			})
		}

		// HB-1004 addendum 15: read the hook exactly once — the
		// guard and the assignment must describe the same value, or
		// a changing getter silently drops the eviction hook.
		const onEvict: unknown = options.onEvict
		if (onEvict !== undefined && typeof onEvict !== 'function') {
			throw new ConfigError('invalid-eviction-hook', 'InMemorySignalStore onEvict must be a function', {
				received: typeof onEvict
			})
		}

		this.onEvict = onEvict as InMemorySignalStoreOptions['onEvict']
	}

	/**
	 * Capacity evictions so far, per collection kind. A read-only
	 * snapshot for hosts that poll instead of registering a hook.
	 */
	evictionCounts(): Record<SignalStoreEvictionKind, number> {
		return {
			preKey: this.evictionCountsByKind.get('preKey') ?? 0,
			signedPreKey: this.evictionCountsByKind.get('signedPreKey') ?? 0,
			session: this.evictionCountsByKind.get('session') ?? 0,
			peerIdentity: this.evictionCountsByKind.get('peerIdentity') ?? 0,
			senderKey: this.evictionCountsByKind.get('senderKey') ?? 0
		}
	}

	private notifyingEvictions = false
	// HB-759 addendum 2: sticky suppression, the BoundedMap /
	// auth-state adapter pattern. The during-delivery flag alone
	// cannot stop a hook that defers its rescue write (microtask /
	// async): the write lands after delivery returns and the flag
	// has cleared, so each rescue eviction was notified again and
	// the ping-pong ran without bound. Suppression therefore holds
	// after a delivered batch until a later save fits within its
	// cap, or a save whose key was not in the last delivered batch
	// (not a rescue hop) arrives.
	private evictionNoticeSuppressed = false
	private lastNotifiedEvictedKeys = new Set<string>()

	private noteEvictions(kind: SignalStoreEvictionKind, insertedKey: string | number, evicted: Array<string | number>): void {
		if (evicted.length > 0) {
			this.evictionCountsByKind.set(kind, (this.evictionCountsByKind.get(kind) ?? 0) + evicted.length)
		}
		if (evicted.length === 0) {
			// A save that fits breaks any rescue chain.
			this.evictionNoticeSuppressed = false
			return
		}
		if (this.evictionNoticeSuppressed && !this.lastNotifiedEvictedKeys.has(`${kind}:${String(insertedKey)}`)) {
			// Not a rescue hop: a rescue writes back exactly a
			// just-notified key, so this eviction is a fresh event
			// the hook must hear.
			this.evictionNoticeSuppressed = false
		}
		// Re-entrancy guard (HB-759 site 2): while a notification is
		// being delivered, evictions caused by the hook's own
		// re-entrant writes are counted but NOT notified — otherwise
		// a rescue/pin hook that writes an evicted entry back would
		// ping-pong evictions without bound.
		if (this.onEvict === undefined || this.notifyingEvictions || this.evictionNoticeSuppressed) {
			return
		}
		this.notifyingEvictions = true
		try {
			for (const key of evicted) {
				try {
					// HB-676 add. 22: an async hook's rejection must be
					// swallowed like its sync throw, not left unhandled.
					const returned: unknown = this.onEvict({ kind, key })
					// HB-676 addendum 36: assimilate the return value
					// through Promise.resolve instead of hunting for a
					// .catch — a thenable without catch, or a catch
					// that itself returns a rejected promise, escaped
					// the isolation as an unhandled rejection.
					void Promise.resolve(returned).then(
						() => undefined,
						() => undefined
					)
				} catch {
					// The count above already recorded the eviction; a
					// failing hook must not break the save in progress.
				}
			}
		} finally {
			this.notifyingEvictions = false
			this.evictionNoticeSuppressed = true
			this.lastNotifiedEvictedKeys = new Set(evicted.map((key) => `${kind}:${String(key)}`))
		}
	}

	async loadIdentity(): Promise<StoredIdentityKeyPair | undefined> {
		if (!this.identity) return undefined
		return { publicKey: copy(this.identity.publicKey), privateKey: copy(this.identity.privateKey) }
	}

	async saveIdentity(identity: StoredIdentityKeyPair): Promise<void> {
		// HB-625 addendum 1: guard before copying — `new Uint8Array(x)`
		// on a string silently yields a zero-length array, so an
		// unguarded copy would overwrite a valid stored identity with
		// empty bytes instead of failing.
		if (!identity || typeof identity !== 'object') {
			throw new SignalError('invalid-record', 'an identity key pair must be an object')
		}

		const publicKey: unknown = identity.publicKey
		const privateKey: unknown = identity.privateKey
		this.identity = {
			publicKey: copy(reqPublicKey(publicKey, 'identity public key')),
			privateKey: copy(reqBytes(privateKey, 'identity private key', 32))
		}
	}

	async loadRegistrationId(): Promise<number | undefined> {
		return this.registration
	}

	async saveRegistrationId(registrationId: number): Promise<void> {
		this.registration = reqRegistrationId(registrationId)
	}

	async loadPreKey(keyId: number): Promise<PreKeyRecord | undefined> {
		const record = this.preKeys.get(keyId)
		return record ? copyPreKey(record) : undefined
	}

	async savePreKey(record: PreKeyRecord): Promise<void> {
		// Validate/copy first: a malformed record must fail with the
		// structured error before anything dereferences its fields.
		const copied = copyPreKey(record)
		this.noteEvictions('preKey', copied.keyId, setBounded(this.preKeys, MAX_PRE_KEYS, copied.keyId, copied))
	}

	async removePreKey(keyId: number): Promise<void> {
		this.preKeys.delete(keyId)
	}

	async preKeyIds(): Promise<number[]> {
		return [...this.preKeys.keys()]
	}

	async loadSignedPreKey(keyId?: number): Promise<SignedPreKeyRecord | undefined> {
		if (keyId !== undefined) {
			const record = this.signedPreKeys.get(keyId)
			return record ? copySignedPreKey(record) : undefined
		}
		// "Current" is the record with the highest keyId, per the
		// SignalStore contract (HB-620/HB-624): ids are minted
		// monotonically, so the highest id is the latest generation,
		// and a deliberate re-save of an older id must not silently
		// un-rotate it. This matches the key/value adapter exactly.
		let newest: SignedPreKeyRecord | undefined
		for (const record of this.signedPreKeys.values()) {
			if (newest === undefined || record.keyId > newest.keyId) newest = record
		}
		return newest ? copySignedPreKey(newest) : undefined
	}

	async saveSignedPreKey(record: SignedPreKeyRecord): Promise<void> {
		const copied = copySignedPreKey(record)
		this.noteEvictions(
			'signedPreKey',
			copied.keyId,
			setBounded(this.signedPreKeys, MAX_SIGNED_PRE_KEYS, copied.keyId, copied)
		)
	}

	/** HB-864: enumerate the stored signed pre-key ids instead of probing. */
	async signedPreKeyIds(): Promise<number[]> {
		return [...this.signedPreKeys.keys()]
	}

	/** HB-890: enumerate the stored session addresses for a reseed sweep. */
	async sessionAddresses(): Promise<string[]> {
		return [...this.sessions.keys()]
	}

	/** HB-890: enumerate the pinned peer identifiers for a reseed sweep. */
	async peerIdentityIds(): Promise<string[]> {
		return [...this.peerIdentities.keys()]
	}

	async loadPreKeyHighWater(): Promise<number | undefined> {
		return this.preKeyHighWater
	}

	async savePreKeyHighWater(mark: number): Promise<void> {
		// HB-625 addendum 2: validate before comparing — a string
		// mark passes the `>` check against a number and is then
		// stored, so the engine later re-seeds from it and mints
		// with a string-concatenated startId.
		const value = reqId(mark, 'pre-key high-water mark', 0, 0x7fffffff)
		// Monotonic: a stale writer must never move the mark backwards.
		if (this.preKeyHighWater === undefined || value > this.preKeyHighWater) {
			this.preKeyHighWater = value
		}
	}

	async loadSession(address: string): Promise<string | undefined> {
		return this.sessions.get(address)
	}

	async removeSession(address: string): Promise<void> {
		this.sessions.delete(address)
	}

	async removePeerIdentity(identifier: string): Promise<void> {
		this.peerIdentities.delete(identifier)
	}

	async saveSession(address: string, serialized: string): Promise<void> {
		// HB-625 addendum 2: an empty address would key the session
		// under '' and never match a real peer address at load.
		// Addendum 9: whitespace-only addresses too. Addendum 11:
		// over-cap addresses too (reqEntryKey).
		const validAddress = reqEntryKey(address, 'a session address')

		// HB-625 addendum 1: a non-string record stored verbatim would
		// only fail later, inside the engine adapter's JSON.parse, as
		// a misleading corrupt-session error — reject it at the save
		// boundary instead, like the auth-state adapter does.
		// HB-625 addenda 5/6: an EMPTY or whitespace-only string
		// passes that typeof check
		// and poisons the slot in exactly the same way (JSON.parse('')
		// throws), overwriting a working session — reject it too.
		// HB-982 addendum 16: the value ceiling binds before trim
		// scans a multi-megabyte caller string whole.
		if (typeof serialized !== 'string' || serialized.length > MAX_SESSION_VALUE_LENGTH || serialized.trim().length === 0) {
			if (typeof serialized === 'string' && serialized.length > MAX_SESSION_VALUE_LENGTH) {
				throw new SignalError(
					'invalid-record',
					`a session record must be at most ${MAX_SESSION_VALUE_LENGTH} characters`
				)
			}

			throw new SignalError('invalid-record', 'a session record must be a non-empty serialized string')
		}

		this.noteEvictions('session', validAddress, setBounded(this.sessions, MAX_SESSIONS, validAddress, serialized))
	}

	async loadPeerIdentity(identifier: string): Promise<Uint8Array | undefined> {
		const key = this.peerIdentities.get(identifier)
		return key ? copy(key) : undefined
	}

	async savePeerIdentity(identifier: string, identityKey: Uint8Array): Promise<void> {
		// HB-625 addendum 2: an empty identifier would pin the key
		// under '' and never match a real peer at trust-check time.
		// Addendum 9: whitespace-only identifiers too. Addendum 11:
		// over-cap identifiers too (reqEntryKey).
		const validIdentifier = reqEntryKey(identifier, 'a peer identifier')

		// HB-625 addendum 1: same zero-length trap as saveIdentity —
		// a string key would be stored as a 0-byte pin and every trust
		// check for that peer would then fail without naming the cause.
		this.noteEvictions(
			'peerIdentity',
			validIdentifier,
			setBounded(
				this.peerIdentities,
				MAX_PEER_IDENTITIES,
				validIdentifier,
				copy(reqPublicKey(identityKey, 'peer identity key'))
			)
		)
	}

	async loadSenderKeyState(stateKey: string): Promise<SenderKeyState | undefined> {
		const state = this.senderKeyStates.get(stateKey)
		return state ? copySenderKeyState(state) : undefined
	}

	async saveSenderKeyState(stateKey: string, state: SenderKeyState): Promise<void> {
		// HB-625 addendum 9: whitespace-only state keys too.
		// Addendum 11: over-cap state keys too (reqEntryKey).
		// HB-625 addendum 4: the state key itself is a save-boundary
		// value too — a non-string or empty key would be stored
		// silently under a key no engine path can ever look up (the
		// auth-state adapter rejects the same shapes with
		// `auth-state/invalid-id`), so reject it here like every
		// other malformed save parameter.
		const validStateKey = reqEntryKey(stateKey, 'a sender-key state key')

		this.noteEvictions(
			'senderKey',
			validStateKey,
			setBounded(this.senderKeyStates, MAX_SENDER_KEY_STATES, validStateKey, copySenderKeyState(state))
		)
	}

	async loadRetiredSenderKeyIds(stateKey: string): Promise<number[] | undefined> {
		const ids = this.retiredSenderKeyIds.get(stateKey)
		return ids ? [...ids] : undefined
	}

	async saveRetiredSenderKeyIds(stateKey: string, keyIds: number[]): Promise<void> {
		// HB-625 addendum 9: whitespace-only state keys too.
		// Addendum 11: over-cap state keys too (reqEntryKey).
		const validStateKey = reqEntryKey(stateKey, 'a retired sender-key state key')

		if (!Array.isArray(keyIds)) {
			throw new SignalError('invalid-record', 'retired sender-key ids must be an array')
		}

		// HB-625 addendum 7: cap the list at the provider's bound —
		// an unbounded array used to overwrite a healthy slot whole.
		// HB-982 addendum 12: cap before the snapshot spread, like
		// the skipped-key list above.
		if (keyIds.length > MAX_RETIRED_SENDER_KEY_IDS) {
			throw new SignalError(
				'invalid-record',
				`retired sender-key ids hold at most ${MAX_RETIRED_SENDER_KEY_IDS} entries`
			)
		}
		const snapshot: unknown[] = [...keyIds]
		const copied = snapshot.map((id) => reqId(id, 'retired sender-key id', 0, 0xffffffff))
		// HB-788 add. 1: the eviction hook rides along, exactly as
		// saveSenderKeyState above — a retired-id eviction used to
		// be silent here (no count, no hook) while the auth-state
		// adapter counts the same collection's evictions.
		this.noteEvictions(
			'senderKey',
			validStateKey,
			setBounded(this.retiredSenderKeyIds, MAX_SENDER_KEY_STATES, validStateKey, copied)
		)
	}
}
