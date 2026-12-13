export interface DomainService {
    readonly name: string;
    start(): void | Promise<void>;
    dispose(): void | Promise<void>;
}
export interface ServiceFault {
    service: string;
    phase: 'start' | 'dispose';
    error: unknown;
}
export declare class ServiceHost {
    private readonly services;
    private readonly registeredObjects;
    private readonly registeredPairs;
    private started;
    private startRun;
    private disposeRun;
    /**
     * Bumped every time a dispose run begins. A start run captures the
     * generation it started under; a service whose start() resolves after
     * a dispose began is never recorded as running — the dispose run
     * already snapshotted without it, so the start run disposes it
     * itself instead of leaking a service no later dispose will reach.
     */
    private generation;
    /**
     * Register a service. Registration stays open after startAll(): a
     * service registered late is pending — it is never started implicitly
     * and starts on the next startAll() call.
     */
    register(service: DomainService): void;
    /**
     * Start every not-yet-running service in registration order; faults are
     * collected, not thrown. Already-running services are never restarted,
     * and a call made while a start run is in flight joins that run instead
     * of starting the same services a second time. A call made while a
     * dispose run is in flight waits for the dispose to finish first, so
     * a service cannot start mid-dispose and escape the dispose snapshot.
     */
    startAll(): Promise<ServiceFault[]>;
    private runStartAll;
    /**
     * Dispose started services in reverse order; faults are collected, not
     * thrown. Idempotent, and concurrent calls join one run instead of
     * disposing the same services twice.
     */
    disposeAll(): Promise<ServiceFault[]>;
    private runDisposeAll;
    get runningCount(): number;
}
//# sourceMappingURL=host.d.ts.map