import { TypedBus } from '../bus/bus.js';
import { IdentityMap } from '../identity/identity.js';
import { type BinaryNode } from '../kernel/codec/index.js';
import { type Credentials, type CredsStore, type RawCredentials } from '../kernel/session/creds.js';
import { type PairingEvent, type PairingState } from '../kernel/session/pairing.js';
import { type BackoffOptions, type Transport } from '../kernel/transport/transport.js';
import { type SignalProvider } from '../signal/index.js';
import { type AppStateFetchResult } from '../services/appstate.js';
import { type TcTokenEntry, type TcTokenStorePort } from '../services/chats.js';
import type { FetchLatestVersion } from '../services/version-store.js';
import { type ClientPayloadOptions } from './payload.js';
export type ConnectionState = 'connecting' | 'open' | 'reconnecting' | 'closed';
export type ClientEventMap = {
    connection: {
        state: ConnectionState;
        reason?: string;
    };
    pairingState: {
        from: PairingState;
        to: PairingState;
        event: PairingEvent;
    };
    qr: {
        value: string;
        expiresAt?: number;
    };
    pairingCode: {
        code: string;
    };
    /** Emitted only after the creds write to the store has succeeded (spec pairing Bagian 8). Carries the redacted public view — event payloads never contain private key material or the ADV secret (spec pairing Bagian 11). */
    creds: {
        creds: PublicCredentialsView;
    };
    close: {
        unexpected: boolean;
        code?: number;
        reason?: string;
    };
    /** Outcome of a pre-key replenishment pass (HB-528): never thrown, always reported here. */
    'prekeys.upload': {
        status: 'uploaded' | 'sufficient' | 'failed';
        serverCount?: number;
        uploaded?: number;
        code?: string;
    };
    /**
     * Lifecycle of the single scheduled warm-up job (spec
     * resource-budget.md, Prewarm row): scheduled -> started -> ready |
     * failed, or cancelled before it started (reason: 'replaced' |
     * 'superseded-by-connect' | 'client-ended'). A failed warm-up
     * carries the structured error code of the attempt; the attempt
     * itself is an ordinary connect attempt, so its failure handling
     * (attempt budget, reconnect scheduling) is unchanged.
     */
    prewarm: {
        status: 'scheduled' | 'started' | 'ready' | 'failed' | 'cancelled';
        reason?: string;
        code?: string;
    };
    /**
     * HB-1035 addendum 14: outcome of a core app-state resync —
     * the collections fetched, the version each now stands at,
     * and the verified actions the fetch applied (surfaced for
     * host derivation; the core applies state itself and never
     * depends on a host patch derivation). A failed resync
     * names the collections that did not sync and the
     * structured code; the account_sync dirty-clean is withheld
     * until a resync succeeds.
     */
    'appstate-sync': {
        status: 'synced' | 'failed';
        collections: Array<{
            name: string;
            version: number;
            actions: AppStateFetchResult['collections'][number]['actions'];
        }>;
        failed: string[];
        code?: string;
    };
    /**
     * HB-1035 addendum 17: a stanza handler threw or rejected —
     * the stanza was not committed by that handler, so an
     * ackable stanza's ack is declined (the server redelivers)
     * and the failure is reported here with the structured
     * code instead of vanishing into a swallowed catch. One
     * event per failed handler invocation.
     */
    'stanza-handler-error': {
        tag: string;
        code: string;
    };
    /**
     * HB-1035 addendum 33: one app-state key-share intake
     * settled — how many entries merged into the key store
     * and how many were skipped as outside the credentials
     * domain (unusable key material, an out-of-domain
     * timestamp, an over-cap id). A share with zero usable
     * entries still refuses structured after this event;
     * a partial share lands its usable entries instead of
     * failing whole and looping on redelivery.
     */
    'appstate-key-share': {
        accepted: number;
        skipped: number;
    };
};
/**
 * HB-1035 addendum 14: one app-state sync key as the receive
 * path hands it to the core — the parsed appStateSyncKeyShare
 * entry. Key material crosses this port in-process only; it
 * is persisted through the credentials boundary and never
 * emitted on an event.
 */
export interface AppStateSyncKeyShareKey {
    keyId: Uint8Array;
    keyData: Uint8Array;
    fingerprint?: Uint8Array;
    timestamp?: number;
}
/**
 * Event-safe view of the credentials: public keys and metadata only.
 * Private keys and the ADV secret never leave through an event payload.
 */
export interface PublicCredentialsView {
    registrationId: number;
    me?: {
        id: string;
        name?: string;
    };
    identityKeyPublic: Buffer;
    noiseKeyPublic: Buffer;
    advSecretPresent: boolean;
    accountDetailsPresent: boolean;
    /** HB-1035 addendum 14: how many app-state sync keys are stored — key material itself never leaves through this view. */
    appStateSyncKeyCount: number;
}
export interface PairingChallenge {
    kind: 'qr' | 'code';
    value: string;
    expiresAt?: number;
}
/**
 * The port domain services use once the session is open. Sending before
 * `registered` is a structured SessionError, never a silent drop.
 */
/**
 * HB-1035 addenda 35/36: one participating result the
 * core fetched while answering a dirty mark, handed to
 * SessionPort.onParticipatingSync subscribers before
 * the matching clean departs. `result` is the iq
 * result stanza the fetch returned.
 */
export interface ParticipatingSync {
    kind: 'groups' | 'communities';
    result: BinaryNode;
}
export interface SessionPort {
    /** Encode, encrypt and send one stanza. Throws SessionError unless the session is open. */
    sendNode(node: BinaryNode): void;
    /**
     * Like sendNode, but the promise settles with the socket write
     * itself: it resolves only when the transport confirms the frame
     * was written, and rejects when the write fails or the transport
     * closes mid-send (HB-526). Optional on the port: transports
     * without a tracked send degrade to resolving at handoff.
     */
    sendNodeTracked?(node: BinaryNode): Promise<void>;
    /** Send an iq-style stanza and await the response stanza with the matching id. */
    query(node: BinaryNode, timeoutMs?: number): Promise<BinaryNode>;
    /**
     * Route incoming stanzas by tag; returns an unsubscribe function.
     * For ackable tags (message/notification/receipt) a handler may
     * return a promise: the core ack waits for it to settle (bounded),
     * and a promise resolving to ACK_DECLINED declines the ack so the
     * server redelivers the stanza (HB-1035 addenda 2 + 8). A handler
     * whose own pipeline is bounded but slower than the core's floor
     * declares that bound as `settleBoundMs` (HB-1035 addendum 37):
     * the ack then waits out the declared pipeline bound, so a
     * decline the pipeline reaches inside its bound still withholds
     * the ack instead of arriving after it.
     */
    onNode(tag: string, handler: (node: BinaryNode) => unknown, options?: {
        settleBoundMs?: number;
    }): () => void;
    /** Current pairing state. */
    state(): PairingState;
    readonly signal: SignalProvider;
    readonly identity: IdentityMap;
    /** The current validated credentials, if any have been loaded or issued. */
    creds(): Credentials | undefined;
    /**
     * HB-1035 addendum 14: hand the core the app-state sync keys
     * a received appStateSyncKeyShare carried. The core persists
     * them through the credentials boundary and fires the
     * app-state resync; the promise resolves only once the keys
     * are durable, so the receive path commits the share message
     * after — never before — the keys survive a restart.
     * Optional on the port: a host port without it leaves the
     * share to the ordinary message commit.
     */
    noteAppStateSyncKeyShare?(keys: readonly AppStateSyncKeyShareKey[], origin?: {
        fromSelf: boolean;
    }): Promise<void>;
    /**
     * HB-1035 addendum 26: subscribe to app-state key
     * requests the core needs sent. A resync fetch whose
     * server state names keys this client does not hold
     * reports those keyIds here (deduped per session,
     * capped); the subscriber sends an
     * appStateSyncKeyRequest protocol message to the
     * primary, whose key share then lands through
     * noteAppStateSyncKeyShare and re-fires the resync.
     * Optional on the port: without a subscriber the
     * request simply never leaves, as before.
     */
    onAppStateKeyRequest?(handler: (keyIds: readonly Uint8Array[]) => void): () => void;
    /**
     * HB-1035 addenda 35/36: subscribe to participating
     * results the core fetched while answering a dirty
     * mark. The core runs the fetch before its clean;
     * the result is handed to subscribers (the groups /
     * communities services ingest it into their caches)
     * so the clean vouches for a sync the host actually
     * received. Optional on the port: without a
     * subscriber the result simply goes nowhere, as
     * before this surface existed.
     */
    onParticipatingSync?(handler: (sync: ParticipatingSync) => void): () => void;
    /**
     * HB-1035 addendum 14: a history-sync message committed —
     * one of the recorded app-state resync triggers. Optional
     * on the port, fire-and-forget.
     */
    noteHistorySyncCommitted?(): void;
    /**
     * HB-1069: the trusted-contact token attach node for one
     * peer — a <tctoken t="..."> node carrying the stored
     * token bytes, or undefined when no live token is stored
     * (a non-regular peer included). Never throws. Optional
     * on the port: a host port without it attaches nothing,
     * exactly as before the tc-token surface existed.
     */
    buildTcTokenNode?(jid: string): Promise<BinaryNode | undefined>;
    /**
     * HB-1069: issue a fresh trusted-contact token for one
     * peer when the rolling bucket says one is due (regular
     * users only; concurrent calls for one peer share one
     * issuance). Answers whether a token was issued and
     * stored. Optional on the port, like buildTcTokenNode.
     */
    issueTcTokenIfNeeded?(jid: string): Promise<boolean>;
    /**
     * HB-1069: read one peer's stored trusted-contact token
     * for a host consumer (the VoIP plugin contract). Never
     * throws: a non-regular peer, an unreadable entry and an
     * expired token all answer undefined. Optional on the
     * port, like buildTcTokenNode.
     */
    readTcToken?(jid: string): Promise<TcTokenEntry | undefined>;
}
export interface ClientReconnectOptions {
    enabled?: boolean;
    backoff?: BackoffOptions;
}
export interface ClientOptions {
    url: string;
    credsStore?: CredsStore;
    /**
     * HB-1069: the auth key/value store the trusted-contact
     * token entries ride (the same get/set string surface an
     * AuthState exposes as its store; entries land under the
     * 'tctoken' namespace keys). With it, the client composes
     * a TcTokenManager over the store — issuance through the
     * session query, storage/issuance JID resolution through
     * the identity map — and the session port answers the
     * tc-token attach/issuance/read surface the send and
     * presence paths consume. Without it the port surface
     * answers undefined/false and sends behave as before.
     */
    tcTokenStore?: TcTokenStorePort;
    /** Seed credentials; when present they win over the store contents. Normalized through the single boundary. */
    initialCreds?: RawCredentials;
    /** Signal provider override. A host-supplied provider must be seeded from the same credentials the client loads (identity + registrationId), or its pre-key bundles will diverge from the identity the ClientHello advertises (HB-733); the DEFAULT provider is seeded from the loaded creds by the client itself. */
    signalProvider?: SignalProvider;
    transportFactory?: (url: string) => Transport;
    /**
     * Extra WebSocket upgrade headers for the DEFAULT transport
     * factory, merged over the wire default (the Origin header,
     * HB-962): a host entry wins over the default of the same name.
     * Ignored when a custom transportFactory is supplied — that
     * factory owns its headers.
     */
    headers?: Record<string, string>;
    routingInfo?: Uint8Array;
    /**
     * Announce presence 'available' at registration (and re-announce
     * when the account name lands). Default true. A host running a
     * companion that must stay unannounced (the recorded flight with
     * markOnlineOnConnect off sends no presence at login) pins false
     * (HB-1035 addendum 53).
     */
    announcePresence?: boolean;
    payloadOptions?: ClientPayloadOptions;
    /**
     * Fetch port for the latest wire application version, consulted at
     * connect time when payloadOptions.appVersion is not pinned
     * (auto-catch, HB-715 addendum). The default port reads the public
     * version source over HTTPS with a bounded timeout; tests inject a
     * stub so the suite stays offline. Resolution is monotonic and can
     * never fail the connect: failures degrade to the remembered or
     * bundled floor version.
     */
    fetchLatestVersion?: FetchLatestVersion;
    /** Which challenge channel to enter after the handshake when unregistered. Default 'scan'. */
    pairingMode?: 'scan' | 'code';
    /** Pairing-code pending timeout; sanitized into the recorded 30–180 s range (spec/catalog-fragments/p2-pairing.md). Default 120 s. */
    pairingCodeTimeoutMs?: number;
    /** QR challenge lifetime per ref (HB-1026): the first ref lives 60 s and later refs 20 s by default; a pinned value applies to every ref. Sanitized to a positive finite value, floored at 1000 ms (HB-542 addendum 4) so a sub-second pin cannot burn the reissue budget before the first scan, and capped at 60000 ms (addendum 5) so a pinned lifetime never advertises a server ref past its own expiry. */
    qrTimeoutMs?: number;
    connectTimeoutMs?: number;
    /** Bound on the credential-store reads on the connect path (creds load + pairing-window restore). A store that never settles must not wedge connect() forever (HB-685): the read races this timeout and fails with a structured 'session/creds-load-timeout'. Sanitized to a positive finite value capped at 300000 ms (HB-542 addendum 6); default 10000. */
    credsLoadTimeoutMs?: number;
    /** Bound on one tracked send's confirmed write (HB-891 addendum 1): a transport `sendTracked` promise that never settles otherwise parks the serialized tracked-send chain — and with it every later tracked send in every chat — until the transport closes. On expiry the send fails with 'session/send-timeout' and the session is poisoned exactly like a failed handoff (the frame was encrypted, so its Noise nonce is spent), letting the close path re-handshake and the chain move on. Sanitized to a positive finite value capped at 300000 ms (HB-542 addendum 6); default 30000. */
    sendTimeoutMs?: number;
    /** Keepalive interval: the client sends an iq ping (xmlns 'w:p') this often once the session is open, and closes the connection as lost when nothing arrives for the interval plus 5s (HB-1023); the same value is handed to the default transport factory for its WebSocket ping frames. Sanitized to a positive finite value; 0/non-finite select the default — there is no off switch, the server drops idle sessions without the ping. Default 25000. */
    keepAliveIntervalMs?: number;
    /** Fire the recorded post-login init queries (props, blocklist, privacy) when a session registers (HB-1035 addendum 6). Default true; a host that fires them itself through the services may disable the core copies. */
    fireInitQueries?: boolean;
    /**
     * Deadline for an incomplete inbound frame (HB-527 add.1): a
     * partial frame that never completes is dropped and the session
     * torn down once this elapses. Sanitized to a positive finite
     * value clamped to the 32-bit timer range; undefined selects the
     * 30 s default; 0 disables the deadline. Passed through to the
     * frame reassembler.
     */
    partialFrameTimeoutMs?: number;
    /** Signed pre-key rotation period. Undefined selects the 24h default; 0 disables rotation; positive values are clamped to the 32-bit timer range. */
    signedPreKeyRotationMs?: number;
    /** Delay before a scheduled prewarm job starts its connect attempt. Default 0; invalid or negative values degrade to 0; positive values are clamped to the 32-bit timer range. The delay is what makes a not-yet-started job replaceable (spec resource-budget.md, Prewarm row). */
    prewarmDelayMs?: number;
    /** Drain bound for end(), sanitized into the 0..30000 ms range of spec/send-receive-pipeline.md Bagian 4. Default 5000. */
    flushTimeoutMs?: number;
    reconnect?: ClientReconnectOptions;
    /** Certificate root override for offline rigs; defaults to the pinned wire root. */
    certRootPublicKey?: Uint8Array;
    certRootSerial?: number;
    certNowSeconds?: number;
}
export interface Client {
    readonly events: TypedBus<ClientEventMap>;
    readonly session: SessionPort;
    connect(): Promise<void>;
    /**
     * Schedule the single warm-up job (spec resource-budget.md, Prewarm
     * row): after `prewarmDelayMs` the job runs one ordinary connect
     * attempt — the same transport build, handshake, pairing-machine
     * transitions and attempt budget as connect() — so a later
     * connect() or first send reuses the warmed session instead of
     * paying the full connect cost. Exactly one job is active at a
     * time: calling prewarm() again while a job is still scheduled
     * replaces it (the old job is cancelled observably on the 'prewarm'
     * event); calling it while a job is running, or while the session
     * is already open, returns the in-flight job / resolves at once.
     * A connect() call supersedes a not-yet-started job and starts
     * immediately. The returned promise resolves when the job settles
     * (ready, failed or cancelled) and never rejects for an attempt
     * failure — outcomes are reported on the 'prewarm' event; it
     * rejects only with 'session/client-closed' when the client has
     * already ended, exactly like connect().
     */
    prewarm(): Promise<void>;
    /**
     * Internal pairing port (see the debt note at the top of this file):
     * a verified wire adapter calls this when the server issues or
     * re-issues a challenge. Only valid in the matching awaiting state.
     */
    supplyChallenge(challenge: PairingChallenge): void;
    /**
     * Switch the pairing challenge channel while the machine is in an
     * awaiting state (spec pairing Bagian 5: `begin` from awaiting-scan
     * enters awaiting-code and vice versa). The new channel also governs
     * any later reconnect in this session. Only valid from
     * awaiting-scan / awaiting-code; any other state — and any channel
     * other than 'scan' | 'code' — raises a structured SessionError.
     * Switching to the channel already in use is a no-op.
     */
    switchPairingChannel(mode: 'scan' | 'code'): void;
    /**
     * Internal pairing port: completes pairing with the server-issued
     * credentials. Only valid in an awaiting or validating state. The
     * creds are normalized, snapshotted and saved to the store BEFORE the
     * 'creds' event fires and before the machine enters registered.
     */
    completePairing(rawCreds: RawCredentials): Promise<void>;
    /**
     * Request a pairing code for a phone number through the validated
     * companion-hello query (spec/catalog-fragments/p2-pairing.md). The
     * returned code is exposed only after the server returns a pairing
     * reference. Throws a structured 409 when the client is already
     * registered or a request is already pending, and a structured 429
     * (never auto-retried, provisional credentials rolled back) when
     * the server rate-limits the request.
     */
    requestPairingCode(phoneNumber: string, customCode?: string): Promise<string>;
    /**
     * Cancel a pending pairing-code request, rolling the provisional
     * credentials back from the pre-request snapshot. Resolves false
     * when no request was pending.
     */
    cancelPairingCode(): Promise<boolean>;
    /**
     * Explicit reset out of `failed` (spec pairing Bagian 5/10): clears
     * the attempt budget and the reconnect timer so a fresh connect()
     * can start a new window. Only valid while the machine is failed;
     * other states raise a structured SessionError.
     */
    resetPairing(): void;
    /**
     * Rotate the local signed pre-key now and, when the session is
     * open, upload the replacement bundle. Failures are reported on
     * the 'prekeys.upload' event; this method never throws (HB-528).
     */
    rotateSignedPreKey(): Promise<void>;
    /** Idempotent close: rejects pending queries, stops timers, closes the transport, moves the machine to closed. */
    end(): Promise<void>;
    /** end() plus bus disposal. */
    dispose(): Promise<void>;
}
/**
 * HB-1035 addendum 8: a stanza handler's promise may resolve to
 * this value to decline the core ack for that stanza — the stanza
 * was not committed (queue overflow, disposed service), so the
 * server must redeliver it instead of treating it as received.
 * Any other resolution (including undefined) keeps the ack.
 */
export declare const ACK_DECLINED: unique symbol;
/** Create a client facade. See ClientOptions for the wiring knobs. */
export declare const createClient: (options: ClientOptions) => Client;
//# sourceMappingURL=client.d.ts.map