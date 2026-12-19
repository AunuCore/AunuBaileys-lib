// L3 Signal boundary.
//
// The end-to-end encryption engine lives behind this contract so it can
// be connected — and later replaced — without touching the session or
// messaging layers. This phase ships the contract plus an explicit
// unconnected implementation: every operation fails with a structured
// SignalError. It never silently pretends to encrypt or decrypt.

import { SignalError } from '../kernel/errors.js'

export interface PreKeyRecord {
	keyId: number
	keyPair: { publicKey: Uint8Array; privateKey: Uint8Array }
}

export interface SignedPreKeyRecord extends PreKeyRecord {
	signature: Uint8Array
}

export interface PeerPreKeyBundle {
	registrationId: number
	identityKey: Uint8Array
	signedPreKey: { keyId: number; publicKey: Uint8Array; signature: Uint8Array }
	oneTimePreKey?: { keyId: number; publicKey: Uint8Array }
}

export type CiphertextKind = 'pkmsg' | 'msg' | 'skmsg'

/**
 * Our own publishable pre-key bundle material: the current signed
 * pre-key plus a fresh batch of one-time pre-keys. `signedPreKeyChanged`
 * tells the caller whether the signed pre-key was rotated by this call,
 * so it knows the bundle must be re-published even if it was before.
 */
export interface OwnPreKeyBundle {
	signedPreKey: SignedPreKeyRecord
	preKeys: PreKeyRecord[]
	signedPreKeyChanged: boolean
}

/**
 * The recorded holders of one group's own sender-key chain
 * (HB-1044 addendum 1): the session peer ids a distribution of
 * the chain named by `keyId` was delivered to, plus the
 * previous chain's holders still owed the current one
 * (`previousHolders`, the HB-541 retry-answerability set).
 * The messaging layer compares this snapshot against a send's
 * member list to detect departures; persisting it through the
 * provider keeps that detection alive across restarts, where
 * a service-memory-only record silently reset the baseline
 * and a member who left while offline kept decrypting.
 *
 * `holderAccounts` (HB-1044 addendum 14) is the departure
 * baseline at account granularity: the bare account names of
 * every holder of the chain. The per-device `holders` list is
 * pruned to its cap under companion churn, and an account
 * whose every device form was pruned used to vanish from the
 * baseline — its later departure went undetected and it kept
 * decrypting under the unrotated chain. The account baseline
 * is never pruned by the device-form cap; a departed account
 * rotates the chain and the baseline is rebuilt.
 */
export interface GroupSenderKeyHolders {
	keyId: number
	holders: string[]
	previousHolders?: string[]
	holderAccounts?: string[]
}

/**
 * The complete provider contract: identity, sessions, pre-keys, 1:1
 * ratchet traffic, and group sender-key traffic.
 */
export interface SignalProvider {
	readonly kind: string
	identityKeyPair(): Promise<{ publicKey: Uint8Array; privateKey: Uint8Array }>
	registrationId(): Promise<number>
	/**
	 * Mint one-time pre-keys with explicit ids. Ids already handed
	 * out through this method or a published bundle must not be
	 * re-minted while their private keys are still stored — a peer
	 * may hold a bundle pointing at them — so an overlapping range
	 * fails with `signal/invalid-argument`; callers replenishing
	 * should start above the highest id they have issued.
	 */
	generatePreKeys(startId: number, count: number): Promise<PreKeyRecord[]>
	/**
	 * Mint the signed pre-key with the given id — or, if a record
	 * with that id already exists, return it unchanged. Ids are
	 * never re-minted (HB-668): a peer may hold a bundle pointing at
	 * the stored private key, and overwriting it would strand that
	 * bundle. Rotate by minting a fresh id, directly or through
	 * `ownPreKeyBundle({ rotateSignedPreKey: true })`.
	 */
	generateSignedPreKey(keyId: number): Promise<SignedPreKeyRecord>
	ownPreKeyBundle(options: {
		oneTimeCount: number
		rotateSignedPreKey?: boolean
		/**
		 * Recovery-receipt bundles only (HB-980): the caller hands
		 * the bundle to ONE peer as a session-recovery answer, so
		 * while the previously handed-out one-time key is still
		 * stored unconsumed the provider re-offers it instead of
		 * minting — an unauthenticated stream of load-phase
		 * failures must not churn published key material away.
		 * Publication bundles must NEVER set this: two bundles
		 * that can both reach peers must carry different one-time
		 * key ids (HB-528 addendum), or the second session built
		 * on the shared key fails once the first consumes it.
		 */
		reuseUnconsumedOneTimeKey?: boolean
		/**
		 * The recovering peer the flagged bundle is for (HB-980
		 * addendum 1). Reuse is bound to this peer: the still-
		 * unconsumed key is re-offered only to the peer it was
		 * first handed to, and a different peer mints its own —
		 * an unbound re-offer handed one key to two peers, and
		 * the second peer's session failed once the first
		 * consumed it. Recovery-receipt callers MUST name the
		 * peer; omitting it shares one anonymous slot.
		 */
		reusePeerId?: string
	}): Promise<OwnPreKeyBundle>
	processPeerBundle(peerId: string, bundle: PeerPreKeyBundle): Promise<void>
	/**
	 * Explicit recovery for a peer whose identity legitimately
	 * changed (for example after a reinstall) — HB-570. The TOFU pin
	 * is fail-closed (HB-410): a different identity key for a known
	 * peer is rejected, and this method is the ONLY way past that
	 * rejection. It is an explicit host action, never automatic.
	 *
	 * Semantics: removes exactly (a) the stored 1:1 session record
	 * for the peer's canonical address and (b) the peer's pinned
	 * identity record, including any not-yet-committed pin staged by
	 * an in-flight operation. It preserves everything else: our own
	 * identity and registration id, all pre-keys and signed
	 * pre-keys, every group sender-key state (including this peer's
	 * — group membership is a separate trust surface and must be
	 * re-established by a fresh distribution if the host wants it
	 * gone), and all other peers' sessions and pins. Resetting an
	 * unknown peer is an idempotent no-op. After a reset, the next
	 * bundle or pre-key message from the peer runs trust-on-first-use
	 * again and pins the new identity on success. Stores that do not
	 * implement the removal surface make this fail with
	 * `signal/reset-unsupported`.
	 */
	resetPeer(peerId: string): Promise<void>
	/**
	 * Read-only introspection of the stored 1:1 session for a peer
	 * (HB-614 addendum 12 / HB-905): the registration id the stored
	 * session was established under and the session's base key (the
	 * record's own key, base64) — the two facts the retry-receipt
	 * recovery checks compare against what a receipt carries and
	 * against earlier snapshots. Answers undefined when no session
	 * is stored, when the record cannot be read, or when its shape
	 * carries neither fact; it never throws for a missing or
	 * malformed record and never mutates state.
	 */
	peerSessionInfo(peerId: string): Promise<{ registrationId: number; baseKey: string } | undefined>
	/**
	 * Stored message-secret retention (HB-795 addendum 93):
	 * remember the 32-byte secret a stamped message carried,
	 * read it back for edit/revoke handling, and purge every
	 * secret of a chat the host cleared or deleted — without
	 * the purge the records outlive the chat on disk. All
	 * three are optional surface: a provider without a
	 * secret-retaining store omits them, and the purge then
	 * has nothing to remove.
	 */
	rememberMessageSecret?(chatId: string, messageId: string, secret: Uint8Array, expiresAtMs?: number): Promise<void>
	loadMessageSecret?(chatId: string, messageId: string): Promise<Uint8Array | undefined>
	/** Forget one retained secret (HB-795 addendum 91): a revoked message's secret dies with it. A provider retaining nothing resolves as a no-op. */
	forgetMessageSecret?(chatId: string, messageId: string): Promise<void>
	/** Remove every retained secret of one chat; answers how many records were removed. */
	purgeMessageSecretsForChat?(chatId: string): Promise<number>
	encryptForPeer(peerId: string, plaintext: Uint8Array): Promise<{ kind: CiphertextKind; body: Uint8Array }>
	decryptFromPeer(peerId: string, kind: CiphertextKind, body: Uint8Array): Promise<Uint8Array>
	/**
	 * Return our own sender key for a group, minting it on first
	 * use. The distribution message always encodes the chain at
	 * its CURRENT iteration (HB-1044): a member handed it can
	 * decrypt from that iteration onward and cannot derive the
	 * message keys of earlier iterations, so pre-join history
	 * stays closed to late joiners. (The creation-time
	 * iteration-0 snapshot this used to hand back derived every
	 * earlier message key.)
	 */
	createGroupSession(groupId: string): Promise<{ distributionMessage: Uint8Array; keyId: number }>
	/**
	 * Replace our own sender key for a group with a fresh chain
	 * (HB-1044): a new key id, chain key and signing key,
	 * returned with the new chain's distribution message. The
	 * replaced key id is retired, so a delayed copy of its
	 * distribution can never resurrect the abandoned chain;
	 * receivers retire it the same way when the rotation
	 * distribution reaches them. Receiver states for other
	 * senders are untouched. Rotating a group with no own
	 * sender key yet mints one, exactly like
	 * `createGroupSession`. The caller must hand the returned
	 * distribution to every member that should keep reading the
	 * group — a member that never receives it keeps only the
	 * abandoned chain and cannot decrypt anything encrypted
	 * after the rotation. That is the point: rotation is how a
	 * departed member loses access to future group traffic.
	 */
	rotateGroupSession(groupId: string): Promise<{ distributionMessage: Uint8Array; keyId: number }>
	/**
	 * Optional holder-snapshot surface (HB-1044 addendum 1):
	 * load and save the recorded holders of our own sender-key
	 * chain for a group, so departure detection survives a
	 * restart. Answers undefined when no snapshot is recorded.
	 * A provider that omits the surface keeps departure
	 * detection in messaging-layer memory only, exactly the
	 * pre-addendum behaviour. The snapshot is bookkeeping, not
	 * key material: saving replaces the group's whole record.
	 */
	loadGroupSenderKeyHolders?(groupId: string): Promise<GroupSenderKeyHolders | undefined>
	saveGroupSenderKeyHolders?(groupId: string, holders: GroupSenderKeyHolders): Promise<void>
	processGroupDistribution(groupId: string, senderId: string, distributionMessage: Uint8Array): Promise<void>
	encryptForGroup(groupId: string, plaintext: Uint8Array): Promise<Uint8Array>
	decryptFromGroup(groupId: string, senderId: string, body: Uint8Array): Promise<Uint8Array>
}

/**
 * Placeholder used until a real engine is connected. Every method throws
 * SignalError with code `signal/not-connected` — a loud, structured
 * failure, by design (AGENTS.md forbids silent stubs).
 */
export class UnconnectedSignalProvider implements SignalProvider {
	readonly kind = 'unconnected'

	private fail(operation: string): never {
		throw new SignalError(
			'not-connected',
			`Signal provider is not connected yet — operation "${operation}" cannot run in this phase; connect an engine behind the SignalProvider interface first`,
			{ operation }
		)
	}

	async identityKeyPair(): Promise<{ publicKey: Uint8Array; privateKey: Uint8Array }> {
		return this.fail('identityKeyPair')
	}

	async registrationId(): Promise<number> {
		return this.fail('registrationId')
	}

	async generatePreKeys(): Promise<PreKeyRecord[]> {
		return this.fail('generatePreKeys')
	}

	async generateSignedPreKey(): Promise<SignedPreKeyRecord> {
		return this.fail('generateSignedPreKey')
	}

	async ownPreKeyBundle(): Promise<OwnPreKeyBundle> {
		return this.fail('ownPreKeyBundle')
	}

	async processPeerBundle(): Promise<void> {
		return this.fail('processPeerBundle')
	}

	async resetPeer(): Promise<void> {
		return this.fail('resetPeer')
	}

	async peerSessionInfo(): Promise<{ registrationId: number; baseKey: string } | undefined> {
		return this.fail('peerSessionInfo')
	}

	async encryptForPeer(): Promise<{ kind: CiphertextKind; body: Uint8Array }> {
		return this.fail('encryptForPeer')
	}

	async decryptFromPeer(): Promise<Uint8Array> {
		return this.fail('decryptFromPeer')
	}

	async createGroupSession(): Promise<{ distributionMessage: Uint8Array; keyId: number }> {
		return this.fail('createGroupSession')
	}

	async rotateGroupSession(): Promise<{ distributionMessage: Uint8Array; keyId: number }> {
		return this.fail('rotateGroupSession')
	}

	async loadGroupSenderKeyHolders(): Promise<GroupSenderKeyHolders | undefined> {
		return this.fail('loadGroupSenderKeyHolders')
	}

	async saveGroupSenderKeyHolders(): Promise<void> {
		return this.fail('saveGroupSenderKeyHolders')
	}

	async processGroupDistribution(): Promise<void> {
		return this.fail('processGroupDistribution')
	}

	async encryptForGroup(): Promise<Uint8Array> {
		return this.fail('encryptForGroup')
	}

	async decryptFromGroup(): Promise<Uint8Array> {
		return this.fail('decryptFromGroup')
	}
}
