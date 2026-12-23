/** Recorded backoff shape: 1 s base, doubling, 30 s cap. */
export declare const RECONNECT_BASE_DELAY_MS = 1000;
export declare const RECONNECT_MAX_DELAY_MS = 30000;
/** Default bound on one versionProvider() call (HB-798): mirrors the version fetch's own 10 s budget. */
export declare const RECONNECT_VERSION_TIMEOUT_MS = 10000;
/** Default bound on one factory connect() call (HB-798): mirrors the client handshake budget. */
export declare const RECONNECT_CONNECT_TIMEOUT_MS = 30000;
/** Default bound on one socket end() call (HB-798): mirrors the client flush bound for end(). */
export declare const RECONNECT_END_TIMEOUT_MS = 5000;
/** Default grace past the requested delay before an injected sleep counts as never-settling (HB-798 addendum 2): the wait bound is the delay plus this grace. */
export declare const RECONNECT_SLEEP_TIMEOUT_MS = 5000;
/** Default dangerous-close streak that triggers anti-ban waiting (HB-992). */
export declare const RECONNECT_ANTI_BAN_THRESHOLD = 3;
/** HB-992 addendum 6: the anti-ban threshold ceiling — an unbounded threshold (1e15) silently disabled anti-ban for the life of the process; the cap sits far above any streak a window can accumulate at the base backoff cadence. */
export declare const RECONNECT_ANTI_BAN_THRESHOLD_MAX = 1000;
/** Default window dangerous closes are counted over (HB-992). */
export declare const RECONNECT_ANTI_BAN_WINDOW_MS = 600000;
/** Default cooldown waited out before reconnecting resumes (HB-992). */
export declare const RECONNECT_ANTI_BAN_COOLDOWN_MS = 900000;
/**
 * HB-1053 addendum 4: server close codes that revoke the session
 * itself (unauthorized, forbidden, session replaced, logged
 * out) — the same terminal set the client's internal reconnect
 * honours. Without a host `isLoggedOutClose` predicate these
 * codes give up instead of reconnecting: a revoked session
 * replayed forever is the companion-replacement ping-pong that
 * draws bans.
 */
export declare const RECONNECT_TERMINAL_CLOSE_CODES: ReadonlySet<number>;
export interface ReconnectCloseInfo {
    unexpected?: boolean;
    code?: number;
    reason?: string;
}
export interface ReconnectConnectionInfo {
    state: string;
    reason?: string;
}
/**
 * The socket port the manager drives. `events.on` must return an
 * unsubscribe function. This is the tree's own contract, not a wire
 * shape.
 */
export interface ReconnectSocket {
    events: {
        on(event: 'close', handler: (info: ReconnectCloseInfo) => void): () => void;
        on(event: 'connection', handler: (info: ReconnectConnectionInfo) => void): () => void;
    };
    connect(): Promise<void>;
    end?(): Promise<void> | void;
}
/** Anti-ban waiting policy (HB-992); `false` disables it entirely. */
export interface ReconnectAntiBanOptions {
    /** Close codes treated as dangerous. Default [503]. */
    codes?: number[];
    /** Dangerous closes inside the window that trigger waiting. Default 3. */
    threshold?: number;
    /** Window dangerous closes are counted over, in ms. Default 600000. */
    windowMs?: number;
    /** Cooldown waited out in the loop before resuming, in ms. Default 900000. */
    cooldownMs?: number;
}
/** Surfaced to the host when the loop enters anti-ban waiting (HB-992). */
export interface ReconnectWaitingInfo {
    /** The dangerous close code that triggered the wait, when known. */
    code?: number;
    /** How long the cooldown wait lasts, in ms. */
    cooldownMs: number;
    /** Epoch ms at which the cooldown ends and reconnecting resumes. */
    resumesAt: number;
    /** Dangerous closes counted inside the window at trigger time. */
    dangerousCloses: number;
}
export interface ReconnectManagerOptions {
    /** Build one fresh socket; receives the latest known version when a provider supplied one. */
    connect: (info: {
        version?: number[];
    }) => ReconnectSocket | Promise<ReconnectSocket>;
    /** Hook run once per new socket, before its connect() is awaited (wire creds handlers etc. here). */
    onSocket?: (socket: ReconnectSocket) => void;
    /** Supplies the newest known version before each connect attempt; failures are ignored (the attempt proceeds without a version). */
    versionProvider?: () => Promise<number[] | undefined> | number[] | undefined;
    /** Called once when the manager stops reconnecting for good: a logged-out close, or the attempt budget running out. Carries the last close/failure code when one is known. */
    onGiveUp?: (code?: number) => void;
    /** Caller predicate marking a close as logged-out. When supplied it replaces the default verdict (the tree's terminal close codes 401/403/411/440, HB-1053 addendum 4) wholesale. */
    isLoggedOutClose?: (info: ReconnectCloseInfo) => boolean;
    /** Optional attempt budget (local option, sanitised). Absent means the manager keeps retrying until dispose or a logged-out close. */
    maxAttempts?: number;
    /** Bound on one versionProvider() call in ms (sanitised). A provider that never settles is treated as a failed fetch once the bound elapses — the attempt proceeds without a version instead of the loop parking forever (HB-798). Default 10000. */
    versionTimeoutMs?: number;
    /** Bound on one factory connect() call in ms (sanitised). A factory that never settles counts as a failed attempt once the bound elapses (HB-798). Default 30000. */
    connectTimeoutMs?: number;
    /** Bound on one socket end() call in ms (sanitised). Ending is best-effort: an end() that never settles is given up on at the bound, so dispose() always returns (HB-798). Default 5000. */
    endTimeoutMs?: number;
    /** Grace in ms (sanitised) past the requested delay before an injected sleep counts as never-settling: the wait bound is the delay plus this grace, and a sleep still pending at the bound breaks its contract and gives up (HB-798 addendum 2). Default 5000. */
    sleepTimeoutMs?: number;
    /** Injectable wait; tests pass an instant or scripted one. Defaults to a real timer owned by the instance. */
    sleep?: (ms: number) => Promise<void>;
    /** Anti-ban waiting policy (HB-992). Absent means the defaults; `false` disables waiting. */
    antiBan?: ReconnectAntiBanOptions | false;
    /** Called when the loop enters anti-ban waiting, with the cooldown end; reconnecting resumes automatically after it (HB-992). */
    onWaiting?: (info: ReconnectWaitingInfo) => void;
    /** Clock for the dangerous-close window and the cooldown end; tests inject one. Default Date.now. */
    now?: () => number;
}
export interface ReconnectManager {
    start(): Promise<void>;
    dispose(): Promise<void>;
    /** Number of connect attempts started in the current run. */
    readonly attempts: number;
    /** True between start() and give-up/dispose. */
    readonly running: boolean;
    /** The anti-ban cooldown currently being waited out, or undefined when not waiting (HB-992). */
    readonly waiting: ReconnectWaitingInfo | undefined;
}
/** Create a reconnect manager over a caller-supplied socket factory (recorded surface, entry D). */
export declare const createReconnectManager: (options: ReconnectManagerOptions) => ReconnectManager;
//# sourceMappingURL=reconnect-manager.d.ts.map