import type { CiphertextKind, OwnPreKeyBundle, PeerPreKeyBundle, PreKeyRecord, SignalProvider, SignedPreKeyRecord } from './provider.js';
import type { SignalStore } from './signal-store.js';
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
     * Highest one-time pre-key id this provider has minted or observed
     * in the store (HB-528 addendum facet 2). The engine deletes a
     * one-time pre-key after a successful pkmsg decrypt, so the stored
     * max can SHRINK below an id already published in an earlier
     * bundle; allocating from the stored max alone would re-mint that
     * id with different material while the old bundle is still out
     * there, and a peer building a session from the stale bundle
     * encrypts to a private key the store no longer holds. The mark
     * only ever advances, and it is in-memory per provider instance —
     * a fresh instance re-seeds it from the store on first use.
     */
    private oneTimePreKeyHighWater;
    constructor(store?: SignalStore);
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