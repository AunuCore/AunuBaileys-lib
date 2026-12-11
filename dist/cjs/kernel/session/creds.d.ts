import type { KeyPairBytes } from './crypto.js';
/** Key material as a host may supply it: raw bytes, or a base64 string. */
export type KeyMaterialInput = Uint8Array | string;
export interface RawKeyPair {
    public: KeyMaterialInput;
    private: KeyMaterialInput;
}
export interface RawCredentials {
    identityKey: RawKeyPair;
    noiseKey: RawKeyPair;
    registrationId: number;
    me?: {
        id: string;
        name?: string;
    };
    advSecretKey?: KeyMaterialInput;
    /** Opaque server-issued account details blob, kept byte-exact. */
    accountDetails?: Uint8Array;
    /** Provisional pairing-code state (spec/catalog-fragments/p2-pairing.md): present only while a pairing-code request is pending, and always rolled back from a snapshot when that request ends without registration. */
    pairingCode?: string;
    pairingEphemeralKeyPair?: RawKeyPair;
    pairingCodeRef?: Uint8Array;
    pairingCodeGeneratedAt?: number;
}
export interface Credentials {
    identityKey: KeyPairBytes;
    noiseKey: KeyPairBytes;
    registrationId: number;
    me?: {
        id: string;
        name?: string;
    };
    advSecretKey?: Buffer;
    accountDetails?: Uint8Array;
    /** Provisional pairing-code state; see RawCredentials. Never present on registered credentials. */
    pairingCode?: string;
    pairingEphemeralKeyPair?: KeyPairBytes;
    pairingCodeRef?: Buffer;
    pairingCodeGeneratedAt?: number;
}
/**
 * Normalize one piece of key material to a Buffer of exactly
 * `expectedLength` bytes. Accepts Buffer/Uint8Array or a base64 string;
 * anything else — or a wrong length after decoding — is a descriptive
 * SessionError, never a silent coercion.
 */
export declare const normalizeKeyMaterial: (input: KeyMaterialInput, expectedLength: number, label: string) => Buffer;
/**
 * THE normalization boundary. Converts host-supplied raw credentials into
 * validated Credentials, or throws a descriptive SessionError naming the
 * offending field. Partial restores fail here, loudly, instead of deep
 * inside the handshake.
 */
export declare const normalizeCredentials: (raw: RawCredentials) => Credentials;
/** Deep-copies validated credentials so snapshots cannot be mutated through the original. */
export declare const snapshotCredentials: (creds: Credentials) => Credentials;
/** Persistence boundary for credentials. Implementations must store atomically. */
export interface CredsStore {
    load(): Promise<Credentials | undefined>;
    save(creds: Credentials): Promise<void>;
    clear(): Promise<void>;
}
/**
 * The persistent shape of the pairing attempt window (spec
 * pairing-state-machine.md Bagian 9/10): how many attempts the running
 * window has consumed and when it started. Kept beside the credentials
 * — the budget is per creds identity — but separate from the credential
 * material itself, which the normalization boundary above owns.
 */
export interface PairingAttemptWindow {
    attempts: number;
    windowStartedAt: number;
}
/**
 * Optional companion contract for a CredsStore that also persists the
 * pairing attempt window, so the attempt budget survives a process
 * restart (spec Bagian 9/10). Stores that do not implement it simply
 * leave the budget in-memory for the life of the process.
 */
export interface PairingWindowStore {
    loadPairingWindow(): Promise<PairingAttemptWindow | undefined>;
    savePairingWindow(window: PairingAttemptWindow): Promise<void>;
    clearPairingWindow(): Promise<void>;
}
/**
 * HB-907 addendum 1: how far ahead of the local clock a pairing
 * window start may sit before it counts as corrupt rather than
 * clock skew. A start years in the future (persisted under a skewed
 * clock that was later corrected, a hand-written or corrupt record)
 * used to be accepted by both bundled stores, after which the
 * HB-732 monotonic guard silently dropped every real save — and
 * the clamped snapshot a restarted machine persists — as stale,
 * re-latching `failed` on every restart forever. Saves carrying a
 * far-future start are refused, and a stored far-future start is
 * treated as absent by the monotonic guard (the HB-860 pattern:
 * overwriting is the recovery), so a real or clamped save lands.
 */
export declare const PAIRING_WINDOW_MAX_FUTURE_SKEW_MS: number;
export declare const isFarFuturePairingWindowStart: (windowStartedAt: number, now?: number) => boolean;
/**
 * In-memory CredsStore. Saves and loads pass through snapshot copies, so a
 * caller mutating its own object can never corrupt the stored state, and
 * rollback is always "save the previous snapshot again".
 */
export declare class MemoryCredsStore implements CredsStore, PairingWindowStore {
    private stored;
    private pairingWindow;
    loadPairingWindow(): Promise<PairingAttemptWindow | undefined>;
    savePairingWindow(window: PairingAttemptWindow): Promise<void>;
    clearPairingWindow(): Promise<void>;
    load(): Promise<Credentials | undefined>;
    save(creds: Credentials): Promise<void>;
    clear(): Promise<void>;
}
//# sourceMappingURL=creds.d.ts.map