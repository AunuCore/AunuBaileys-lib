/** Recorded backoff shape: 1 s base, doubling, 30 s cap. */
export declare const RECONNECT_BASE_DELAY_MS = 1000;
export declare const RECONNECT_MAX_DELAY_MS = 30000;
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
    /** Caller predicate marking a close as logged-out. The tree records no logout code, so this decision stays with the host. */
    isLoggedOutClose?: (info: ReconnectCloseInfo) => boolean;
    /** Optional attempt budget (local option, sanitised). Absent means the manager keeps retrying until dispose or a logged-out close. */
    maxAttempts?: number;
    /** Injectable wait; tests pass an instant or scripted one. Defaults to a real timer owned by the instance. */
    sleep?: (ms: number) => Promise<void>;
}
export interface ReconnectManager {
    start(): Promise<void>;
    dispose(): Promise<void>;
    /** Number of connect attempts started in the current run. */
    readonly attempts: number;
    /** True between start() and give-up/dispose. */
    readonly running: boolean;
}
/** Create a reconnect manager over a caller-supplied socket factory (recorded surface, entry D). */
export declare const createReconnectManager: (options: ReconnectManagerOptions) => ReconnectManager;
//# sourceMappingURL=reconnect-manager.d.ts.map