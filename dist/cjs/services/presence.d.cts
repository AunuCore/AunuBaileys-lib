import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export type PresenceType = 'available' | 'unavailable' | 'composing' | 'recording' | 'paused';
export declare class PresenceService implements DomainService {
    private readonly port;
    private readonly bus?;
    readonly name = "presence";
    private presenceUnsubscribe;
    private chatstateUnsubscribe;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap> | undefined);
    start(): void;
    dispose(): void;
    private handlePresence;
    private handleChatstate;
    private emitPresence;
    sendPresenceUpdate(type: PresenceType, jid?: string): Promise<void>;
    presenceSubscribe(jid: string): Promise<void>;
}
//# sourceMappingURL=presence.d.ts.map