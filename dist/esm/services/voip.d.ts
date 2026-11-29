import type { SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/index.js';
import type { DomainService } from './host.js';
/** Registry bound on simultaneously tracked calls (invariant A). */
export declare const MAX_TRACKED_CALLS = 1000;
/** Local per-frame byte cap enforced by the feeders before a frame reaches the relay port. */
export declare const MAX_CALL_FRAME_BYTES = 1048576;
/** Local hard cap on frames per feeder pump run. */
export declare const MAX_FRAMES_PER_PUMP = 10000;
/**
 * Wire surfaces named by the recon delta whose shapes are NOT
 * recorded in this tree. Each stays DEFERRED until its shape is
 * recorded; the outbound methods below fail structurally rather
 * than fabricate a stanza.
 */
export declare const VOIP_DEFERRED_WIRE_SURFACES: readonly string[];
export interface CallTransition {
    /** The peer that sent the <call> stanza. */
    from: string;
    callId: string;
    /** The child tag verbatim: 'offer', 'accept', 'reject', 'terminate', or any other recorded-by-peer tag. */
    status: string;
    /** Present and true only when the transition carries a <video> child. */
    video?: boolean;
}
/**
 * Parse one inbound <call> stanza into its transitions, following
 * exactly the recorded pattern of CallsService: the stanza needs a
 * 'from', each child with a 'call-id' is one transition, and a
 * <video> child marks video. Peer data never throws here — a
 * malformed stanza simply yields no transitions.
 */
export declare const parseCallTransitions: (node: unknown) => CallTransition[];
export type VoipMediaKind = 'audio' | 'video';
/**
 * Relay transport port: the caller injects whatever carries opaque
 * media frames for a call. The wire protocol behind this port is
 * DEFERRED (see VOIP_DEFERRED_WIRE_SURFACES); this module only
 * guarantees frames are validated before they reach it.
 */
export interface VoipRelayTransportPort {
    sendFrame(callId: string, kind: VoipMediaKind, frame: Uint8Array): Promise<void>;
    dispose?(): void;
}
/**
 * Media engine port: the caller injects the actual media engine
 * (its implementation is DEFERRED in this tree). The signaling
 * layer only ever calls start/stop through this contract.
 */
export interface VoipMediaEnginePort {
    startCall(callId: string, kind: VoipMediaKind): Promise<void>;
    stopCall(callId: string): Promise<void>;
    dispose?(): void;
}
/** Frame source port: one opaque frame per call, undefined when the source is exhausted. */
export interface VoipFrameSourcePort {
    nextFrame(): Promise<Uint8Array | undefined>;
}
/**
 * Pump opaque frames from an injected source to an injected relay
 * for one call. Frames are validated at this boundary (non-empty
 * Uint8Array, at most MAX_CALL_FRAME_BYTES) BEFORE the relay sees
 * them; an invalid frame stops the pump with a structured error and
 * is never forwarded. The pump is bounded by the caller's maxFrames
 * (sanitised to 1..MAX_FRAMES_PER_PUMP) and by dispose().
 */
export declare class MediaFeeder {
    private readonly relay;
    private readonly callId;
    private readonly kind;
    private disposed;
    constructor(relay: VoipRelayTransportPort, callId: string, kind: VoipMediaKind);
    /** Feed frames until the source is exhausted, the bound is hit, or dispose() runs. Returns the frames forwarded. */
    pump(source: VoipFrameSourcePort, maxFrames?: number): Promise<number>;
    dispose(): void;
    get isDisposed(): boolean;
}
export interface TrackedCall {
    callId: string;
    peer: string;
    /** Last transition status seen for this call, verbatim from the wire child tag. */
    status: string;
    video: boolean;
    /** Monotonic per-instance sequence of the last transition applied. */
    sequence: number;
}
export interface VoipSignalingOptions {
    /** Injected media engine (local port). Started/stopped only through explicit engine calls below. */
    engine?: VoipMediaEnginePort;
    /** Injected relay transport (local port), handed to feeders built by feederFor(). */
    relay?: VoipRelayTransportPort;
    /** Observer for every parsed inbound transition. */
    onTransition?: (transition: CallTransition, tracked: TrackedCall) => void;
}
/**
 * Signaling layer over the recorded call facts. Inbound <call>
 * stanzas are parsed into transitions and tracked in a bounded
 * per-instance registry; the recorded reject stanza is sent through
 * CallsService unchanged. Outbound offer/accept/terminate are
 * DEFERRED (no recorded wire shape) and throw structurally.
 */
export declare class VoipSignalingService implements DomainService {
    private readonly port;
    readonly name = "voip-signaling";
    private readonly calls;
    private readonly engine;
    private readonly relay;
    private readonly onTransition;
    private readonly tracked;
    private readonly feeders;
    private sequence;
    private unsubscribe;
    constructor(port: SessionPort, options?: VoipSignalingOptions);
    start(): void;
    dispose(): void;
    private handleCallNode;
    /** The tracked state of one call, or undefined when it is not (or no longer) tracked. */
    callState(callId: string): TrackedCall | undefined;
    get trackedCallCount(): number;
    /** Build the recorded reject stanza (delegates to CallsService unchanged). */
    buildRejectNode(fromJid: string, callId: string): BinaryNode;
    /** Send the recorded reject stanza and validate the reply exactly as CallsService does. */
    rejectCall(fromJid: string, callId: string): Promise<void>;
    /** DEFERRED: the outbound offer stanza shape is not recorded in this tree. */
    offerCall(_peerJid: string, _options?: {
        video?: boolean;
    }): Promise<never>;
    /** DEFERRED: the outbound accept stanza shape is not recorded in this tree. */
    acceptCall(_callId: string): Promise<never>;
    /** DEFERRED: the outbound terminate stanza shape is not recorded in this tree. */
    terminateCall(_callId: string): Promise<never>;
    /**
     * Start the injected media engine for a tracked call. Without an
     * injected engine this is a structured failure — no engine
     * implementation exists in this tree (DEFERRED).
     */
    startMedia(callId: string, kind: VoipMediaKind): Promise<void>;
    /** Stop the injected media engine for a call; a no-op report (false) when no engine is injected. */
    stopMedia(callId: string): Promise<boolean>;
    /**
     * Build a feeder binding the injected relay to one call. Without
     * an injected relay this fails structurally — the relay wire
     * protocol is DEFERRED, so there is nothing built in to fall
     * back to.
     */
    feederFor(callId: string, kind: VoipMediaKind): MediaFeeder;
}
//# sourceMappingURL=voip.d.ts.map