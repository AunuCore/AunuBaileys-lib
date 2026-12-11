// Pluggable persistence contract for the signal layer.
//
// The provider keeps no state of its own beyond an identity-bootstrap
// memo: identity material, pre-keys, 1:1 sessions, peer trust records
// and group sender-key states all live behind this interface, so a
// host can back the provider with memory, disk, or a database without
// the provider noticing. Session records are stored as an opaque
// serialized string produced by the engine — the store never needs to
// understand their contents.

import { engine } from './engine-api.js'

// HB-1004 addenda 66/69: an own-property `length`/`byteLength`
// shadow on a host-supplied Uint8Array lies about the view size —
// a 1-byte array claiming 33 passed exact-length guards, and
// Buffer.from then copied bytes from outside the view. The
// intrinsic TypedArray getter reads the real view length.
const typedArrayByteLength = Object.getOwnPropertyDescriptor(
	Object.getPrototypeOf(Uint8Array).prototype as object,
	'byteLength'
)?.get as ((this: Uint8Array) => number) | undefined

/** The view's real byte length, immune to own-property shadowing. */
export const intrinsicByteLength = (bytes: Uint8Array): number =>
	typedArrayByteLength ? typedArrayByteLength.call(bytes) : bytes.byteLength
import type { PreKeyRecord, SignedPreKeyRecord } from './provider.js'

export interface StoredIdentityKeyPair {
	publicKey: Uint8Array
	privateKey: Uint8Array
}

/**
 * One sender-key state for a group: either our own sending state for
 * the group (signingPrivateKey present) or a peer's state learned from
 * their distribution message. `iteration` is the chain position the
 * stored `chainKey` corresponds to; `skippedMessageKeys` holds message
 * keys for iterations that were jumped over, oldest first.
 */
export interface SenderKeyState {
	keyId: number
	iteration: number
	chainKey: Uint8Array
	signingPublicKey: Uint8Array
	signingPrivateKey?: Uint8Array
	skippedMessageKeys: Array<{ iteration: number; messageKey: Uint8Array }>
	/**
	 * The distribution message for this chain as first created
	 * (iteration 0, original chain key), present on our own sending
	 * states. A chain's distribution is immutable: re-encoding it
	 * from the advanced state would hand a late recipient a chain
	 * that starts past the messages they missed, so re-sends use
	 * this snapshot, never a fresh encoding.
	 */
	distributionMessage?: Uint8Array
}

/**
 * Copy semantics: a store MAY return live references to its stored
 * objects — only the bundled in-memory store copies on the way in
 * and out. Callers must therefore treat every loaded value as
 * read-only and copy it before mutating; the provider does exactly
 * that for sender-key states, whose load-modify-save cycles would
 * otherwise leak chain advances and skipped-key consumption into a
 * live-reference store when an operation fails before its save
 * (HB-559). Symmetrically, a store that keeps a saved object by
 * reference must expect its owner to keep treating its own copy as
 * authoritative until the next save.
 */
export interface SignalStore {
	loadIdentity(): Promise<StoredIdentityKeyPair | undefined>
	saveIdentity(identity: StoredIdentityKeyPair): Promise<void>
	loadRegistrationId(): Promise<number | undefined>
	saveRegistrationId(registrationId: number): Promise<void>
	loadPreKey(keyId: number): Promise<PreKeyRecord | undefined>
	savePreKey(record: PreKeyRecord): Promise<void>
	removePreKey(keyId: number): Promise<void>
	/** Ids of every one-time pre-key currently stored, in storage order. */
	preKeyIds(): Promise<number[]>
	/**
	 * With no keyId, returns the "current" signed pre-key, defined as
	 * the stored record with the HIGHEST keyId (HB-620/HB-624). Signed
	 * pre-key ids are minted monotonically, so the highest id is the
	 * latest generation; a deliberate re-save of an older id must not
	 * silently un-rotate the current key. Every implementation uses
	 * this one definition — which signed pre-key gets published must
	 * not depend on which backend a host picked.
	 */
	loadSignedPreKey(keyId?: number): Promise<SignedPreKeyRecord | undefined>
	saveSignedPreKey(record: SignedPreKeyRecord): Promise<void>
	/**
	 * Optional enumeration surface (HB-864): ids of every signed
	 * pre-key currently stored, in storage order. A reseed must
	 * re-mint each superseded signed pre-key under the new
	 * identity; without an enumeration the provider can only find
	 * them by probing every id from 1 to the current one — one
	 * store read per id in the whole id space ever used, however
	 * sparse the stored set actually is. A store that omits this
	 * keeps the probing fallback.
	 */
	signedPreKeyIds?(): Promise<number[]>
	loadSession(address: string): Promise<string | undefined>
	saveSession(address: string, serialized: string): Promise<void>
	/**
	 * Optional enumeration surface (HB-890): addresses of every
	 * stored 1:1 session record, in storage order. A reseed to a
	 * DIFFERENT identity invalidates every established session —
	 * the ratchet's MAC binds both parties' identity keys, so the
	 * records can never decrypt again — and the provider drops
	 * them through `removeSession` so the next message rebuilds
	 * from a fresh bundle instead of failing against a corpse.
	 * Only meaningful together with `removeSession`; a store that
	 * omits either keeps its sessions across a reseed.
	 */
	sessionAddresses?(): Promise<string[]>
	/**
	 * Optional enumeration surface (HB-890): canonical identifiers
	 * of every pinned peer identity, in storage order. The pins
	 * are keyed to the identity the reseed replaced, so they are
	 * dropped together with the sessions (see `sessionAddresses`);
	 * only meaningful together with `removePeerIdentity`.
	 */
	peerIdentityIds?(): Promise<string[]>
	loadPeerIdentity(identifier: string): Promise<Uint8Array | undefined>
	savePeerIdentity(identifier: string, identityKey: Uint8Array): Promise<void>
	/**
	 * Optional removal surface (HB-570): deletes the stored 1:1
	 * session record for `address` (the canonical `name.device`
	 * form). A store that omits this cannot support the provider's
	 * `resetPeer` recovery operation, which then fails loudly with
	 * `signal/reset-unsupported` instead of pretending to recover.
	 */
	removeSession?(address: string): Promise<void>
	/**
	 * Optional removal surface (HB-570): deletes the pinned peer
	 * identity (TOFU record) for the canonical identifier. Same
	 * support rule as `removeSession`.
	 */
	removePeerIdentity?(identifier: string): Promise<void>
	/**
	 * Optional durable slot for the one-time pre-key high-water mark
	 * (HB-528 facet 3): the highest one-time pre-key id ever minted
	 * against this store. The engine deletes a one-time pre-key when
	 * it is consumed, so the mark cannot be reconstructed from the
	 * stored ids — a store that persists it lets a restarted provider
	 * continue past every previously published id instead of
	 * re-minting a consumed one with different material. A store that
	 * omits this slot gets the in-memory mark only, which does not
	 * survive a provider restart. Saves are monotonic: a lower value
	 * never moves the stored mark backwards.
	 */
	loadPreKeyHighWater?(): Promise<number | undefined>
	savePreKeyHighWater?(mark: number): Promise<void>
	/**
	 * Optional durable slot for retired group sender-key ids
	 * (HB-695 addendum 2): the key ids a (group, sender) chain has
	 * already rotated away from, keyed by the provider's sender-key
	 * state key. The provider rejects a later distribution carrying
	 * a retired id as a stale backlog copy; keeping that list only
	 * in provider memory means a restart forgets it, accepts the
	 * stale chain, and then retires the LIVE id in its place — a
	 * self-sealing wedge. A store that persists this slot keeps the
	 * protection across provider restarts; a store that omits it
	 * gets the in-memory list only. The provider bounds the list to
	 * the last few ids per state key before saving.
	 */
	loadRetiredSenderKeyIds?(stateKey: string): Promise<number[] | undefined>
	saveRetiredSenderKeyIds?(stateKey: string, keyIds: number[]): Promise<void>
	loadSenderKeyState(stateKey: string): Promise<SenderKeyState | undefined>
	saveSenderKeyState(stateKey: string, state: SenderKeyState): Promise<void>
}

/**
 * Save-boundary consistency guard for sender-key states (HB-625
 * addendum 12), shared by both bundled SignalStore implementations.
 * Shape guards alone let a host save a state the provider then
 * refuses on every load (`signal/corrupt-sender-key-state`): a
 * skipped entry at or ahead of the chain iteration (a replay hole),
 * a distribution snapshot that is garbage, belongs to another
 * chain, leads this state, or is not its ancestor within one
 * chain-jump budget, and a signing private key that is not the
 * pair of the signing public key. This mirrors the provider's load
 * guard exactly, so a state accepted here is a state a load will
 * accept. Callers shape-validate first (exact lengths, ranges,
 * duplicate skipped iterations, the distribution size cap); this
 * guard assumes those shapes and reports through the caller's own
 * structured error via `fail`.
 */
export const assertSenderKeyStateConsistent = (
	state: SenderKeyState,
	fail: (reason: string) => never
): void => {
	for (const entry of state.skippedMessageKeys) {
		if (entry.iteration >= state.iteration) {
			fail('a skipped message key entry is not behind the chain iteration')
		}
	}

	const distribution = state.distributionMessage
	if (distribution !== undefined) {
		let parsed: unknown
		try {
			parsed = JSON.parse(new TextDecoder().decode(distribution))
		} catch {
			fail('distributionMessage is not a valid distribution envelope')
		}

		const record = parsed as Record<string, unknown> | null
		if (!record || typeof record !== 'object' || Array.isArray(record) || record['v'] !== 1) {
			fail('distributionMessage is not a valid distribution envelope')
		}

		const snapshot = record as Record<string, unknown>
		const snapshotKeyId = snapshot['keyId']
		const snapshotIteration = snapshot['iteration']
		if (
			typeof snapshotKeyId !== 'number' ||
			!Number.isInteger(snapshotKeyId) ||
			snapshotKeyId < 0 ||
			snapshotKeyId > 0xffffffff ||
			typeof snapshotIteration !== 'number' ||
			!Number.isInteger(snapshotIteration) ||
			snapshotIteration < 0 ||
			snapshotIteration > 0x7ffffffe
		) {
			fail('distributionMessage is not a valid distribution envelope')
		}

		const decodeField = (value: unknown, exactLength: number, publicKey: boolean): Uint8Array => {
			if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0) {
				fail('distributionMessage is not a valid distribution envelope')
			}

			const bytes = new Uint8Array(Buffer.from(value as string, 'base64'))
			if (bytes.byteLength !== exactLength || (publicKey && bytes[0] !== 0x05)) {
				fail('distributionMessage is not a valid distribution envelope')
			}

			return bytes
		}
		const snapshotChainKey = decodeField(snapshot['chainKey'], 32, false)
		const snapshotSigningKey = decodeField(snapshot['signingPublicKey'], 33, true)
		if (
			snapshotKeyId !== state.keyId ||
			!snapshotSigningKey.every((byte, index) => byte === state.signingPublicKey[index])
		) {
			fail('distributionMessage does not belong to this sender-key state')
		}

		if ((snapshotIteration as number) > state.iteration) {
			fail('distributionMessage iteration is ahead of this sender-key state')
		}

		// Ancestry within one chain-jump budget (the provider's
		// MAX_CHAIN_JUMP), the same recorded residue past it: a
		// larger lag is accepted unverified rather than letting a
		// stored iteration turn the guard into the resource sink.
		const lag = state.iteration - (snapshotIteration as number)
		if (lag <= 1_000) {
			let stepped: Uint8Array = snapshotChainKey
			for (let step = 0; step < lag; step += 1) {
				stepped = engine.crypto.calculateMAC(Buffer.from(stepped), Buffer.from([0x02]))
			}

			if (!stepped.every((byte, index) => byte === state.chainKey[index])) {
				fail('distributionMessage chainKey is not an ancestor of this sender-key state')
			}
		}
	}

	if (state.signingPrivateKey !== undefined) {
		let pairWhole = false
		try {
			const probe = new TextEncoder().encode('sender-key signing pair probe')
			const signature = engine.curve.calculateSignature(Buffer.from(state.signingPrivateKey), Buffer.from(probe))
			pairWhole = engine.curve.verifySignature(
				Buffer.from(state.signingPublicKey),
				Buffer.from(probe),
				Buffer.from(signature)
			)
		} catch {
			pairWhole = false
		}

		if (!pairWhole) {
			fail('signingPrivateKey is not the pair of signingPublicKey')
		}
	}
}
