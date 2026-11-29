import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export type PrivacyCategory = 'readreceipts' | 'last' | 'online' | 'profile' | 'status' | 'groupadd' | 'calladd' | 'messages';
export declare class PrivacyService implements DomainService {
    private readonly bus?;
    readonly name = "privacy";
    private readonly iq;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap> | undefined);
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