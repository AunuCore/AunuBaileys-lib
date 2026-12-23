import { type IdentityMap } from '../identity/identity.js';
import { type Credentials, type CredsStore } from '../kernel/session/creds.js';
import type { PreKeyRecord, SignedPreKeyRecord } from '../signal/provider.js';
import { type SenderKeyState, type SignalStore } from '../signal/signal-store.js';
export type MigrationComponentStatus = 'moved' | 'rejected' | 'lost-accepted';
export interface MigrationComponentReport {
    component: string;
    status: MigrationComponentStatus;
    detail: string;
    sourceFile?: string;
}
export interface MigratedSession {
    /** v3 peer address form: `name.device`, the device always explicit (a missing device means device 1). */
    address: string;
    serialized: string;
}
export interface MigratedPeerIdentity {
    identifier: string;
    identityKey: Uint8Array;
}
export interface MigratedSenderKey {
    stateKey: string;
    state: SenderKeyState;
}
export interface MigratedAppStateSyncKey {
    /** Key id as standard base64, re-encoded from keyIdBytes (the source file name carries it filename-escaped). */
    keyId: string;
    keyIdBytes: Uint8Array;
    keyData: Uint8Array;
}
export interface MigratedAppStateSyncVersion {
    collection: string;
    version?: number;
    serialized: string;
}
export interface MigratedLidMapping {
    pnJid: string;
    lidJid: string;
}
export interface MigrationResult {
    creds: Credentials;
    /**
     * The predecessor's next one-time pre-key id, when its creds
     * carried a usable counter (HB-966): the highest id the legacy
     * life already ISSUED is `nextPreKeyId - 1`, including ids whose
     * pre-key files no longer exist, so `applyMigration` seeds the
     * high-water mark from it — without it a migration whose stored
     * pre-keys were all consumed would let the provider re-mint ids
     * the legacy life already published.
     */
    nextPreKeyId?: number;
    preKeys: PreKeyRecord[];
    signedPreKey?: SignedPreKeyRecord;
    sessions: MigratedSession[];
    peerIdentities: MigratedPeerIdentity[];
    senderKeys: MigratedSenderKey[];
    /**
     * App-state sync keys and collection versions move as
     * conversion data; `applyMigration` writes them into the
     * persisted creds (`appStateSyncKeys` /
     * `appStateCollections`), the slots the client reads its
     * app-state keys from (HB-1035 addendum 39 — a migrated
     * session without them never finishes syncing and the
     * server drops it). See spec/panduan-migrasi.md.
     */
    appStateSyncKeys: MigratedAppStateSyncKey[];
    appStateSyncVersions: MigratedAppStateSyncVersion[];
    /** LID<->PN pairs; applied only when the caller supplies an IdentityMap. */
    lidMappings: MigratedLidMapping[];
    report: MigrationComponentReport[];
}
export interface MigrationTargets {
    credsStore: CredsStore;
    signalStore: SignalStore;
    identityMap?: IdentityMap;
}
export interface MigrationApplySummary {
    preKeys: number;
    signedPreKey: boolean;
    sessions: number;
    peerIdentities: number;
    senderKeys: number;
    lidMappings: number;
}
/**
 * Convert a predecessor multi-file auth-state directory into a
 * store-ready v3 migration result. Pure with respect to the v3
 * stores: nothing is written anywhere; use `applyMigration` to apply
 * the result. Fatal credential problems throw a KernelError with a
 * stable `migration/*` code; per-entity problems land in the report.
 */
export declare const convertLegacyAuthState: (sourceDir: string) => Promise<MigrationResult>;
export declare const applyMigration: (result: MigrationResult, targets: MigrationTargets) => Promise<MigrationApplySummary>;
//# sourceMappingURL=convert.d.ts.map