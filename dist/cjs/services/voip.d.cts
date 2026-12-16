import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/index.js';
import { CallsService, type CallEvent } from './calls.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService, ServiceHost } from './host.js';
/** Registry bound on simultaneously tracked calls (invariant A). */
export declare const MAX_TRACKED_CALLS = 1000;
/** Bound on the per-call transition history (invariant A). */
export declare const MAX_CALL_HISTORY_ENTRIES = 16;
/** Bound on the service-level ended-call history (invariant A). */
export declare const MAX_ENDED_CALL_HISTORY = 100;
/** Default window after which an unanswered ringing call is recorded as missed (local policy). */
export declare const DEFAULT_MISSED_CALL_TIMEOUT_MS = 60000;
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
/** HB-1071: the recorded audio codec name of the donor stack. */
export declare const VOIP_AUDIO_CODEC = "opus";
/** HB-1071: the recorded video codec name of the donor stack. */
export declare const VOIP_VIDEO_CODEC = "h.264";
/** HB-1071: the recorded codec pair, by media kind. Negotiation beyond the names stays deferred. */
export declare const VOIP_CODECS: Readonly<{
    audio: string;
    video: string;
}>;
export interface VoipOfferInput {
    /** The peer (user) or group the call is addressed to. */
    to: string;
    /** The own identity addressing the stanza (the call creator). */
    from: string;
    callId: string;
    video?: boolean;
    /** Group address for a group offer; defaults to `to` when `to` is a group. */
    groupJid?: string;
}
/** Build the recorded outbound offer stanza (HB-1071). */
export declare const buildVoipOfferNode: (input: VoipOfferInput) => BinaryNode;
export interface VoipTransitionInput {
    /** The peer the stanza is addressed to (the call creator for an accept). */
    to: string;
    /** The own identity addressing the stanza. */
    from: string;
    callId: string;
    /** The call's creator; defaults to `to` (the peer created the call being answered/ended). */
    callCreator?: string;
}
/** Build the recorded outbound accept stanza (HB-1071). */
export declare const buildVoipAcceptNode: (input: VoipTransitionInput) => BinaryNode;
/** Build the recorded outbound terminate stanza (HB-1071). */
export declare const buildVoipTerminateNode: (input: VoipTransitionInput) => BinaryNode;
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
/** Lifecycle phase of a tracked call (local bookkeeping over the recorded transitions). */
export type CallPhase = 'ringing' | 'accepted' | 'missed' | 'rejected' | 'ended';
/** One recorded transition in a call's bounded local history. */
export interface CallHistoryEntry {
    /** The normalised status of the transition. */
    status: string;
    /** Local clock time (ms) at which the transition was applied. */
    at: number;
}
export interface TrackedCall {
    callId: string;
    /** The chat the call belongs to (the stanza sender). */
    peer: string;
    /** The child-level caller identity ('from' / 'call-creator'), when the wire named one beyond the chat. */
    caller?: string;
    callerPn?: string;
    /** Last normalised transition status applied to this call. */
    status: string;
    /** Current lifecycle phase of the local state machine. */
    phase: CallPhase;
    video: boolean;
    isGroup?: boolean;
    groupJid?: string;
    /** HB-1071: the call was placed (or joined) locally, not received. */
    outbound?: boolean;
    /** HB-1071: the call-link token a joined call arrived through. */
    linkToken?: string;
    /** Local clock time the call was first seen. */
    startedAt: number;
    /** Local clock time the call was accepted, when it was. */
    answeredAt?: number;
    /** Local clock time the call reached a terminal phase, when it did. */
    endedAt?: number;
    /** endedAt minus the answer time (or the start, when never answered). */
    durationMs?: number;
    /** Monotonic per-instance sequence of the last transition applied. */
    sequence: number;
    /** Bounded transition history, oldest first. */
    history: CallHistoryEntry[];
}
/** The payload of the 'call.state' event: the tracked snapshot after one applied transition. */
export interface CallStateEvent {
    callId: string;
    peer: string;
    status: string;
    phase: CallPhase;
    video: boolean;
    startedAt: number;
    answeredAt?: number;
    endedAt?: number;
    durationMs?: number;
    sequence: number;
}
export type VoipCallEventMap = {
    'call.state': CallStateEvent;
};
export interface VoipSignalingOptions {
    /** Injected media engine (local port). Started/stopped only through explicit engine calls below. */
    engine?: VoipMediaEnginePort;
    /** Injected relay transport (local port), handed to feeders built by feederFor(). */
    relay?: VoipRelayTransportPort;
    /** Observer for every parsed inbound transition (the enriched recorded event shape). */
    onTransition?: (transition: CallEvent, tracked: TrackedCall) => void;
    /** Bus receiving the normalised 'call.state' event after every applied transition. */
    bus?: TypedBus<VoipCallEventMap>;
    /** Clock override for tests; a non-finite reading falls back to the wall clock. */
    now?: () => number;
    /**
     * Window after which an unanswered ringing call is recorded as
     * missed. Sanitised to a positive finite value (default
     * DEFAULT_MISSED_CALL_TIMEOUT_MS); 0 disables the timer.
     */
    missedCallTimeoutMs?: number;
}
/**
 * Signaling layer over the recorded call facts. Inbound <call>
 * stanzas are parsed into enriched transitions (parseCallEvents)
 * and folded into a bounded per-instance registry by the local
 * state machine: offers ring (arming the missed-call timer),
 * accepts answer, rejects and terminations close the call out as
 * rejected / missed / ended with timestamps and a duration, and
 * every applied transition is announced on the optional bus as a
 * normalised 'call.state' event. The recorded reject stanza is
 * sent through CallsService unchanged. Outbound offer/accept/
 * terminate (HB-1071) send the recorded transition stanzas
 * through the port query, fold the result into the registry,
 * and start/stop the injected media engine when one is present;
 * a call link joins through the engine port only (no join
 * stanza is recorded, so none is invented).
 */
export declare class VoipSignalingService implements DomainService {
    readonly name = "voip-signaling";
    private readonly calls;
    private readonly portOnNode;
    private readonly portQuery;
    private readonly portCreds;
    private readonly engine;
    private readonly relay;
    private readonly onTransition;
    private readonly bus;
    private readonly nowFn;
    private readonly missedCallTimeoutMs;
    private readonly tracked;
    private readonly missedTimers;
    private readonly endedHistory;
    private readonly feeders;
    private sequence;
    private unsubscribe;
    private subscribed;
    private subscriptionGeneration;
    private outboundSequence;
    constructor(port: SessionPort, options?: VoipSignalingOptions);
    start(): void;
    dispose(): void;
    /** The session's own canonical user address from one guarded creds snapshot. */
    private ownIdentity;
    /** Send one outbound call stanza through the port query and validate the iq reply (HB-1071). */
    private sendCallNode;
    /** Start the injected engine for a call, when one is present; a failure is structured (HB-1071). */
    private startEngineIfPresent;
    /** Stop the injected engine for a call, when one is present; a failure is structured (HB-1071). */
    private stopEngineIfPresent;
    /** The injected clock's value, sanitised at the point of use: a non-finite reading falls back to the wall clock. */
    private now;
    private handleCallNode;
    /** Fold one parsed transition into the registry and return the resulting tracked snapshot. */
    private applyEvent;
    /**
     * Apply the terminal half of a transition: a reject closes the
     * call as rejected; a terminate/timeout closes an answered call
     * as ended and an unanswered one as missed. Stamps endedAt and
     * the duration. Non-terminal statuses leave the record open.
     */
    private closeOut;
    private recordEnded;
    private emitState;
    private armMissedTimer;
    private clearMissedTimer;
    /** The missed-call deadline elapsed with the call still ringing: close it out as missed. */
    private expireMissed;
    /** Test-visible: how many missed-call timers are currently armed. */
    get pendingMissedTimers(): number;
    /** The tracked state of one call, or undefined when it is not (or no longer) tracked. */
    callState(callId: string): TrackedCall | undefined;
    /** Snapshots of calls that reached a terminal phase, oldest first (bounded). */
    callHistory(): TrackedCall[];
    get trackedCallCount(): number;
    /** Build the recorded reject stanza (delegates to CallsService unchanged). */
    buildRejectNode(fromJid: string, callId: string): BinaryNode;
    /** Send the recorded reject stanza and validate the reply exactly as CallsService does. */
    rejectCall(fromJid: string, callId: string): Promise<void>;
    /**
     * HB-1071: place an outbound call — send the recorded
     * offer stanza, track the ringing call, arm the
     * no-answer window, and start the injected engine when
     * one is present. Resolves the tracked snapshot.
     */
    offerCall(peerJid: string, options?: {
        video?: boolean;
        callId?: string;
        groupJid?: string;
    }): Promise<TrackedCall>;
    /**
     * HB-1071: accept a tracked ringing call — send the
     * recorded accept stanza, answer the registry entry,
     * and start the injected engine when one is present.
     */
    acceptCall(callId: string): Promise<TrackedCall>;
    /**
     * HB-1071: terminate a tracked call — send the recorded
     * terminate stanza, close the registry entry as ended,
     * and stop the injected engine when one is present. A
     * call already in a terminal phase resolves its
     * snapshot without a second stanza.
     */
    terminateCall(callId: string): Promise<TrackedCall>;
    /**
     * HB-1071: join a call through its link. The link is
     * parsed by the recorded call-link shape; no join
     * stanza is recorded, so the join starts the injected
     * media engine and tracks the joined call — without an
     * engine there is nothing to join with, a structured
     * refusal.
     */
    joinCallLink(url: string): Promise<TrackedCall>;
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
/** The call stack assembled by registerCallServices. */
export interface CallServices {
    /** The stanza processor: normalised 'call' events, the call ACK, the recorded reject, call links. */
    calls: CallsService;
    /** The signaling layer: the local call state machine over the same stanzas. */
    signaling: VoipSignalingService;
}
export interface CallServicesOptions {
    /** Service bus for CallsService's generic 'call' events. */
    bus?: TypedBus<ServiceEventMap>;
    /** Bus for the signaling layer's normalised 'call.state' events. */
    voipBus?: TypedBus<VoipCallEventMap>;
    /** Options handed to the signaling layer (its bus is options.voipBus). */
    signaling?: VoipSignalingOptions;
}
/**
 * Opt-in facade wiring for the call stack: construct the call
 * services against a session port and register them on the host —
 * the composition pattern every domain service in this tree uses.
 * Each service subscribes to the 'call' tag exactly once (its own
 * role: stanza processing vs state tracking), the host refuses a
 * duplicate registration, and the host owns start/dispose, so a
 * disposed stack holds no subscription and no timer. Nothing is
 * wired unless the host calls this.
 */
/** HB-1071: the call manager surface — the signaling service under its manager name. */
export type CallManager = VoipSignalingService;
/**
 * HB-1071: create the call manager for one session port —
 * the factory form of VoipSignalingService (offer / accept /
 * terminate / reject / joinCallLink over the recorded stanzas,
 * with the injected engine/relay ports). The caller owns
 * start/dispose, like every service in this tree.
 */
export declare const createCallManager: (port: SessionPort, options?: VoipSignalingOptions) => CallManager;
export declare const registerCallServices: (host: ServiceHost, port: SessionPort, options?: CallServicesOptions) => CallServices;
//# sourceMappingURL=voip.d.ts.map