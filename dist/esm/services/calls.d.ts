import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/node.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
export interface CallRejectedEvent {
    from: string;
    callId: string;
    video: boolean;
    replied: boolean;
}
export type CallEventMap = {
    'call.rejected': CallRejectedEvent;
};
/** The normalised status of one call transition child (recorded set). */
export type CallStatus = 'offer' | 'ringing' | 'preaccept' | 'transport' | 'relaylatency' | 'timeout' | 'reject' | 'accept' | 'terminate';
/**
 * One parsed call transition, in the recorded event shape: the
 * stanza sender is the chat, the child names the call and its
 * normalised status, and the offer-only facts (video, group) ride
 * the offer — later transitions of the same call inherit them from
 * the tracked offer, exactly like the recorded offer cache did.
 */
export interface CallEvent {
    /** The stanza sender: the chat this call belongs to. */
    chatId: string;
    /** The child-level sender ('from', else 'call-creator'), falling back to the stanza sender. */
    from: string;
    callerPn?: string;
    isGroup?: boolean;
    groupJid?: string;
    /** The call id (the child's 'call-id'). */
    id: string;
    /** Stanza time ('t', seconds) as a Date; absent when the stanza carries no usable 't'. */
    date?: Date;
    isVideo?: boolean;
    status: CallStatus;
    /** True when the stanza arrived with an 'offline' attribute. */
    offline: boolean;
    /** Relay latency in ms, on relaylatency transitions only. */
    latencyMs?: number;
}
/**
 * The recorded status normalisation for one transition child.
 * Peer data never throws here: a child whose tag cannot be read
 * is a ringing update, the same verdict an unrecorded tag takes.
 */
export declare const callStatusFromNode: (child: BinaryNode) => CallStatus;
/**
 * Parse one inbound <call> stanza into its recorded call events:
 * one event per child carrying a 'call-id'. Peer data never throws
 * here — a malformed stanza simply yields no events. Identities
 * bind to their canonical domains, the timestamp and latency parse
 * strictly, and the event count is capped (HB-897 addendum 9).
 */
export declare const parseCallEvents: (node: unknown) => CallEvent[];
/**
 * Build the ACK answering one processed <call> stanza, following the
 * tree's recorded ack shape (the notification ack pattern with the
 * stanza's own class): <ack class="call" id to>, echoing the
 * stanza's type/participant/recipient when present. A stanza
 * without a sender or an id cannot be acked and yields undefined.
 */
export declare const buildCallAckNode: (node: unknown) => BinaryNode | undefined;
/** Recorded URL prefix completing an audio call-link token. */
export declare const CALL_LINK_AUDIO_PREFIX = "https://call.whatsapp.com/voice/";
/** Recorded URL prefix completing a video call-link token. */
export declare const CALL_LINK_VIDEO_PREFIX = "https://call.whatsapp.com/video/";
export type CallLinkKind = 'audio' | 'video';
/** Assemble the full call URL for a link token of the given kind. */
export declare const buildCallLinkUrl: (kind: CallLinkKind, token: string) => string;
/** Parse a call URL back into its kind and token; undefined when the URL is not a call link. */
export declare const parseCallLink: (url: unknown) => {
    kind: CallLinkKind;
    token: string;
} | undefined;
/**
 * Build the recorded link-creation stanza: a <call> addressed to
 * the call service carrying one <link_create media> child; an event
 * start time rides a nested <event start_time> child. The facade
 * fills the stanza id, as with every query in this layer.
 */
export declare const buildCallLinkNode: (kind: CallLinkKind, eventStartTime?: number) => BinaryNode;
/** The connection status a host plugin reads (HB-1070): open only once login completed. */
export type CallConnectionStatus = 'closed' | 'open' | 'connecting';
/**
 * HB-1070: the synchronous pre-parse hook a host (a VoIP plugin)
 * installs over inbound <call> stanzas. The handler sees each
 * stanza synchronously on arrival, before parsing; resolving
 * `{ ack: 'handled' }` takes over the stanza (no parse, no
 * generic ack — the handler owns both). Any other resolution, a
 * throw, or a rejection falls back to the recorded parse + ack
 * path.
 */
export type CallStanzaHandler = (node: BinaryNode) => {
    ack: 'handled';
} | void | Promise<{
    ack: 'handled';
} | void>;
export declare class CallsService implements DomainService {
    readonly name = "calls";
    private readonly slots;
    private readonly busEmit;
    private unsubscribe;
    private subscribed;
    private subscriptionGeneration;
    private stanzaHandler;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap>);
    start(): void;
    dispose(): void;
    /**
     * HB-1070: install (or clear, with undefined) the synchronous
     * pre-parse <call> stanza hook. A non-function handler is a
     * structured refusal at this boundary, never a dead slot the
     * receive path discovers per stanza.
     */
    setCallStanzaHandler(handler: CallStanzaHandler | undefined): void;
    /**
     * HB-1070: the connection status a host plugin gates on —
     * 'open' only once the session is registered (login
     * completed), 'connecting' through the handshake and
     * recovery states, 'closed' otherwise. A port without a
     * state slot answers from its identity snapshot.
     */
    getStatus(): CallConnectionStatus;
    /** The session's own canonical user address from one guarded creds snapshot, or undefined. */
    private ownIdentity;
    /**
     * Surface one inbound <call> stanza as the generic 'call' event:
     * each child element (offer, accept, reject, terminate, ...) is one
     * call-state transition carrying its recorded call-id and its
     * normalised status. Children without a call-id, and stanzas
     * without a caller, are not events. The stanza is acked either
     * way (finally): an unacknowledged stanza is redelivered. A
     * stanza handler (HB-1070) runs synchronously first and may
     * take the stanza over entirely.
     */
    private handleCallNode;
    /** Answer one processed <call> stanza with its ACK; a failed ack is a missed redelivery guard, never a crash. */
    private sendAck;
    /** Build the reject stanza for a call offer. */
    buildRejectNode(fromJid: string, callId: string): BinaryNode;
    rejectCall(fromJid: string, callId: string): Promise<void>;
    /**
     * Create a call link of the given kind: send the recorded
     * link_create stanza through the port query and read the token
     * off the answering <link_create> child. An event link carries
     * its start time (epoch seconds, the protocol's event-time
     * convention) on the nested <event> child. The result pairs the
     * token with the URL the recorded prefix completes for it.
     */
    createCallLink(kind: CallLinkKind, options?: {
        eventStartTime?: number;
        timeoutMs?: number;
    }): Promise<{
        token: string;
        url: string;
    }>;
}
export interface AntiTeleGuardOptions {
    enabled?: boolean;
    rejectVideo?: boolean;
    autoReplyText?: string;
    cooldownMs?: number;
    now?: () => number;
    sendText?: (jid: string, text: string) => Promise<void>;
}
export declare class AntiTeleGuard implements DomainService {
    readonly name = "anti-tele-guard";
    private readonly slots;
    private readonly busEmit;
    private readonly calls;
    private readonly enabled;
    private readonly rejectVideo;
    private readonly autoReplyText;
    private readonly cooldownMs;
    private readonly now;
    private readonly sendText;
    private readonly lastReply;
    private unsubscribe;
    private subscribed;
    private subscriptionGeneration;
    constructor(port: SessionPort, bus?: TypedBus<CallEventMap>, options?: AntiTeleGuardOptions);
    start(): void;
    dispose(): void;
    /** Test-visible: how many callers are currently inside a cooldown window. */
    get trackedCallers(): number;
    /** Answer one processed <call> stanza with its ACK (HB-1035 addendum 28). */
    private sendAck;
    private handleCallNode;
}
//# sourceMappingURL=calls.d.ts.map