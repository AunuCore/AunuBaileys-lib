import type { CiphertextKind, OwnPreKeyBundle, PeerPreKeyBundle, PreKeyRecord, SignalProvider, SignedPreKeyRecord } from './provider.js';
import type { SignalStore } from './signal-store.js';
export interface EngineSignalProviderOptions {
    /** Bound per serialised operation and for identity bootstrap, in ms. Default: 30000. */
    operationTimeoutMs?: number;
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
    /**
     * Serialises engine calls that run under a device hint
     * (HB-612/HB-618). The per-peer chains above key by address, so
     * operations for DIFFERENT peers may run concurrently — a single
     * hint field on the storage adapter would be clobbered between a
     * peer's hint-set and the engine's trust check. Hinted engine
     * calls therefore also pass through this one chain, which makes
     * the hint stable for the whole engine operation that reads it.
     * The tail never rejects, so one failed operation cannot poison
     * the next caller's hint window.
     */
    private hintChain;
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
     * optional high-water slot whenever a batch is minted (HB-528
     * facet 3), so a fresh instance over the same store re-seeds it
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
    private readonly operationTimeoutMs;
    constructor(store?: SignalStore, options?: EngineSignalProviderOptions);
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
     * Run an engine operation with the storage adapter's device hint
     * set to `deviceId`, restoring the previous hint afterwards
     * (HB-612/HB-618). The engine asks its trust question with a bare
     * peer name on the outgoing/cipher paths; the hint is what lets
     * the adapter key the staged pin by the device this operation
     * actually addresses, so staging, commit and discard all agree on
     * `name.<operation device>`.
     */
    private withPeerDeviceHint;
    /** Run `operation` after every previously queued operation for `key` settles. */
    private serializeOp;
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
    /** Identity material is generated once, through the store, then reused. */
    private ensureIdentity;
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
    private resetPeerLocked;
    private cipherFor;
    encryptForPeer(peerId: string, plaintext: Uint8Array): Promise<{
        kind: CiphertextKind;
        body: Uint8Array;
    }>;
    private encryptForPeerLocked;
    decryptFromPeer(peerId: string, kind: CiphertextKind, body: Uint8Array): Promise<Uint8Array>;
    private decryptFromPeerLocked;
    private ownSenderKeyId;
    private peerSenderKeyId;
    private encodeDistribution;
    private decodeDistribution;
    createGroupSession(groupId: string): Promise<{
        distributionMessage: Uint8Array;
        keyId: number;
    }>;
    private createGroupSessionLocked;
    processGroupDistribution(groupId: string, senderId: string, distributionMessage: Uint8Array): Promise<void>;
    private processGroupDistributionLocked;
    /** One sender-key chain step: message key for the current position, then advance. */
    private stepChain;
    private messageKeysFor;
    encryptForGroup(groupId: string, plaintext: Uint8Array): Promise<Uint8Array>;
    private encryptForGroupLocked;
    private decodeGroupMessage;
    decryptFromGroup(groupId: string, senderId: string, body: Uint8Array): Promise<Uint8Array>;
    private decryptFromGroupLocked;
}
//# sourceMappingURL=engine-provider.d.ts.map