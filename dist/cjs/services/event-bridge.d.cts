import type { TypedBus } from '../bus/bus.js';
import type { ClientEventMap } from '../client/client.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export declare class ClientEventBridge implements DomainService {
    private readonly clientBus;
    private readonly serviceBus;
    readonly name = "event-bridge";
    private readonly offs;
    constructor(clientBus: TypedBus<ClientEventMap>, serviceBus: TypedBus<ServiceEventMap>);
    start(): void;
    dispose(): void;
}
//# sourceMappingURL=event-bridge.d.ts.map