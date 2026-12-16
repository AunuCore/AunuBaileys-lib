import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export type PrivacyCategory = 'readreceipts' | 'last' | 'online' | 'profile' | 'status' | 'groupadd' | 'calladd' | 'messages';
export declare class PrivacyService implements DomainService {
    readonly name = "privacy";
    private readonly iq;
    /**
     * HB-631 addendum 6: the disposed latch — dispose()
     * was a no-op, so every privacy query and the
     * settings emit still departed from a disposed
     * service (the groups/chats shape).
     */
    private disposedFlag;
    private assertLive;
    /**
     * The bus emit snapshot bound once at construction
     * (HB-1004 addendum 268): setPrivacy used to read a
     * fresh `emit` off the host bus after its iq had
     * already landed on the server, so a throwing emit
     * reported failure for a write that had taken effect
     * (and a rejecting one orphaned). The emit now goes
     * through this snapshot, isolated from the verdict.
     */
    private readonly busEmit;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap>);
    private lifecycleEpoch;
    start(): void;
    dispose(): void;
    fetchPrivacySettings(): Promise<Record<string, string>>;
    setPrivacy(category: PrivacyCategory, value: string): Promise<void>;
    setReadReceiptsPrivacy(value: string): Promise<void>;
    setLastSeenPrivacy(value: string): Promise<void>;
    setOnlinePrivacy(value: string): Promise<void>;
    setProfilePicturePrivacy(value: string): Promise<void>;
    setStatusPrivacy(value: string): Promise<void>;
    setGroupsAddPrivacy(value: string): Promise<void>;
    setCallPrivacy(value: string): Promise<void>;
    fetchMexPrivacySettings(): Promise<never>;
    setMexPrivacySetting(): Promise<never>;
    updateMexPrivacyContactList(): Promise<never>;
    getMexPrivacyContactList(): Promise<never>;
    updateTextStatus(): Promise<never>;
    getTextStatusList(): Promise<never>;
    updateUserStatus(): Promise<never>;
}
//# sourceMappingURL=privacy.d.ts.map