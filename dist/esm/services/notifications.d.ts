import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export interface NotificationsOptions {
    /** Called with the collection name when an app-state sync mark reports it dirty. */
    onAppStateDirty?: (collection: string) => void;
}
export declare class NotificationsService implements DomainService {
    private readonly port;
    private readonly bus?;
    private readonly options;
    readonly name = "notifications";
    private readonly offs;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap> | undefined, options?: NotificationsOptions);
    start(): void;
    dispose(): void;
    private handle;
    private sendAck;
    private parse;
    private parseGroupNotification;
    private parseAccountSync;
}
//# sourceMappingURL=notifications.d.ts.map