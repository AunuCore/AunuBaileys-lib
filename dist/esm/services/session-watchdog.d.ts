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
    /**
     * Publish the 'recovered' report closing a fired
     * episode. The caller clears firedForEpisode first
     * (HB-698 addendum 29); a failed emit re-arms it so
     * the report is retried, never burned.
     */
    private emitRecovered;
    /** One synchronous check; returns true exactly when it emitted a deaf report. */
    checkNow(): boolean;
    getState(): SessionWatchdogState;
    /**
     * The episode clock (HB-1004 addendum 329): safeNow()
     * monotonicized against the episode's high-water
     * mark. A reading at or past the mark advances it and
     * ends any rollback; a reading below it is a rollback
     * — the clock freezes at the mark and advances with
     * the new domain's elapsed time (from the rollback's
     * lowest reading), so stamps never move backwards, a
     * forward correction credits only real elapsed time,
     * and a sustained rollback still measures real quiet
     * time instead of silencing the watchdog.
     */
    private effectiveNow;
    private safeNow;
}
//# sourceMappingURL=session-watchdog.d.ts.map