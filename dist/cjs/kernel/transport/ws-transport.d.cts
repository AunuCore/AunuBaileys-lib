import { type BackoffOptions, type Transport, type TransportCloseInfo, type TransportState } from './transport.js';
export interface WsTransportOptions {
    url: string;
    headers?: Record<string, string>;
    /** Abort a connect attempt that has not opened within this budget. Default 30s. */
    connectTimeoutMs?: number;
    /** Send protocol-level pings at this interval; 0 disables. Default 0. */
    keepAliveMs?: number;
    /** When set, unexpected closes schedule a deterministic-backoff reconnect. */
    reconnect?: BackoffOptions | false;
}
type Handler<T> = (value: T) => void;
export declare class WsTransport implements Transport {
    private readonly options;
    private socket;
    private _state;
    private connectTimer;
    private keepAliveTimer;
    private readonly reconnectTimer;
    private readonly dataHandlers;
    private readonly closeHandlers;
    private readonly errorHandlers;
    private disposed;
    private closeExpected;
    private lastAttemptFailed;
    /** Last moment the peer proved liveness (any inbound message or a pong). */
    private lastActivityAt;
    constructor(options: WsTransportOptions);
    get state(): TransportState;
    connect(): Promise<void>;
    send(data: Uint8Array): void;
    sendTracked(data: Uint8Array): Promise<void>;
    close(): Promise<void>;
    dispose(): void;
    onData(handler: Handler<Uint8Array>): () => void;
    onClose(handler: Handler<TransportCloseInfo>): () => void;
    onError(handler: Handler<Error>): () => void;
    /** Number of currently registered external handlers (lifecycle assertions in tests). */
    get handlerCount(): number;
    /** Delay the reconnect policy would use for the next attempt (diagnostics/tests). */
    nextReconnectDelay(): number;
    private startKeepAlive;
    private stopKeepAlive;
    private clearConnectTimer;
    private emitError;
    /** Notify close subscribers, then engage the reconnect policy for an unexpected close. */
    private emitClose;
}
export {};
//# sourceMappingURL=ws-transport.d.ts.map