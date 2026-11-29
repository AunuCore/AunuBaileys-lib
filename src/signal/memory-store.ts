// Default in-memory SignalStore.
//
// Every collection is bounded (design invariant A): when a cap is hit
// the oldest entry is evicted. Key material is copied on the way in
// and out so callers can never mutate stored bytes by aliasing.

import { ConfigError } from '../kernel/errors.js'
import type { PreKeyRecord, SignedPreKeyRecord } from './provider.js'
import type { SenderKeyState, SignalStore, StoredIdentityKeyPair } from './signal-store.js'

const MAX_PRE_KEYS = 10_000
const MAX_SIGNED_PRE_KEYS = 1_000
// Session-map budget: spec/resource-budget.md Bagian 4 sets 2.000
// entries per client session.
const MAX_SESSIONS = 2_000
const MAX_PEER_IDENTITIES = 10_000
const MAX_SENDER_KEY_STATES = 1_000

const copy = (bytes: Uint8Array): Uint8Array => new Uint8Array(bytes)

const copyPreKey = (record: PreKeyRecord): PreKeyRecord => ({
	keyId: record.keyId,
	keyPair: { publicKey: copy(record.keyPair.publicKey), privateKey: copy(record.keyPair.privateKey) }
})

const copySignedPreKey = (record: SignedPreKeyRecord): SignedPreKeyRecord => ({
	...copyPreKey(record),
	signature: copy(record.signature)
})

const copySenderKeyState = (state: SenderKeyState): SenderKeyState => {
	const out: SenderKeyState = {
		keyId: state.keyId,
		iteration: state.iteration,
		chainKey: copy(state.chainKey),
		signingPublicKey: copy(state.signingPublicKey),
		skippedMessageKeys: state.skippedMessageKeys.map((entry) => ({
			iteration: entry.iteration,
			messageKey: copy(entry.messageKey)
		}))
	}
	if (state.signingPrivateKey) {
		out.signingPrivateKey = copy(state.signingPrivateKey)
	}
	if (state.distributionMessage) {
		out.distributionMessage = copy(state.distributionMessage)
	}
	return out
}

/** Sets a map entry, evicting oldest entries while the cap is exceeded. */
const setBounded = <K, V>(map: Map<K, V>, cap: number, key: K, value: V, onEvict?: (key: K) => void): void => {
	map.delete(key)
	map.set(key, value)
	while (map.size > cap) {
		const oldest = map.keys().next()
		if (oldest.done) break
		const evictedKey = oldest.value
		map.delete(evictedKey)
		if (onEvict !== undefined) {
			try {
				onEvict(evictedKey)
			} catch {
				// Eviction already happened; a failing hook must not
				// break the save or leave the map over its cap.
			}
		}
	}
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
	private readonly preKeys = new Map<number, PreKeyRecord>()
	private readonly signedPreKeys = new Map<number, SignedPreKeyRecord>()
	private readonly sessions = new Map<string, string>()
	private readonly peerIdentities = new Map<string, Uint8Array>()
	private readonly senderKeyStates = new Map<string, SenderKeyState>()

	constructor(options: InMemorySignalStoreOptions = {}) {
		if (options.onEvict !== undefined && typeof options.onEvict !== 'function') {
			throw new ConfigError('invalid-eviction-hook', 'InMemorySignalStore onEvict must be a function', {
				received: typeof options.onEvict
			})
		}

		this.onEvict = options.onEvict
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

	private noteEviction(kind: SignalStoreEvictionKind, key: string | number): void {
		this.evictionCountsByKind.set(kind, (this.evictionCountsByKind.get(kind) ?? 0) + 1)
		if (this.onEvict !== undefined) {
			try {
				this.onEvict({ kind, key })
			} catch {
				// The count above already recorded the eviction; a
				// failing hook must not break the save in progress.
			}
		}
	}

	async loadIdentity(): Promise<StoredIdentityKeyPair | undefined> {
		if (!this.identity) return undefined
		return { publicKey: copy(this.identity.publicKey), privateKey: copy(this.identity.privateKey) }
	}

	async saveIdentity(identity: StoredIdentityKeyPair): Promise<void> {
		this.identity = { publicKey: copy(identity.publicKey), privateKey: copy(identity.privateKey) }
	}

	async loadRegistrationId(): Promise<number | undefined> {
		return this.registration
	}

	async saveRegistrationId(registrationId: number): Promise<void> {
		this.registration = registrationId
	}

	async loadPreKey(keyId: number): Promise<PreKeyRecord | undefined> {
		const record = this.preKeys.get(keyId)
		return record ? copyPreKey(record) : undefined
	}

	async savePreKey(record: PreKeyRecord): Promise<void> {
		setBounded(this.preKeys, MAX_PRE_KEYS, record.keyId, copyPreKey(record), (key) => this.noteEviction('preKey', key))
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
		// Map preserves insertion order: the last value is the newest.
		let newest: SignedPreKeyRecord | undefined
		for (const record of this.signedPreKeys.values()) newest = record
		return newest ? copySignedPreKey(newest) : undefined
	}

	async saveSignedPreKey(record: SignedPreKeyRecord): Promise<void> {
		setBounded(this.signedPreKeys, MAX_SIGNED_PRE_KEYS, record.keyId, copySignedPreKey(record), (key) =>
			this.noteEviction('signedPreKey', key)
		)
	}

	async loadSession(address: string): Promise<string | undefined> {
		return this.sessions.get(address)
	}

	async saveSession(address: string, serialized: string): Promise<void> {
		setBounded(this.sessions, MAX_SESSIONS, address, serialized, (key) => this.noteEviction('session', key))
	}

	async loadPeerIdentity(identifier: string): Promise<Uint8Array | undefined> {
		const key = this.peerIdentities.get(identifier)
		return key ? copy(key) : undefined
	}

	async savePeerIdentity(identifier: string, identityKey: Uint8Array): Promise<void> {
		setBounded(this.peerIdentities, MAX_PEER_IDENTITIES, identifier, copy(identityKey), (key) =>
			this.noteEviction('peerIdentity', key)
		)
	}

	async loadSenderKeyState(stateKey: string): Promise<SenderKeyState | undefined> {
		const state = this.senderKeyStates.get(stateKey)
		return state ? copySenderKeyState(state) : undefined
	}

	async saveSenderKeyState(stateKey: string, state: SenderKeyState): Promise<void> {
		setBounded(this.senderKeyStates, MAX_SENDER_KEY_STATES, stateKey, copySenderKeyState(state), (key) =>
			this.noteEviction('senderKey', key)
		)
	}
}
