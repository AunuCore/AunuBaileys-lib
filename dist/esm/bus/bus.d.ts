export type BusHandler<T> = (payload: T) => void | Promise<void>;
export type BusErrorHook<Events> = (error: unknown, event: keyof Events) => void;
export declare class TypedBus<Events extends Record<string, unknown>> {
    private readonly onListenerError?;
    private readonly handlers;
    private disposed;
    /** Number of listener failures swallowed because no error hook was set. */
    listenerErrorCount: number;
    constructor(onListenerError?: BusErrorHook<Events> | undefined);
    /**
     * HB-975 addendum 62: the event-shape half of the
     * registration verdict, shared by emit/listenerCount — an
     * invalid event name at emit time (a typo'd or null event
     * from a JS host) used to vanish silently, and
     * listenerCount(null) answered 0 as if the name were real.
     */
    private assertEvent;
    /** HB-975 addendum 11: an event name is a non-empty string and a handler is a function — anything else registered a dead listener that listenerCount reported as live. HB-1004 addendum 215: the handler verdict probes liveness — a revoked callable Proxy registered as a listener that never ran while listenerCount reported it live. */
    private assertRegistration;
    get isDisposed(): boolean;
    /** Subscribe; returns an unsubscribe function. */
    on<K extends keyof Events>(event: K, handler: BusHandler<Events[K]>): () => void;
    off<K extends keyof Events>(event: K, handler: BusHandler<Events[K]>): void;
    /**
     * Emit to a snapshot of the current handlers; listener failures are
     * isolated. Snapshot semantics cover unsubscribes mid-emit, but
     * dispose() is the terminal lifecycle switch: once a handler
     * disposes the bus, no further handler runs on it.
     */
    emit<K extends keyof Events>(event: K, payload: Events[K]): void;
    listenerCount<K extends keyof Events>(event?: K): number;
    /** Remove every listener and refuse new subscriptions. Idempotent. */
    dispose(): void;
    private reportError;
}
//# sourceMappingURL=bus.d.ts.map