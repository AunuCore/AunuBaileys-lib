import { SignalError } from '../kernel/errors.js';
import type { CiphertextKind, GroupSenderKeyHolders, OwnPreKeyBundle, PeerPreKeyBundle, PreKeyRecord, SignalProvider, SignedPreKeyRecord } from './provider.js';
import type { SignalStore, StoredIdentityKeyPair } from './signal-store.js';
export interface EngineSignalProviderOptions {
    /** Bound per serialised operation and for identity bootstrap, in ms. Default: 30000. */
    operationTimeoutMs?: number;
    /**
     * Host seam for a store write that failed AFTER a successful
     * decrypt (HB-660 addendum 1): the plaintext is returned to the
     * caller regardless — the failure is the host store's, not the
     * peer session's — and the failure is surfaced here as a
     * structured `signal/store-failed` error instead of being
     * misreported as `signal/decrypt-failed`. A throwing callback
     * is ignored: it must never lose a won plaintext either. An
     * async callback is equally safe (HB-676 addendum 26): a
     * rejected promise it returns is swallowed, never left as an
     * unhandled rejection.
     */
    onStoreFailure?: (err: SignalError) => void;
}
export declare const parsePeerId: (peerId: unknown) => {
    name: string;
    deviceId: number;
    address: string;
};
export declare class EngineSignalProvider implements SignalProvider {
    readonly kind = "engine";
    private readonly store;
    private readonly storage;
    private identityReady;
    /**
     * Whether this provider instance has itself established the
     * identity it serves (a bootstrap attempt, a seed, or a reseed
     * in this process). HB-967: a seed that finds a DIVERGENT stored
     * identity on its first touch is looking at state a previous
     * life left behind mid-pairing (creds saved, signal store not —
     * or the reverse), not at an identity this instance chose, so
     * the seed heals it; once this instance has established an
     * identity, later seeds keep the fill-empty-slots discipline.
     */
    private identityEstablishedInProcess;
    /**
     * Settles when the reseed currently in flight finishes, however
     * it finishes (Batch C 3.0.10 reseed design, HB-917 / HB-863
     * add. 1–3): `ensureIdentity` joins this promise instead of
     * serving the pre-reseed memo, so a concurrent reader or signer
     * can never observe the replaced identity once the store holds
     * the new one. Never rejects — joiners re-read the store state
     * the reseed actually left behind.
     */
    private reseedInFlight;
    /**
     * Per-key operation chains serialising load-modify-save cycles over
     * shared store state (peer sessions, sender-key chains, pre-key
     * minting). Without them, two concurrent operations on the same
     * key snapshot the same state and the later save silently rolls
     * the chain back: group sends then reuse one message key for two
     * ciphertexts, group receives resurrect already-consumed message
     * keys (replay), and concurrent pre-key mints hand out the same
     * key ids with different key material (HB-528 addendum, run-1445).
     * An entry deletes itself when its chain drains, so the map only
     * ever holds keys with work in flight — it cannot grow unboundedly.
     */
    private readonly opChains;
    /** HB-1059: running + queued operations per chain key, for the depth cap. Entries delete themselves at zero. */
    private readonly opChainDepths;
    /**
     * The chain key of the operation currently executing, carried
     * across its awaits (HB-913 addendum 2): `ensureIdentity` must
     * know when it is called from INSIDE a peer-chain operation,
     * because joining an in-flight reseed from there closes a wait
     * cycle — the reseed's sweep queues its removals on that same
     * peer chain, behind the very operation waiting for the reseed.
     * Instance-owned (never module-level), per the dual-package rule.
     */
    private readonly chainContext;
    /** Peer chains whose operation is currently awaiting the identity bootstrap (HB-913 addendum 5). */
    private readonly identityBootstrapWaiters;
    /**
     * Sender-key ids this provider has already replaced per
     * (group, sender) state key (HB-695). Key ids are random, so a
     * distribution carrying a retired id can only be a delayed
     * backlog copy of a chain the sender has abandoned; accepting it
     * would roll the receiver back off the live chain. Bounded to
     * the last few ids per state key and to the sender-key state
     * budget overall. The list is also persisted through the
     * store's optional retired-ids slot whenever the store offers
     * one (HB-695 addendum 2) and hydrated back on first use per
     * state key, so a provider restart over the same store does
     * not forget it; with a store that omits the slot the list is
     * in-memory only and a restart narrows the protection.
     */
    private readonly retiredSenderKeyIds;
    /** State keys whose retired list has been hydrated from the store's durable slot. */
    private readonly retiredHydrated;
    /**
     * HB-627 addendum 9: prune tombstones per session address —
     * what the record prune evicted unused, mirrored so the
     * decrypt pre-check classifies a pruned message as
     * corrupt-skipped-key instead of replayed/decrypt-failed.
     * Persisted through the store's optional tombstone slot and
     * hydrated on first use per address (the HB-695 pattern);
     * bounded per address and overall (invariant A).
     */
    private readonly sessionPruneTombstones;
    /** Addresses whose tombstones have been hydrated from the store's durable slot. */
    private readonly tombstonesHydrated;
    /**
     * HB-627 addendum 34 (fix1720): addresses whose tombstone
     * load failure was already surfaced for the current
     * failure episode, so a persistent store fault seams
     * once per address instead of once per decrypt. An entry
     * clears when hydration next succeeds; the set is
     * bounded like the hydrated memo it shadows.
     */
    private readonly tombstoneLoadFailuresNoted;
    /**
     * HB-627 addendum 10: the tail of each address's tombstone
     * persist chain. Persists are fire-and-forget behind the
     * in-memory merge, and two unserialised writes could land
     * out of order — a slow earlier write overwriting the
     * newer list and regressing a slot's evictedThrough, so a
     * restart read a pruned message as replayed instead of
     * corrupt-skipped-key. Each persist queues behind the
     * address's previous one and snapshots the map only when
     * its turn runs, so durable writes are monotonic in the
     * order the merges happened. An entry removes itself when
     * its chain settles, keeping the map inside the address
     * budget of the tombstone maps it serves.
     */
    private readonly tombstonePersists;
    private readonly retiredSlotHealOwed;
    /**
     * HB-1048 addendum 3: distribution chain-key mismatch
     * refusals per state key (insertion-ordered, oldest
     * evicted past the per-key cap; state keys evicted
     * oldest-first past the overall budget). A memo hit
     * refuses the identical distribution against the
     * identical stored chain without re-running the
     * verification walk. In-memory only: a restart simply
     * re-walks once and re-memoises.
     */
    private readonly distributionRefusals;
    /**
     * fix1345 (HB-1090): negative cache of forged-msg
     * archived-trial verdicts. A forged ratchet message
     * with a fresh ephemeral and a high counter made the
     * engine fill up to 2000 message keys per stored
     * session before the MAC failed — closed sessions
     * included — and the failed record was never stored,
     * so the identical stanza repeated at the same cost.
     * The key names the stanza (ephemeral, counters,
     * body hash) and the archived set's fingerprint, so
     * a state change re-trials; bounded, oldest evicted.
     */
    private readonly archivedTrialRefusals;
    /**
     * HB-1090 addendum 4: per-session fresh-chain trial
     * verdicts under the archived-trial cache key (stanza +
     * record + tombstones) — an identical repeat answers
     * each session's trial from here instead of re-paying
     * its DH + MAC walk. Bounded like the refusal memo.
     */
    private readonly freshChainTrialVerdicts;
    /**
     * HB-1090 addendum 3: negative cache of forged group
     * envelopes. A validly signed envelope at iteration
     * state+1000 with a garbage body paid the full
     * 1001-step chain fill (2002 MACs) on every identical
     * repeat — the failed state is never saved, so the
     * fill re-ran without bound and the non-strike
     * verdict never escalated. The key binds the envelope
     * bytes and the stored chain state (keyId, iteration,
     * chain key, signing key, eviction watermark/ranges),
     * so a state change re-trials; bounded, oldest
     * evicted; in-memory only.
     */
    private readonly groupRefillRefusals;
    /**
     * fix1323 (HB-1048 addendum 7): verification-walk
     * results per state key. The walk's outcome — the
     * chain key at the claimed iteration and the derived
     * skipped tail — depends only on the stored chain
     * and the target iteration, never on the
     * distribution's claimed chain key, yet the refusal
     * memo keyed on that claimed key: a one-byte variant
     * of a refused fork re-ran the full 100_000-step
     * walk. The walk result is cached per (stored chain,
     * target iteration) so variants compare against the
     * cached walk. Bounded per state key and overall,
     * oldest evicted; in-memory only.
     */
    private readonly distributionWalks;
    /**
     * fix1324 (HB-1048 addendum 8): incremental
     * duplicate-slot sync walks. A demoted genuine copy
     * whose chain cannot prove itself against the live
     * chain re-walked the whole gap on every decrypt —
     * the 'left' verdict was never cached, and the gap
     * only grows. The furthest walked chain key per
     * copy chain is remembered, so the next sync resumes
     * where the last walk stopped instead of re-proving
     * from the frozen copy position. Bounded, oldest
     * evicted; in-memory only.
     */
    private readonly senderKeySyncWalks;
    /**
     * HB-1048 addendum 10: sparse chain-key ladders for the
     * distribution verification walks — a rung every 4096
     * steps, so a later target below the furthest walked
     * iteration resumes from the nearest rung instead of
     * re-walking the whole shared prefix (chain keys step
     * forward only, so the furthest checkpoint alone cannot
     * serve a smaller target). Keyed per (stateKey, chain);
     * bounded per key and overall, oldest evicted.
     */
    private readonly distributionWalkLadders;
    /**
     * Recorded holders of our own group sender-key chains
     * (HB-1044 addendum 1), cached per group and persisted
     * through the store's optional holders slot whenever the
     * store offers one, so departure detection survives a
     * provider restart over the same store; with a store that
     * omits the slot the snapshot is in-memory only. Bounded
     * to the sender-key state budget overall.
     */
    private readonly groupSenderKeyHolders;
    /** Groups whose holder snapshot has been hydrated from the store's durable slot. */
    private readonly groupHoldersHydrated;
    /**
     * Highest one-time pre-key id this provider has minted or observed
     * in the store (HB-528 addendum facet 2). The engine deletes a
     * one-time pre-key after a successful pkmsg decrypt, so the stored
     * max can SHRINK below an id already published in an earlier
     * bundle; allocating from the stored max alone would re-mint that
     * id with different material while the old bundle is still out
     * there, and a peer building a session from the stale bundle
     * encrypts to a private key the store no longer holds. The mark
     * only ever advances. It is also persisted through the store's
     * optional high-water slot whenever a batch is minted through a
     * publishing entry point (HB-528 facet 3), so a fresh instance
     * over the same store re-seeds it
     * from the persisted value — including ids that were consumed in
     * a previous life and are no longer visible in the stored id set.
     * With a store that omits the slot the mark is in-memory only and
     * does not survive a restart; the bundled store implements it.
     */
    private oneTimePreKeyHighWater;
    /**
     * Highest one-time pre-key id handed out through a PUBLISHING
     * entry point — the public generator or a published bundle
     * (HB-619). The bootstrap seed batch is deliberately not counted:
     * those ids are unpublished inventory, never placed in a bundle,
     * so re-minting one cannot strand a peer holding it. Ids from the
     * publishing paths, by contrast, may already be in a peer's hands;
     * re-minting one overwrites the private key a live bundle points
     * at, so the public generator refuses any range that overlaps a
     * still-stored published id at or below this mark. An id that has
     * been consumed (removed from the store by a successful decrypt)
     * may be minted again: no live bundle can still reference it.
     */
    private publishedPreKeyHighWater;
    /**
     * True when THIS instance minted the bootstrap seed batch
     * (HB-619 addendum 3): proof the store held no pre-keys when
     * the instance started, so no earlier life can have published
     * an id that is still stored — the seed range is then this
     * instance's own unpublished inventory and the slot-absent
     * floor in `generatePreKeysLocked` must not treat it as
     * previously published material.
     */
    private seedPreKeysMinted;
    /**
     * HB-976 addendum 1: a signed pre-key minted to REPLACE an
     * existing one (bootstrap heal, reseed, superseded re-mint,
     * public mint) has not been published by any bundle yet. The
     * bundle's explicit-rotation flag never saw those mints, so a
     * healed store reported `signedPreKeyChanged: false` and the
     * client's sufficient-count path skipped the upload that
     * would replace the server's unverifiable bundle. Set by the
     * replacement mints, cleared when a publication bundle hands
     * the current signed pre-key out.
     */
    private unpublishedSignedPreKeyMint;
    /**
     * HB-976 addendum 1: the signed pre-key the last publication
     * bundle on this instance handed out. A bundle whose current
     * record differs from it reports the change even when the
     * mint that produced it happened outside the rotation path
     * (or a rotated bundle failed after minting).
     */
    private lastBundleSignedPreKey;
    /**
     * The one-time pre-key id the last FLAGGED one-key bundle
     * handed out PER RECOVERING PEER (HB-980, addendum 1): while
     * that key is still stored it has not been consumed, so the
     * next flagged (recovery-receipt) bundle FOR THE SAME PEER
     * re-offers it instead of minting — see ownPreKeyBundleLocked.
     * The peer binding is the safety condition: re-offering one
     * key to two different peers means the second peer's pre-key
     * message fails `signal/missing-pre-key` once the first
     * consumes it (the HB-528 addendum rule the unbound reuse
     * violated). Only flagged mints are recorded, so a key a
     * publication bundle handed out is never re-offered. Bounded
     * (invariant A): at most 64 peers are remembered, oldest
     * evicted first — an evicted peer simply mints on its next
     * receipt. In-memory only, like the other marks: a fresh
     * instance mints once per peer, then reuses. A caller that
     * names no peer shares the single `undefined` slot, which is
     * why the contract requires recovery callers to name theirs.
     */
    private readonly lastBundlePreKeyByPeer;
    private readonly operationTimeoutMs;
    private readonly onStoreFailure;
    constructor(store?: SignalStore, options?: EngineSignalProviderOptions);
    /**
     * Retry a store write that failed after a successful decrypt
     * (HB-660 addendum 1) and, if it still fails, surface the
     * failure on the host seam as `signal/store-failed`. Never
     * throws: the decrypt already won its plaintext, and neither a
     * failing store nor a failing host callback may take it back.
     * The unwritten state is simply stale — a redelivery decrypts
     * against it again, exactly as if this delivery had not run.
     * Returns true when the write eventually landed, false when it
     * still fails — the caller needs that answer to decide whether
     * a write deferred on this failure (HB-660 addendum 3) may run.
     */
    /**
     * Deliver one failure to the host seam (HB-676 addendum 26):
     * the callback is documented as ignoring throws, and a host
     * seam is naturally async — a returned promise that rejects
     * must be swallowed too, or it escapes as an unhandled
     * rejection from a path that already won its plaintext. A
     * thenable whose `then` getter itself throws is treated the
     * same as a synchronous throw: ignored.
     */
    private noteStoreFailure;
    /**
     * HB-1059 addendum 4: capture a one-time pre-key
     * record before a removal retry and answer the
     * rollback that re-saves it. A capture failure
     * answers a rollback that surfaces the failure
     * rather than guessing the key material.
     */
    private capturePreKeyForRollback;
    private retryStoreWrite;
    /**
     * Race `operation` against the operation timeout (HB-577). The
     * underlying operation is NOT cancelled — a store call cannot be
     * un-called — so the serial chain still waits for its real
     * settlement before the next operation runs; only the caller's
     * wait is bounded, with a structured `signal/lock-timeout`. The
     * timer is cleared on settlement, so no timer outlives its call.
     */
    private withOperationTimeout;
    /**
     * A per-operation storage view for one engine call (HB-719):
     * the device the engine's trust check must consult travels with
     * the cipher/builder itself (DeviceHintStorageView), so concurrent
     * operations for different devices can never clobber each other.
     * This replaces withPeerDeviceHint (removed): its shared hint
     * field plus bounded wait let two hinted operations overlap and
     * read each other's device, and its global chain was the wedge
     * HB-693 had to bound in the first place — with the hint carried
     * per operation there is no chain left to wedge. Per-peer
     * serialisation still holds via serializeOp (`peer:<address>`).
     */
    private storageForDevice;
    /**
     * Load-side validation of the one-time pre-key id space
     * (HB-625 addendum 3): a host store may hand back ids or the
     * high-water mark as strings, and the provider must reject that
     * shape HERE, before any arithmetic — a string id concatenated
     * into a start id silently re-mints published keys, and a string
     * mark blinds the re-mint guard after a restart. Store failures
     * on these slots are wrapped as structured SignalErrors
     * (HB-702), never leaked as raw host errors.
     */
    private loadValidatedPreKeyIds;
    private loadValidatedPreKeyHighWater;
    /**
     * Load-side validation of the signed pre-key id enumeration
     * (HB-864): mirrors `loadValidatedPreKeyIds` — a host store's
     * ids are untrusted shape until checked here, and store
     * failures wrap as structured SignalErrors (HB-702). Returns
     * undefined when the store offers no enumeration, so the
     * caller can fall back to probing.
     */
    private loadValidatedSignedPreKeyIds;
    /**
     * The next signed pre-key id verified empty above a floor
     * (HB-966 addenda 2–3): enumerate when the store offers it,
     * then probe occupancy as the fallback and the belt. A mint
     * may only land on an id a probe actually found empty —
     * when the probe budget runs out first, the caller fails
     * structured instead of minting over the live record the
     * exhausted probe was still looking at (addendum 3: the
     * rotation loop exited on its cap with the candidate still
     * occupied and minted over it, stranding every in-flight
     * pkmsg built from that record's published bundle). Every
     * "next id" mint (rotation, the bootstrap heal, the reseed
     * mints) funnels through here, so a stale current read can
     * never name a live id as the mint target again.
     */
    private nextVerifiedEmptySignedPreKeyId;
    private saveValidatedPreKeyHighWater;
    /**
     * Queue `operation` after every previously queued operation for
     * `key` settles and return its RAW result promise. The stored
     * tail never rejects, so one failed operation cannot poison the
     * chain for the next caller; the failure itself is delivered
     * through the result only, and the result settles only when the
     * operation itself settles. Callers that merely need to bound
     * their own wait use serializeOp instead; the identity bootstrap
     * memoises this raw promise so the memo is freed by the body's
     * own settlement — never by a wait timeout expiring while the
     * body is still writing (HB-577 addendum, HB-799).
     */
    private chainOp;
    /** Run `operation` after every previously queued operation for `key` settles. */
    private serializeOp;
    /** Whether the running chain operation's caller already timed out (HB-1059 addendum 3). */
    private operationAbandoned;
    /**
     * Raw signed pre-key creation: generate, sign with the identity key,
     * save. Shared by ensureIdentity and the public methods — it must
     * never call ensureIdentity itself, because ensureIdentity runs it
     * from inside its own memoised bootstrap promise and awaiting that
     * promise from within would deadlock.
     */
    private createSignedPreKeyRaw;
    /** Raw one-time pre-key batch creation; same no-ensureIdentity rule as above. */
    private createPreKeysRaw;
    /**
     * Persist the PUBLISHED high-water mark after a publishing mint
     * (HB-702: wrapped, never raw). Only the published mark belongs
     * in the slot: the guard seeded from it (HB-619 addendum 1) must
     * refuse exactly the ids that left this provider in a bundle or
     * a public batch — the bootstrap seed ids the raw path also
     * advanced the in-memory mark past are unpublished inventory and
     * stay re-mintable.
     */
    private persistPreKeyHighWater;
    /**
     * Seed the identity and registrationId from an external authority
     * (the client's loaded credentials, HB-733) BEFORE the provider
     * bootstraps its own. The seed only fills EMPTY store slots: a
     * store that already holds an identity or registrationId keeps
     * it. Without this, a provider created with an empty store
     * generates a random identity that diverges from the identity
     * the session's credentials advertise (the migration path
     * derives the signal identity from the creds; the native path
     * must agree with it).
     *
     * The seed is serialised against the identity bootstrap on the
     * 'identity' chain (HB-799): the bootstrap body runs on the same
     * chain, so a seed and a bootstrap can never interleave their
     * store reads and writes and leave the store holding one
     * identity with a signed pre-key signed by another. A seed that
     * arrives while a bootstrap is in flight waits for that attempt
     * to settle, then acts on the final state — if the bootstrap
     * produced an identity the seed leaves it alone, and if the
     * bootstrap FAILED the seed still lands instead of being
     * silently dropped, so the next bootstrap reads the seeded
     * identity rather than generating a random one.
     */
    seedIdentity(seed: {
        identity: StoredIdentityKeyPair;
        registrationId: number;
    }): Promise<void>;
    private seedIdentityLocked;
    /**
     * Replace the held identity outright (HB-820): seedIdentity
     * only fills EMPTY slots, which is the right discipline at
     * load time — but a pairing completion can legitimately
     * deliver credentials whose identity differs from the loaded
     * set (a host that rebuilds its raw creds per attempt), and
     * then the provider must follow the NEW credentials, or every
     * bundle it publishes keeps being signed by the load-time
     * identity while the handshake advertises the new one. The
     * replacement is a no-op when the seed already matches, mints
     * a fresh signed pre-key under the new identity (the stored
     * record is signed by the old one and would fail the bundle's
     * own signature check), and frees the bootstrap memo so the
     * next identity read re-loads from the store.
     */
    reseedIdentity(seed: {
        identity: StoredIdentityKeyPair;
        registrationId: number;
    }): Promise<void>;
    private reseedIdentityLocked;
    /**
     * Drop every stored 1:1 session record and peer identity pin
     * after a reseed replaced the identity (HB-890). Best-effort
     * per record and only where the store offers BOTH the
     * enumeration and the matching removal — the same capability
     * split as `resetPeer`, except a reseed is a pairing
     * side-effect rather than an explicit host request, so a store
     * without the surface keeps its (dead) records instead of
     * failing the reseed. A removal that throws is surfaced on the
     * host seam as `signal/store-failed` and the sweep continues:
     * the reseed itself has already landed by this point.
     */
    /**
     * HB-967 addendum 4: installing an identity into an EMPTY slot
     * (seed fill-empty, bootstrap generation) used to skip the
     * reseed sweep entirely — a store left by a partial restore
     * kept sessions, peer pins and signed pre-keys bound to the
     * identity that used to occupy the slot, and the old signed
     * pre-key stayed wedged behind the never-re-mint rule. The
     * witness for foreign state is the newest signed pre-key: a
     * signature that does not verify under the installed identity
     * proves the store's identity-bound state belongs to another
     * identity (a freshly generated identity makes ANY surviving
     * state foreign by construction). The sweep drops the
     * sessions/pins first and re-mints each foreign signed
     * pre-key at its own id under the installed identity, so a
     * failed sweep leaves the witness foreign and a retry runs
     * the whole sweep again; a store whose signed pre-key
     * verifies under the installed identity is that identity's
     * own partial restore and keeps its sessions.
     */
    /**
     * HB-967 addendum 5: does the store hold identity-bound
     * state (1:1 sessions or peer pins)? The enumerations
     * are the only witness available when the signed
     * pre-key slot is empty; a store without them cannot
     * prove presence (and cannot be swept either — the same
     * capability split invalidateIdentityBoundState has).
     * The scan is bounded and stops at the first valid
     * entry. A throwing enumeration answers "present": the
     * sweep then attempts the invalidation, which surfaces
     * its own failures on the host seam, instead of
     * silently keeping state it could not inspect.
     */
    private hasIdentityBoundState;
    private sweepStateBoundToForeignIdentity;
    private invalidateIdentityBoundState;
    /**
     * Free the bootstrap memo only when it is still the attempt
     * captured when the reseed began (HB-917): an attempt created
     * DURING the reseed is queued behind the reseed body on the
     * identity chain and will load the post-reseed store, so
     * clearing it would only cost a redundant reload — and clearing
     * the captured (stale) one is what stops the replaced identity
     * being served.
     */
    private freeIdentityMemo;
    /** Surface a failed rollback write on the host seam; never throws (HB-863 add. 3, HB-967 add. 3). */
    private noteReseedRollbackFailure;
    /**
     * Post-reseed signed pre-key verification, queued on the
     * 'prekeys' chain (HB-863 add. 2): when it runs, every rotation
     * that was in flight across the reseed has settled, so a
     * "current" record that no longer verifies against the current
     * identity is proof a stale-identity mint landed last — mint
     * the next id under the current identity to unwedge the bundle
     * path. Best-effort: any failure leaves the state exactly as
     * the explicit generators would find it.
     */
    private queueSignedPreKeyHeal;
    /** Surface a reseed sweep failure on the host seam; never throws (HB-890). */
    private noteReseedSweepFailure;
    /**
     * Re-mint, under `newIdentity`, every stored signed pre-key id
     * up to `highestOldId` that is signed by `oldIdentity`
     * (HB-861). Signed pre-key ids are minted monotonically from
     * INITIAL_SIGNED_PRE_KEY_ID, so the whole stale set lives in
     * 1..highestOldId. HB-864: the candidate ids come from the
     * store's enumeration when it offers one — probing the whole
     * range cost one store read per id ever used, however sparse
     * the stored set (a store holding only ids 1 and 100 paid 100
     * reads); probing remains only as the fallback for stores
     * without the enumeration, and a failing enumeration falls
     * back to it too rather than failing the reseed. Only records
     * that verify under the replaced identity are touched: a
     * foreign or malformed record must keep being refused
     * (HB-577 add. 2 / HB-800), never silently healed — and the
     * freshly minted next id is outside the candidate range, so
     * the idempotency invariant still holds for everything
     * current. Best-effort per id: a throwing store read or a
     * failed re-mint leaves that id wedged exactly as it was
     * before the reseed, and must not fail the reseed itself (the
     * new identity, the registration id and the fresh signed
     * pre-key are already saved by then).
     */
    private invalidateSupersededSignedPreKeys;
    /**
     * Load the stored identity pair directly, without the identity
     * chain or the bootstrap memo (HB-913 addendum 2): the one
     * caller is a peer-chain operation running while a reseed's
     * sweep waits on its chain — queueing anything on the identity
     * chain from there would wait on the reseed body, which waits
     * on the sweep, which waits on this operation. By the time the
     * memo is gone the reseed has already saved both halves of the
     * new pair, so a direct read sees a consistent set; a store
     * missing either half fails loudly instead of minting here,
     * where a mint could race the reseed's own writes.
     */
    private loadStoredIdentityPair;
    /** Identity material is generated once, through the store, then reused. */
    private ensureIdentity;
    private ensureIdentityInner;
    identityKeyPair(): Promise<{
        publicKey: Uint8Array;
        privateKey: Uint8Array;
    }>;
    registrationId(): Promise<number>;
    generatePreKeys(startId: number, count: number): Promise<PreKeyRecord[]>;
    private generatePreKeysLocked;
    generateSignedPreKey(keyId: number): Promise<SignedPreKeyRecord>;
    private generateSignedPreKeyLocked;
    /**
     * Assemble our publishable bundle: the current signed pre-key
     * (rotated to the next key id on request) plus a fresh batch of
     * one-time pre-keys continuing after the highest stored id.
     */
    ownPreKeyBundle(options: {
        oneTimeCount: number;
        rotateSignedPreKey?: boolean;
        reuseUnconsumedOneTimeKey?: boolean;
        reusePeerId?: string;
    }): Promise<OwnPreKeyBundle>;
    private ownPreKeyBundleLocked;
    /** Full structural validation of a peer bundle before the engine sees it. */
    private validateBundle;
    processPeerBundle(peerId: string, bundle: PeerPreKeyBundle): Promise<void>;
    private processPeerBundleLocked;
    /**
     * HB-570 recovery surface — see the SignalProvider contract for
     * the full semantics. Runs on the peer's serial chain so it can
     * never interleave with an in-flight bundle/decrypt for the same
     * peer.
     */
    resetPeer(peerId: string): Promise<void>;
    /**
     * HB-614 addendum 12 / HB-905 introspection — see the
     * SignalProvider contract. Runs on the peer's serial chain so
     * the read can never interleave with an in-flight bundle or
     * decrypt that is rewriting the same record. The record is the
     * engine's own serialization (the same shape the HB-609
     * pre-checks read): `_sessions` keyed by base64 base key, each
     * entry carrying its `registrationId` and an `indexInfo` whose
     * `closed` is -1 for the open session and whose `used` stamp
     * orders the archived ones. Exactly one shape-valid open
     * session speaks for the peer (HB-905 addendum 2); any other
     * shape — no open entry, several, or a malformed one —
     * answers undefined — the callers treat "unknown" as "no
     * evidence", never as a mismatch.
     */
    rememberMessageSecret(chatId: string, messageId: string, secret: Uint8Array, expiresAtMs?: number): Promise<void>;
    forgetMessageSecret(chatId: string, messageId: string): Promise<void>;
    loadMessageSecret(chatId: string, messageId: string): Promise<Uint8Array | undefined>;
    purgeMessageSecretsForChat(chatId: string): Promise<number>;
    peerSessionInfo(peerId: string): Promise<{
        registrationId: number;
        baseKey: string;
    } | undefined>;
    private resetPeerLocked;
    private cipherFor;
    encryptForPeer(peerId: string, plaintext: Uint8Array): Promise<{
        kind: CiphertextKind;
        body: Uint8Array;
    }>;
    private encryptForPeerLocked;
    decryptFromPeer(peerId: string, kind: CiphertextKind, body: Uint8Array): Promise<Uint8Array>;
    private decryptFromPeerLocked;
    /**
     * HB-660 addendum 8: capture the raw stored session record
     * before an operation that advances the ratchet (encrypt,
     * bundle init), so a failure AFTER the engine persisted
     * its advance can be rolled back.
     *
     * HB-660 addendum 11: the capture used to swallow a load
     * failure whole (captured: false, no retry, no host-seam
     * note) on the theory that the engine's own load would
     * surface the same failure first. A fail-once store
     * refutes it: the capture read eats the transient
     * failure, the engine read succeeds, the session
     * persists, the pin commit fails — and the rollback
     * no-ops on captured: false, leaving the advance durable
     * with no trace. The capture now retries once (the
     * snapshotSession discipline), notes a still-failing
     * read on the host seam, and fails closed with
     * store-failed before the engine can persist anything.
     */
    private captureSessionRollback;
    /**
     * HB-660 addendum 8: undo a ratchet advance a failed
     * operation persisted. The encrypt path advances and
     * stores the sending chain inside the engine call, and
     * only then commits the staged peer pin — when that
     * commit failed, the operation reported encrypt-failed
     * while the counter burn stayed durable, so every retry
     * burned one more counter and past 2000 burns the peer
     * refused every later message as too far in the future,
     * locking the session until the peer re-initiated.
     * Restoring the pre-operation record makes a failed
     * operation leave the ratchet exactly where it found
     * it. The restore compares first: an operation that
     * failed before storing (a corrupt record, a trust
     * refusal) leaves the record byte-identical and pays no
     * write. A record the failed operation created where
     * none existed is removed when the store offers
     * removeSession; without it the record stays (the
     * encrypt-side rollback still prevents any counter
     * burn) and the gap is surfaced on the host seam. One
     * retry, then the failure is noted, never thrown — the
     * operation's own verdict is what the caller gets.
     */
    private rollbackSession;
    /**
     * HB-660 addendum 12: retry an owed pin commit at the head
     * of a peer operation, before anything is consumed. The
     * pin belongs to an earlier operation that already
     * succeeded; leaving it staged while this operation runs
     * would let this operation's failure discard it (the
     * discard now refuses owed pins, but the durable record
     * is the real fix). A still-failing commit answers
     * store-failed here — nothing has been consumed yet, so
     * the redelivery that follows a store recovery is whole.
     */
    private commitOwedPeerIdentity;
    /**
     * Read of the raw stored session record before a decrypt;
     * undefined only when the record is genuinely absent. A
     * failed read is retried once, surfaced on the host seam,
     * and then fails CLOSED with store-failed (HB-712 addendum
     * 5): this capture runs BEFORE the engine touches the
     * session, so answering undefined on a double failure let
     * an archived-session decrypt step the open session's
     * ratchet collaterally and persist the damage with no
     * snapshot to restore from — the next live message died
     * invalid-ciphertext permanently. Failing here costs one
     * redelivery; proceeding costs the session. (The
     * captureSessionRollback discipline, addendum 11.)
     */
    private snapshotSession;
    /** Surface a restore failure on the host seam without ever throwing (HB-712 addendum 2, JSON.parse facet). */
    private noteRestoreFailure;
    /**
     * Undo the collateral ratchet damage a multi-session decrypt
     * leaves behind (HB-712): every stored session except the one
     * that actually decrypted the message is restored to its
     * snapshot entry. The winner is identified by identity (HB-720):
     * decryptFromPeerLocked passes the winning session's baseKey,
     * as returned by the engine itself, and that key is never
     * guessed — the winner's legitimate chain advance is kept and
     * it is never rolled back (a rollback would resurrect its
     * consumed message keys). When no winner key is supplied the
     * fallback is strict: exactly one session may carry a strictly
     * advanced `used` stamp, otherwise nothing is restored, because
     * `used` is Date.now() at 1 ms resolution and a tie makes the
     * winner unknowable from stamps alone. Sessions the engine
     * dropped are not resurrected. Best-effort by design: a restore
     * failure must never lose a plaintext that was already won.
     */
    private restoreNonWinningSessions;
    private ownSenderKeyId;
    private peerSenderKeyId;
    /**
     * HB-695 addendum 8: the fallback slot for a peer's sender-key
     * chain — the chain a rotation replaced, retained beside the
     * current one (the 1:1 multi-session mirror). Distributions
     * and ciphertexts of the two chains can arrive in either
     * order, so the replaced chain stays decryptable until a
     * second replacement retires it for good.
     */
    private previousPeerSenderKeyId;
    private encodeDistribution;
    private decodeDistribution;
    createGroupSession(groupId: string): Promise<{
        distributionMessage: Uint8Array;
        keyId: number;
    }>;
    private createGroupSessionLocked;
    rotateGroupSession(groupId: string): Promise<{
        distributionMessage: Uint8Array;
        keyId: number;
    }>;
    private rotateGroupSessionLocked;
    /** Mint a fresh own sender-key state (iteration 0) and persist it; shared by create and rotation (HB-1044). */
    private mintOwnSenderKeyState;
    /**
     * Load the recorded holders of our own sender-key chain for
     * a group (HB-1044 addendum 1): the snapshot the messaging
     * layer compares against a send's member list to detect a
     * departed holder and rotate. Hydrated from the store's
     * durable slot on first use per group, so the detection
     * survives a provider restart; a store without the slot
     * answers from this instance's cache only.
     */
    loadGroupSenderKeyHolders(groupId: string): Promise<GroupSenderKeyHolders | undefined>;
    private loadGroupSenderKeyHoldersLocked;
    /**
     * Replace the recorded holders of our own sender-key chain
     * for a group (HB-1044 addendum 1): cached for this
     * instance and persisted through the store's durable slot
     * when it offers one, so the next restart compares
     * departures against the same baseline.
     */
    saveGroupSenderKeyHolders(groupId: string, holders: GroupSenderKeyHolders): Promise<void>;
    /**
     * HB-1046 addendum 2: refresh the durable holder slot's
     * recency on a provider cache hit. A store without the slot
     * is skipped; a slot that answers undefined (its own eviction
     * already dropped the snapshot) is re-saved from the cache so
     * the baseline survives a restart. Failures are swallowed —
     * the cache remains this instance's answer either way.
     */
    private touchDurableGroupHolders;
    /** Mark a group's holder snapshot hydrated, keeping the memo bounded (the HB-695 addendum 6 discipline). */
    private markGroupHoldersHydrated;
    /** Cache a holder snapshot, evicting the oldest groups past the sender-key state budget from cache and memo together. */
    private cacheGroupHolders;
    /**
     * Shape-validate a holder snapshot at the provider boundary:
     * caller input fails as invalid-argument, a stored record
     * as corrupt-sender-key-state. Holder ids are the messaging
     * layer's session peer ids — short, whitespace-free strings
     * — deduplicated under the per-group cap with a separate
     * examined budget (the HB-982 addendum 38 discipline).
     */
    private validateGroupHolders;
    /**
     * Load a sender-key state with the HB-702 wrapping: the group
     * paths below reach the store without an `ensureIdentity()`
     * first, so a store that throws — or no store at all, whose
     * deref throws in place (HB-702 addendum 3) — surfaces as a
     * structured `signal/store-failed`, never a raw host error.
     */
    private loadSenderKeyStateWrapped;
    /** Persist a sender-key state with the same HB-702 wrapping as the load above. */
    private saveSenderKeyStateWrapped;
    /**
     * HB-695 addendum 8: load the fallback chain retained beside
     * the current one. A corrupt fallback never blocks the paths
     * that do not need it — a distribution heals it by
     * overwriting the slot, and a ciphertext for the current
     * chain never reads it — so corruption is reported as a
     * peeked key id plus the load verdict, for the caller to
     * surface only when the artefact in hand names that chain.
     * A store failure still propagates: the store itself is
     * failing, not one slot's shape.
     *
     * HB-695 addendum 9: the CURRENT slot gets the same
     * peeked treatment. Asserting it inline made corruption
     * block every healing path at once — distribution
     * processing, own rotation/creation, and fallback
     * decryption all threw before reaching the artefact
     * that could replace the slot. Callers now decide per
     * path: healing paths install over the corrupt slot
     * (retiring its peeked id), decrypt surfaces the
     * corrupt verdict only for ciphertexts naming it.
     */
    private loadSenderKeyStatePeeked;
    private loadPreviousSenderKeyState;
    /**
     * HB-1048 addendum 2: are two same-keyId sender-key
     * states copies of ONE chain, or two different chains
     * sharing a key id (a resync fork beside the genuine
     * chain it replaced)? The HB-695 addendum 11 duplicate
     * synchronisations may only overwrite a true copy —
     * overwriting the genuine fallback chain with the fork
     * state would re-wedge the (group, sender) chain the
     * demotion just healed. Copies are chain-consistent:
     * stepping the earlier chain key to the later iteration
     * lands on the later chain key. The stepping is bounded
     * by one decrypt advance; a copy lagging further used
     * to stay unsynchronised forever (addendum 5 below
     * advances it in bounded chunks until this check can
     * prove it).
     */
    private senderKeyChainsConsistent;
    /** HB-1048 addendum 4: one key id, one signing identity — the identity gate every duplicate synchronisation shares. */
    private senderKeySameIdentity;
    /**
     * HB-1048 addendum 5: advance a lagging duplicate
     * copy toward the live chain by at most one decrypt
     * advance of chain steps, deriving the skipped keys
     * for the stepped iterations exactly as a decrypt
     * advance does (bounded store, evictions noted).
     * Keys the live chain already consumed are pruned
     * from the copy's skipped set instead of buffered:
     * every iteration behind the live chain is either
     * still buffered there, evicted there, or consumed
     * there, and only the consumed ones would resurrect
     * a delivered message if the live slot were lost
     * before the next sync completes. Stepping the
     * copy's own chain key is chain-local, so a genuine
     * chain sharing the key id (the addendum 2 fork
     * case) advances as itself, never overwritten.
     */
    private advanceSenderKeyCopyToward;
    /**
     * HB-1048 addendum 5: judge one duplicate-slot
     * synchronisation. 'synced' — the copy is proven
     * the same chain; the caller overwrites its slot
     * with the live state. 'advanced' — the copy lagged
     * past the consistency bound and was stepped toward
     * the live chain (mutated in place); the caller
     * persists the advanced copy so the next sync
     * resumes closer instead of re-proving from the
     * frozen position forever. 'left' — a different
     * identity, or a copy not behind the live chain:
     * nothing may overwrite it.
     */
    private synchroniseSenderKeyCopy;
    /**
     * Walk one chain's key forward to a target iteration,
     * resuming from the furthest checkpoint this chain has
     * already walked to (fix1324, HB-1048 addendum 8): the
     * walked key at an iteration is a function of the chain
     * alone, so a walk against a target one iteration
     * further costs one step, not the whole gap again. A
     * checkpoint past the target cannot step backward and
     * is ignored for this call. Callers bound the gap by
     * MAX_DISTRIBUTION_RESYNC_STEPS before calling. With
     * abandonCheck the walk checkpoints abandonment at its
     * yield cadence (HB-1059 addendum 15) and throws
     * lock-timeout, recording progress first.
     */
    private walkSenderKeyChainKeyTo;
    /**
     * HB-1048 addendum 13 (fix1728): the full-gap same-chain
     * proof — the walk synchroniseSenderKeyCopy runs, to
     * the resync budget. senderKeyChainsConsistent proves
     * only within one chain-jump window and answers false
     * past it without proof either way; the decrypt
     * fallback gate read that false as "not a copy" and
     * let a true copy lagging further resurrect a consumed
     * iteration. A gap past the budget stays unproven
     * (false), exactly as the synchronisation leaves it.
     */
    private senderKeyChainsProvenSameChain;
    /**
     * HB-695 addenda 7/8: retire a sender-key id whose chain has
     * left both slots, now that the replacement is durable. One
     * retry; a still-failing retirement is surfaced on the host
     * seam, never thrown — the distribution itself was accepted
     * and stored, and failing it here would misreport a landed
     * rotation.
     */
    private retireReplacedSenderKeyId;
    processGroupDistribution(groupId: string, senderId: string, distributionMessage: Uint8Array): Promise<void>;
    /**
     * fix1344 (HB-1048 addendum 9): the heal-arm and
     * ancestor-promotion verification walks take the same
     * bounded refusal memo and walk cache the
     * same-signing-key arm already had (addenda 3/7) — an
     * identical distribution re-ran up to
     * MAX_DISTRIBUTION_RESYNC_STEPS of HMAC steps per
     * redelivery at those two sites. The memo key names
     * both sides' iteration, chain key and signing key,
     * so only the identical (distribution, stored chain)
     * pair is answered from the memo; any advance of
     * either side re-verifies.
     */
    private distributionRefusalMemoHit;
    /**
     * HB-1048 addendum 10: the furthest cached walk of this
     * exact chain at or below the target iteration — a new
     * target resumes from it instead of re-walking the
     * shared prefix from the stored chain (the
     * senderKeySyncWalks checkpoint pattern, fix1324).
     * Walk keys end `:<fromIteration>:<fromChainKeyHex>:<toIteration>`
     * under every arm's prefix, so the chain identity is
     * matched on those trailing segments. The resumed
     * entry's recency refreshes like a hit.
     */
    private distributionWalkResume;
    /**
     * HB-1048 addendum 10: record one ladder rung (every
     * 4096 walked steps and at the walk's end) so later
     * targets resume near their iteration.
     */
    private noteDistributionWalkRung;
    private noteDistributionRefusal;
    /**
     * fix1344: one chain-key verification walk, served
     * from the bounded walk cache when this (earlier
     * chain, target iteration) pair was already walked.
     * The cache stores only the walked chain key; the
     * caller still judges its own later chain key
     * against it.
     */
    private walkChainKeyCached;
    /**
     * Merge a re-delivered distribution into the stored chain it
     * names (same key id): the signing identity must match, the
     * iteration must not roll back, and the (iteration, chainKey)
     * pair must be consistent with the stored chain — the merged
     * skipped keys and eviction watermark land on `state`, ready
     * to persist. Shared by the current-chain redelivery and the
     * HB-695 addendum 8 fallback-chain promotion, so both slots
     * apply one redelivery discipline.
     */
    private mergeRedeliveredDistribution;
    private processGroupDistributionLocked;
    /**
     * HB-695 addendum 15: mark a retired-id slot owed an
     * overwrite inside the 1,000-key budget every sibling
     * memo keeps, evicting the oldest mark past the cap. An
     * evicted mark loses its next heal attempt only: the
     * distribution still proceeds on the in-memory list, and
     * a later rotation's merged-list persist overwrites the
     * slot regardless of the mark.
     */
    private noteRetiredSlotHealOwed;
    /**
     * HB-695 addendum 12: overwrite a shape-corrupt retired-id
     * slot with the merged in-memory list, once the healing
     * distribution's state save has landed. Best-effort with
     * one retry and the host seam — the distribution itself
     * already landed, and a still-failing overwrite leaves
     * the owed mark for the next distribution to retry.
     */
    private healRetiredSlotIfOwed;
    /**
     * The retired sender-key ids for a state key, hydrated from
     * the store's durable slot on first use (HB-695 addendum 2).
     * Load-side shape validation mirrors the pre-key slots
     * (HB-625 addendum 3): a host store returning strings or other
     * shapes is rejected here, before the values feed a membership
     * check, and store failures surface as structured SignalErrors
     * (HB-702), never raw host errors.
     */
    private retiredSenderKeyIdsFor;
    /** Remember a replaced sender-key id so a stale copy of its distribution is rejected later (HB-695). */
    private noteRetiredSenderKeyId;
    /** Merge one tombstone into an address map: counters only advance, whole-chain only widens. */
    private mergePruneTombstone;
    /** The tombstone map for an address, creating it inside the overall address budget. */
    private tombstoneMapFor;
    /**
     * fix1346: the tombstone map for an address WITHOUT
     * creating one — a read for an address with no
     * tombstones must not spend an address-budget slot
     * (an empty map created by a single decrypt pushed a
     * hot address's real tombstones out of the budget).
     * A hit still refreshes recency: the read is a use.
     */
    private tombstoneMapPeek;
    /**
     * HB-627 addendum 9: record what a record prune evicted. The
     * in-memory merge is synchronous (the next decrypt's
     * pre-check consults it); persistence through the store's
     * optional slot is best-effort behind it — a failing slot
     * surfaces on the host seam, never into the session save
     * that reported the evictions.
     */
    private noteSessionPruneEvictions;
    private persistSessionPruneTombstones;
    private writeSessionPruneTombstones;
    /**
     * HB-627 addendum 9: the tombstones for an address, hydrated
     * from the store's durable slot on first use (the HB-695
     * pattern). A failed load leaves the address un-hydrated so
     * the next call retries; the in-memory map answers meanwhile.
     */
    private sessionPruneTombstonesFor;
    /** Mark an address's tombstones hydrated, keeping the memo bounded like the retired-id memo. */
    private markTombstonesHydrated;
    /**
     * HB-627 addendum 34 (fix1720): surface a tombstone slot
     * load failure on the host seam, once per address per
     * failure episode. The shape-corrupt facet of this slot
     * already seams and heals (addenda 14/31), but a load
     * that THREW degraded silently: the address stayed
     * un-hydrated, classification answered from an empty
     * map, and a never-delivered pruned-chain message read
     * as replayed-message — acked silently by the message
     * layer — instead of the receipt-drawing
     * corrupt-skipped-key, for as long as the store fault
     * lasted, with no trace anywhere. Classification and
     * the per-decrypt hydration retry are unchanged; only
     * the silence is gone.
     */
    private noteTombstoneLoadFailure;
    /** One sender-key chain step: message key for the current position, then advance. */
    private stepChain;
    private messageKeysFor;
    encryptForGroup(groupId: string, plaintext: Uint8Array): Promise<Uint8Array>;
    private encryptForGroupLocked;
    private decodeGroupMessage;
    decryptFromGroup(groupId: string, senderId: string, body: Uint8Array): Promise<Uint8Array>;
    private decryptFromGroupLocked;
    /**
     * Decrypt one group envelope under a validated sender-key
     * state and persist the advanced chain to the slot it came
     * from — the current slot or the HB-695 addendum 8 fallback
     * slot. The state is the guard's one-read snapshot (HB-559,
     * HB-1004 addendum 43): the skipped-key splice and chain
     * advance run before the decrypt, and a failed decrypt
     * throws without saving — mutating the stored object in
     * place would already have consumed the key, making the
     * genuine message unretryable.
     */
    private decryptWithSenderKeyState;
}
//# sourceMappingURL=engine-provider.d.ts.map