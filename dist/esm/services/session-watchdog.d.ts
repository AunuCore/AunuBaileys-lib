import type { TypedBus } from '../bus/bus.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export interface SessionWatchdogOptions {
    bus: TypedBus<ServiceEventMap>;
    /** Silence after which a connected, healthy session is reported deaf. Default: 10 minutes. */
    quietAfterMs?: number;
    /** Interval between automatic checks while started. Default: 30 seconds. */
    checkIntervalMs?: number;
    /** Host probe: is the transport currently connected? Default: always true. */
    isConnected?: () => boolean;
    /** Host probe: is the session currently healthy? Default: always true. */
    isHealthy?: () => boolean;
    /** Clock, injectable for tests. Default: Date.now. */
    now?: () => number;
}
export interface SessionWatchdogState {
    lastInboundAt: number;
    quietForMs: number;
    running: boolean;
    firedForEpisode: boolean;
}
export declare const DEFAULT_SESSION_WATCHDOG_QUIET_AFTER_MS: number;
export declare const DEFAULT_SESSION_WATCHDOG_CHECK_INTERVAL_MS: number;
export declare class SessionWatchdogService implements DomainService {
    readonly name = "session-watchdog";
    private readonly emit;
    private readonly quietAfterMs;
    private readonly checkIntervalMs;
    private readonly isConnected;
    private readonly isHealthy;
    private readonly nowFn;
    private readonly shared;
    /** The bus this watchdog's episode rides, kept so the last dispose can retire it (HB-795 addendum 55). */
    private readonly episodeBus;
    private timer;
    /** HB-676 addendum 140: sequence of recovered reports this instance emitted; an async rejection re-arms only while its own report is still the latest. */
    private recoveredEmitSeq;
    private disposed;
    constructor(options: SessionWatchdogOptions);
    start(): void;
    dispose(): void;
    /** Record inbound activity: re-arms the episode and closes a fired one with one 'recovered' report. */
    markInbound(): void;
    /** One synchronous check; returns true exactly when it emitted a deaf report. */
    checkNow(): boolean;
    getState(): SessionWatchdogState;
    private safeNow;
}
//# sourceMappingURL=session-watchdog.d.ts.map