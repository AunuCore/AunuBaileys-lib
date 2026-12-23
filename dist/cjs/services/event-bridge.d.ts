import type { TypedBus } from '../bus/bus.js';
import type { ClientEventMap } from '../client/client.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export declare class ClientEventBridge implements DomainService {
    private readonly clientBus;
    readonly name = "event-bridge";
    /** Live unsubscribe handles by client event, committed atomically by start(). */
    private readonly subs;
    /** True only while start() has committed; handlers of a retained (leaked) subscription stay inert while false. */
    private active;
    /** Handles whose async release ack has not settled yet (fix1923). */
    private readonly pendingReleases;
    /**
     * The service-bus emit snapshot bound once at construction
     * (HB-676 addendum 98): handlers used to read a fresh `emit`
     * off the host bus per event, so a flipping or throwing emit
     * getter — or an emit that itself threw — escaped the bridge
     * handler raw, and an async host emit orphaned its
     * rejection. Every forward now goes through this snapshot
     * with the same isolation the messages service applies at
     * its busEmit sites: a synchronous throw loses the event
     * only, and whatever the emit returns is settled.
     */
    private readonly serviceEmit;
    constructor(clientBus: TypedBus<ClientEventMap>, serviceBus: TypedBus<ServiceEventMap>);
    /** Forward one service event through the bound snapshot, isolated (HB-676 addendum 98). */
    private forward;
    /** Subscribe one client event through a pinned, guarded read of the bus slot. */
    private subscribe;
    /** Run one unsubscribe in isolation; true when it released. */
    private release;
    start(): void;
    dispose(): void;
}
//# sourceMappingURL=event-bridge.d.ts.map