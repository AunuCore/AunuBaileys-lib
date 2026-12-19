import type { GroupSenderKeyHolders, PreKeyRecord, SignedPreKeyRecord } from './provider.js';
import { type SenderKeyState, type SessionPruneTombstone, type SignalStore, type SignalStoreKeyType, type StoredIdentityKeyPair } from './signal-store.js';
/**
 * Which collection an eviction came from. The event carries the kind
 * and the key only — never the evicted value, which is key material
 * (a session blob, a pre-key pair) and must not leak into a log.
 */
export type SignalStoreEvictionKind = 'preKey' | 'signedPreKey' | 'session' | 'peerIdentity' | 'senderKey' | 'messageSecret';
export interface SignalStoreEviction {
    kind: SignalStoreEvictionKind;
    key: string | number;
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
    onEvict?: (eviction: SignalStoreEviction) => void;
}
export declare class InMemorySignalStore implements SignalStore {
    private readonly onEvict;
    private readonly evictionCountsByKind;
    private identity;
    private registration;
    private preKeyHighWater;
    private readonly preKeys;
    private readonly signedPreKeys;
    private readonly sessions;
    private readonly peerIdentities;
    private readonly senderKeyStates;
    private readonly retiredSenderKeyIds;
    private readonly groupSenderKeyHolders;
    private readonly sessionPruneTombstones;
    private readonly messageSecrets;
    private readonly signedPreKeyIdentityStamps;
    constructor(options?: InMemorySignalStoreOptions);
    /**
     * Capacity evictions so far, per collection kind. A read-only
     * snapshot for hosts that poll instead of registering a hook.
     */
    evictionCounts(): Record<SignalStoreEvictionKind, number>;
    private notifyingEvictions;
    private evictionNoticeSuppressed;
    private lastNotifiedEvictedValues;
    private isRescueHop;
    private noteEvictions;
    loadIdentity(): Promise<StoredIdentityKeyPair | undefined>;
    saveIdentity(identity: StoredIdentityKeyPair): Promise<void>;
    loadRegistrationId(): Promise<number | undefined>;
    saveRegistrationId(registrationId: number): Promise<void>;
    loadPreKey(keyId: number): Promise<PreKeyRecord | undefined>;
    savePreKey(record: PreKeyRecord): Promise<void>;
    removePreKey(keyId: number): Promise<void>;
    preKeyIds(): Promise<number[]>;
    private assertStoredSignedPreKeySignature;
    loadSignedPreKey(keyId?: number): Promise<SignedPreKeyRecord | undefined>;
    saveSignedPreKey(record: SignedPreKeyRecord): Promise<void>;
    /** HB-864: enumerate the stored signed pre-key ids instead of probing. */
    signedPreKeyIds(): Promise<number[]>;
    /** HB-890: enumerate the stored session addresses for a reseed sweep. */
    sessionAddresses(): Promise<string[]>;
    /** HB-890: enumerate the pinned peer identifiers for a reseed sweep. */
    peerIdentityIds(): Promise<string[]>;
    loadPreKeyHighWater(): Promise<number | undefined>;
    savePreKeyHighWater(mark: number): Promise<void>;
    loadSession(address: string): Promise<string | undefined>;
    removeSession(address: string): Promise<void>;
    removePeerIdentity(identifier: string): Promise<void>;
    saveSession(address: string, serialized: string): Promise<void>;
    loadPeerIdentity(identifier: string): Promise<Uint8Array | undefined>;
    savePeerIdentity(identifier: string, identityKey: Uint8Array): Promise<void>;
    /** HB-975 addendum 60: enumerate the stored sender-key state keys for a migration emptiness proof. */
    senderKeyStateKeys(): Promise<string[]>;
    private messageSecretKey;
    saveMessageSecret(chatId: string, messageId: string, secret: Uint8Array, expiresAtMs?: number): Promise<void>;
    loadMessageSecret(chatId: string, messageId: string): Promise<Uint8Array | undefined>;
    removeMessageSecret(chatId: string, messageId: string): Promise<void>;
    listIds(type: SignalStoreKeyType): Promise<string[]>;
    loadSenderKeyState(stateKey: string): Promise<SenderKeyState | undefined>;
    saveSenderKeyState(stateKey: string, state: SenderKeyState): Promise<void>;
    loadRetiredSenderKeyIds(stateKey: string): Promise<number[] | undefined>;
    saveRetiredSenderKeyIds(stateKey: string, keyIds: number[]): Promise<void>;
    loadGroupSenderKeyHolders(groupId: string): Promise<GroupSenderKeyHolders | undefined>;
    saveGroupSenderKeyHolders(groupId: string, holders: GroupSenderKeyHolders): Promise<void>;
    loadSessionPruneTombstones(address: string): Promise<SessionPruneTombstone[] | undefined>;
    saveSessionPruneTombstones(address: string, tombstones: SessionPruneTombstone[]): Promise<void>;
}
//# sourceMappingURL=memory-store.d.ts.map