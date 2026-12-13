import type { TypedBus } from '../bus/bus.js';
import type { ClientEventMap } from '../client/client.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export declare class ClientEventBridge implements DomainService {
    private readonly clientBus;
    private readonly serviceBus;
    readonly name = "event-bridge";
    /** Live unsubscribe handles by client event, committed atomically by start(). */
    private readonly subs;
    /** True only while start() has committed; handlers of a retained (leaked) subscription stay inert while false. */
    private active;
    constructor(clientBus: TypedBus<ClientEventMap>, serviceBus: TypedBus<ServiceEventMap>);
    /** Subscribe one client event through a pinned, guarded read of the bus slot. */
    private subscribe;
    /** Run one unsubscribe in isolation; true when it released. */
    private release;
    start(): void;
    dispose(): void;
}
//# sourceMappingURL=event-bridge.d.ts.map