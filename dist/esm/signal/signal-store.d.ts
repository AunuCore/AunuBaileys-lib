/**
 * The view's real byte length, immune to own-property shadowing.
 * HB-1004 addendum 146: the intrinsic getter throws a raw
 * TypeError on a Proxy-wrapped view (incompatible receiver);
 * that is malformed key material, refused structurally.
 */
export declare const intrinsicByteLength: (bytes: Uint8Array) => number;
import type { GroupSenderKeyHolders, PreKeyRecord, SignedPreKeyRecord } from './provider.js';
export declare const isLowOrderCurvePoint: (uCoordinate: Uint8Array) => boolean;
/**
 * HB-609 addendum 91: a Curve25519 u-coordinate is canonical
 * only below the field prime p = 2^255 - 19. The engine's
 * field arithmetic reduces modulo p (and masks bit 255), so
 * a non-canonical spelling (bit 255 set, or u in [p, 2^255))
 * is the SAME point to DH/verify but a different byte string
 * to every bytewise consumer — the TOFU pin, the distribution
 * signing-key compare, the chain map keys. A genuine key
 * pair's u is always canonical, so the shared predicate
 * refuses the alias spellings at every boundary at once.
 * The comparison runs on the little-endian bytes against
 * p's own little-endian spelling (0xed, then 0xff..0xff,
 * top byte 0x7f), most significant byte first.
 */
export declare const isCanonicalCurvePoint: (uCoordinate: Uint8Array) => boolean;
/**
 * HB-974 addendum 68: symmetric key material filled with one
 * corruption byte derives every message key from public
 * constants, exactly like the all-zero material addendum 57
 * refuses. The two fills corruption actually produces are
 * 0x00 (zero-filled memory, file holes) and 0xff (erased
 * flash); both are publicly derivable, so every boundary
 * that refused all-zero material refuses these fills too.
 */
export declare const isZeroOrErasedFillBytes: (bytes: Uint8Array) => boolean;
/**
 * HB-974 addendum 67: a private key whose X25519 clamp lands
 * on the publicly known scalar 2^254 — the all-zero key and
 * its clamp twins (low three bits of byte 0 and every bit
 * but 254 clear) — derives a public key anyone can compute,
 * so its pair proof proves nothing: anyone can sign as this
 * identity, forge group messages, or derive its DH secrets.
 * Zero-filled store corruption must read as corruption, not
 * as a publicly derivable identity.
 *
 * HB-974 addendum 72: the same holds for a uniform-fill
 * private key (one corruption byte repeated 32 times) —
 * its clamped scalar is just as public, and the pair
 * proof passed because the stored public key was the
 * fill's own derivation. The verdict is the kernel's one
 * publicly-derivable predicate, shared with the creds
 * boundary (addendum 70) so every boundary refuses the
 * same family.
 */
export declare const isPubliclyDerivablePrivateKey: (privateKey: Uint8Array) => boolean;
export interface StoredIdentityKeyPair {
    publicKey: Uint8Array;
    privateKey: Uint8Array;
}
/**
 * One sender-key state for a group: either our own sending state for
 * the group (signingPrivateKey present) or a peer's state learned from
 * their distribution message. `iteration` is the chain position the
 * stored `chainKey` corresponds to; `skippedMessageKeys` holds message
 * keys for iterations that were jumped over, oldest first.
 */
/**
 * HB-627 addenda 19/20: one inclusive range of iterations
 * (group) or counters (1:1) whose message keys were
 * evicted UNUSED. The scalar watermarks beside these
 * ranges cannot tell a consumed iteration interleaved
 * below the watermark from a genuinely shed one; the
 * ranges record exactly what was shed, so classification
 * by membership keeps consumed iterations on their replay
 * verdict. Ranges are kept sorted, disjoint and merged;
 * past the written cap the closest pair merges (bridging
 * the smallest gap) rather than dropping a verdict.
 */
export interface EvictedIterationRange {
    from: number;
    through: number;
}
export declare const MAX_EVICTED_RANGES = 256;
export declare const mergeEvictedRanges: (ranges: EvictedIterationRange[]) => EvictedIterationRange[];
/**
 * HB-982 addendum 155: membership is a bounded scan.
 * Ranges are written under MAX_EVICTED_RANGES, so an
 * over-cap list is a corrupt host value, never a
 * verdict source — examining past the cap only burns
 * CPU on the decrypt path (a 200.000-entry list was
 * scanned whole per message). The scan reads by index
 * under the same count-while-iterating budget, so a
 * hostile iterator is never consulted either.
 */
export declare const evictedRangesContain: (ranges: EvictedIterationRange[], iteration: number) => boolean;
export declare const noteEvictedRange: (ranges: EvictedIterationRange[] | undefined, from: number, through: number) => EvictedIterationRange[];
/** The ranges a legacy scalar-only record stands for. */
export declare const legacyEvictedRanges: (evictedThrough: number | undefined) => EvictedIterationRange[];
/**
 * HB-627 addendum 26: the sender-key watermark and its
 * ranges are one record written two ways — production keeps
 * the scalar at the largest range end behind the oldest
 * retained skipped entry (syncSkippedEvictionScalar), and
 * classification reads the ranges when present. A foreign
 * state whose two spellings disagree (watermark 50 over
 * ranges [0..10], or empty ranges under a watermark)
 * inverts replay-vs-evicted classification for the
 * iterations between them, so the guards cross-check them:
 * empty ranges carry no watermark, and a present watermark
 * is exactly that largest range end.
 */
export declare const senderEvictionCoherent: (ranges: EvictedIterationRange[] | undefined, watermark: number | undefined, oldestRetainedIteration: number | undefined) => boolean;
/**
 * HB-627 addendum 26: the tombstone mirror of the sender
 * rule. A partial prune's ranges name exactly the counters
 * it shed, so their largest end is the watermark; a
 * whole-chain prune's ranges name only the slots the chain
 * still held, below its final counter, so any end at or
 * below the watermark coheres (the through bound itself is
 * checked beside this).
 */
export declare const tombstoneEvictionCoherent: (ranges: EvictedIterationRange[] | undefined, watermark: number, wholeChain: boolean) => boolean;
export interface SenderKeyState {
    keyId: number;
    iteration: number;
    chainKey: Uint8Array;
    signingPublicKey: Uint8Array;
    signingPrivateKey?: Uint8Array;
    skippedMessageKeys: Array<{
        iteration: number;
        messageKey: Uint8Array;
    }>;
    /**
     * HB-627 addendum 8: the highest iteration whose message key
     * was evicted from `skippedMessageKeys` without ever being
     * consumed (monotonic; absent when nothing was evicted). A
     * chain jump retains only the newest 200 skipped keys, so a
     * never-delivered message at or below this watermark finds no
     * slot — the watermark is what tells that eviction apart from
     * a genuine replay, whose key was consumed. It only ever
     * advances over iterations evicted unused, and always sits
     * behind `iteration`.
     */
    skippedEvictedThrough?: number;
    /**
     * HB-627 addendum 19: the explicit evicted-unused
     * ranges behind the watermark. When present,
     * classification is by range membership — the scalar
     * alone swept consumed iterations below it into the
     * evicted verdict on every merge jump. Absent on
     * legacy states, whose scalar keeps its meaning.
     */
    skippedEvictedRanges?: EvictedIterationRange[];
    /**
     * The distribution message for this chain as first created
     * (iteration 0, original chain key), present on our own sending
     * states. A chain's distribution is immutable: re-encoding it
     * from the advanced state would hand a late recipient a chain
     * that starts past the messages they missed, so re-sends use
     * this snapshot, never a fresh encoding.
     */
    distributionMessage?: Uint8Array;
}
/**
 * HB-627 addendum 9: one prune tombstone for a 1:1 session record.
 * The record prune drops skipped message keys past the 200 budget
 * and whole receiving chains past the 64-chain budget; without a
 * mirror of that eviction, a never-delivered message whose key was
 * pruned reads as a replay (or a strike-class decrypt failure)
 * instead of the receipt-drawing corrupt-skipped-key outcome.
 * `chainId` is the record's chain key (the sender ratchet key,
 * base64); `evictedThrough` is the highest counter pruned without
 * use on that chain (for a whole-chain prune, the chain's final
 * counter); `wholeChain` marks a chain removed entire.
 */
export interface SessionPruneTombstone {
    chainId: string;
    evictedThrough: number;
    wholeChain: boolean;
    /**
     * HB-627 addendum 20: the explicit counters the prune
     * evicted unused (for a whole-chain prune, the slots
     * the chain held at removal). When present,
     * classification is by range membership — the scalar
     * alone swept consumed counters below it into the
     * pruned verdict. Absent on legacy tombstones.
     */
    evictedRanges?: EvictedIterationRange[];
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
    loadIdentity(): Promise<StoredIdentityKeyPair | undefined>;
    saveIdentity(identity: StoredIdentityKeyPair): Promise<void>;
    loadRegistrationId(): Promise<number | undefined>;
    saveRegistrationId(registrationId: number): Promise<void>;
    loadPreKey(keyId: number): Promise<PreKeyRecord | undefined>;
    savePreKey(record: PreKeyRecord): Promise<void>;
    removePreKey(keyId: number): Promise<void>;
    /** Ids of every one-time pre-key currently stored, in storage order. */
    preKeyIds(): Promise<number[]>;
    /**
     * With no keyId, returns the "current" signed pre-key, defined as
     * the stored record with the HIGHEST keyId (HB-620/HB-624). Signed
     * pre-key ids are minted monotonically, so the highest id is the
     * latest generation; a deliberate re-save of an older id must not
     * silently un-rotate the current key. Every implementation uses
     * this one definition — which signed pre-key gets published must
     * not depend on which backend a host picked.
     */
    loadSignedPreKey(keyId?: number): Promise<SignedPreKeyRecord | undefined>;
    saveSignedPreKey(record: SignedPreKeyRecord): Promise<void>;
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
    signedPreKeyIds?(): Promise<number[]>;
    loadSession(address: string): Promise<string | undefined>;
    saveSession(address: string, serialized: string): Promise<void>;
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
    sessionAddresses?(): Promise<string[]>;
    /**
     * Optional enumeration surface (HB-890): canonical identifiers
     * of every pinned peer identity, in storage order. The pins
     * are keyed to the identity the reseed replaced, so they are
     * dropped together with the sessions (see `sessionAddresses`);
     * only meaningful together with `removePeerIdentity`.
     */
    peerIdentityIds?(): Promise<string[]>;
    loadPeerIdentity(identifier: string): Promise<Uint8Array | undefined>;
    savePeerIdentity(identifier: string, identityKey: Uint8Array): Promise<void>;
    /**
     * Optional removal surface (HB-570): deletes the stored 1:1
     * session record for `address` (the canonical `name.device`
     * form). A store that omits this cannot support the provider's
     * `resetPeer` recovery operation, which then fails loudly with
     * `signal/reset-unsupported` instead of pretending to recover.
     */
    removeSession?(address: string): Promise<void>;
    /**
     * Optional removal surface (HB-570): deletes the pinned peer
     * identity (TOFU record) for the canonical identifier. Same
     * support rule as `removeSession`.
     */
    removePeerIdentity?(identifier: string): Promise<void>;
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
    loadPreKeyHighWater?(): Promise<number | undefined>;
    savePreKeyHighWater?(mark: number): Promise<void>;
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
    loadRetiredSenderKeyIds?(stateKey: string): Promise<number[] | undefined>;
    saveRetiredSenderKeyIds?(stateKey: string, keyIds: number[]): Promise<void>;
    /**
     * Optional durable slot for the recorded holders of our own
     * group sender-key chains (HB-1044 addendum 1), keyed by
     * group id. The messaging layer detects a departed member
     * by comparing the holders of the current chain against a
     * send's member list and rotating on a shrink; keeping the
     * holder snapshot only in service memory meant a restart
     * reset the baseline to the current membership, so a
     * member who left while the service was down was never
     * detected and kept decrypting under the unrotated chain.
     * A store that persists this slot keeps the detection
     * across restarts; a store that omits it gets the
     * provider's in-memory snapshot only. Saves replace the
     * group's whole snapshot.
     */
    loadGroupSenderKeyHolders?(groupId: string): Promise<GroupSenderKeyHolders | undefined>;
    saveGroupSenderKeyHolders?(groupId: string, holders: GroupSenderKeyHolders): Promise<void>;
    /**
     * Optional enumeration surface (HB-975 addendum 60): state keys
     * of every stored group sender-key state. Migration refuses a
     * non-empty target store before its first write; without an
     * enumeration a leftover sender-key state from a previous
     * account cannot be told apart from an empty store, so a store
     * that omits this keeps the identity/creds emptiness proof
     * only.
     */
    senderKeyStateKeys?(): Promise<string[]>;
    loadSenderKeyState(stateKey: string): Promise<SenderKeyState | undefined>;
    saveSenderKeyState(stateKey: string, state: SenderKeyState): Promise<void>;
    /**
     * Optional durable slot for 1:1 session prune tombstones
     * (HB-627 addendum 9), keyed by session address. The provider
     * records what its record prune evicted so a late message
     * whose key was pruned unused classifies as corrupt-skipped-key
     * (a receipt draws a re-send) instead of replayed-message or
     * decrypt-failed. A store that omits this slot gets the
     * provider's in-memory tombstones only, which do not survive
     * a provider restart. Saves replace the address's whole list;
     * the provider bounds it per address before saving.
     */
    loadSessionPruneTombstones?(address: string): Promise<SessionPruneTombstone[] | undefined>;
    saveSessionPruneTombstones?(address: string, tombstones: SessionPruneTombstone[]): Promise<void>;
    /**
     * Optional stored message-secret slot (HB-795 addendum 93):
     * the 32-byte secret a stamped message carried, retained per
     * (chat, message) so later edit/revoke handling can prove
     * authorship. A store that omits the slot retains nothing;
     * the provider's remember surface then refuses structured
     * instead of pretending retention. HB-795 addendum 91: a
     * save may carry the secret's expiry (epoch ms — status
     * secrets live 24h, disappearing ones follow their
     * message's expiration); the store owns enforcement, so a
     * load past the expiry answers undefined and drops the
     * record instead of handing back a secret whose message
     * is gone.
     */
    saveMessageSecret?(chatId: string, messageId: string, secret: Uint8Array, expiresAtMs?: number): Promise<void>;
    loadMessageSecret?(chatId: string, messageId: string): Promise<Uint8Array | undefined>;
    removeMessageSecret?(chatId: string, messageId: string): Promise<void>;
    /**
     * Optional ids-only enumeration per key type (HB-795
     * addendum 93): the ids of every stored record of one type,
     * without loading record bodies — the contract mass
     * operations (a cleared chat's secret purge, migration
     * emptiness proofs) build on. Numeric id types answer
     * canonical decimal strings; 'message-secret' answers
     * `<chatId>:<messageId>`; 'sender-key' answers CURRENT
     * sender-key state keys only and 'sender-key-previous'
     * the retained fallback slots — the two prefixes are
     * disambiguated so a current-slot enumeration never
     * sweeps fallback chains into a mass operation.
     */
    listIds?(type: SignalStoreKeyType): Promise<string[]>;
}
/** Key types the ids-only enumeration (HB-795 addendum 93) names. */
export type SignalStoreKeyType = 'pre-key' | 'signed-pre-key' | 'session' | 'peer-identity' | 'sender-key' | 'sender-key-previous' | 'message-secret';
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
export declare const assertSenderKeyStateConsistent: (state: SenderKeyState, fail: (reason: string) => never) => void;
export declare const isKeyPairConsistent: (publicKey: Uint8Array, privateKey: Uint8Array) => boolean;
export declare const assertKeyPairConsistent: (publicKey: Uint8Array, privateKey: Uint8Array, fail: (reason: string) => never, what: string) => void;
/**
 * Save-boundary signature guard for signed pre-keys (HB-625
 * addendum 15): when the store already holds an identity, a
 * signed pre-key whose signature does not verify against that
 * identity is refused at save instead of poisoning the slot
 * the provider refuses on every load. With no identity stored
 * yet there is nothing to verify against, so the signature is
 * left to the provider's load guard.
 */
export declare const assertSignedPreKeySignatureConsistent: (publicKey: Uint8Array, signature: Uint8Array, identityPublicKey: Uint8Array | undefined, fail: (reason: string) => never) => void;
/**
 * Save-boundary deep-shape guard for serialised 1:1 session
 * records (HB-625 addendum 19), shared by both bundled
 * SignalStore implementations. The addendum 17 guard checked
 * only the coarse envelope (a JSON object holding a non-empty
 * `_sessions` map of objects), so a record whose inner shape
 * the provider's load guard refuses as `signal/corrupt-session`
 * — an entry with no indexInfo, more than 128 entries, a
 * `closed: 0` stamp, a fractional chain counter, a baseKey
 * that does not match its map key, an inconsistent ephemeral
 * pair — was accepted at save and overwrote a healthy session,
 * surfacing only later as a corrupt-session (or no-session)
 * failure at encrypt time. This guard deserialises the parsed
 * record and mirrors the load guard's checks exactly, so a
 * record accepted here is a record a load will accept. The
 * caller parses the JSON text and shape-checks the envelope
 * first; verdicts report through the caller's own structured
 * error via `fail`.
 */
export declare const assertSerializedSessionConsistent: (parsed: unknown, fail: (reason: string) => never) => void;
//# sourceMappingURL=signal-store.d.ts.map