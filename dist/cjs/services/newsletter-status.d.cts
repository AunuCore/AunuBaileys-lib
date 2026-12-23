import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/index.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
import { type ContentInput } from './message-proto.js';
import { type NewsletterMetadata } from './newsletter.js';
export interface NewsletterStatusInput {
    jid: string;
    /** Status content: any content value the tree message encoder supports (text included). */
    content: ContentInput;
}
/**
 * Build the local status node: a <message> addressed to the
 * newsletter jid with one <status> child carrying the tree-encoded
 * content proto bytes. LOCAL layout (see the header): no unrecorded
 * stanza attribute is claimed as a server fact.
 */
export declare const buildNewsletterStatusNode: (input: NewsletterStatusInput) => BinaryNode;
export interface NewsletterStatusReactionInput {
    jid: string;
    /** Server id of the status being reacted to. */
    serverId: string;
    /** Reaction code; omit to remove an existing reaction. */
    reaction?: string;
}
/**
 * Build a status reaction node in the exact newsletter reaction
 * pattern this tree records (see the header): type="reaction",
 * server_id, a <reaction code> child — or edit="7" with an empty
 * <reaction> child when the reaction is being removed.
 */
export declare const buildNewsletterStatusReactionNode: (input: NewsletterStatusReactionInput) => BinaryNode;
export interface NewsletterStatusRevokeInput {
    jid: string;
    /** Server id of the status being revoked. */
    serverId: string;
}
/**
 * Build the local revoke node: a <message> addressed to the
 * newsletter jid with server_id and one bare <revoke> child. LOCAL
 * layout (see the header) — the server revoke stanza shape is not
 * recorded, so this is a validated local surface, not a wire claim.
 */
export declare const buildNewsletterStatusRevokeNode: (input: NewsletterStatusRevokeInput) => BinaryNode;
export interface ChannelStatusPublishInput {
    jid: string;
    /** Message id stamped on the stanza (the donor generates it from the own JID). */
    id: string;
    /** Status content: any content value the tree message encoder supports. */
    content: ContentInput;
    /** Stanza type attribute; the recorded example is 'text'. Defaults to 'text', or 'media' when a media id is carried (D-1704-C addendum 2). */
    type?: string;
    /** D-1704-C addendum 2: uploaded-media id stamped as the stanza's media_id attribute. */
    mediaId?: string;
    /** D-1704-C addendum 2: media kind stamped as the <plaintext> mediatype attribute (the recorded image/video publish). */
    mediaType?: string;
    /** D-1704-C addendum 2: merge the recorded newsletter-status attribution into the content context (object-level; see buildChannelStatusAttribution). */
    attribution?: boolean;
}
/** D-1704-C addendum 2: the recorded status-attribution type for a newsletter status (statusAttributions type 9). */
export declare const NEWSLETTER_STATUS_ATTRIBUTION_TYPE = 9;
export interface ChannelStatusAttribution {
    statusAttributions: {
        type: number;
    }[];
    featureEligibilities: {
        canBeReshared: boolean;
    };
}
/**
 * D-1704-C addendum 2: the recorded attribution object a
 * channel-status publish carries — a statusAttributions entry of
 * type NEWSLETTER_STATUS_ATTRIBUTION_TYPE (9) and a
 * featureEligibilities.canBeReshared of true. The proto layer
 * encodes it into the content's ContextInfo (statusAttributions
 * field 65, featureEligibilities field 49 with canBeReshared
 * field 4) when the publish content carries it.
 */
export declare const buildChannelStatusAttribution: () => ChannelStatusAttribution;
/**
 * Merge the recorded channel-status attribution into one content
 * value's context (object level, D-1704-C addendum 2). A
 * non-object content cannot carry a context and is refused
 * structured instead of silently dropping the attribution.
 */
export declare const applyChannelStatusAttribution: (content: ContentInput) => ContentInput;
export declare const buildChannelStatusPublishNode: (input: ChannelStatusPublishInput) => BinaryNode;
export interface ChannelStatusReceived {
    /** Message id: the stanza id, or its server_id when present. */
    id: string;
    /** The channel the status belongs to (the stanza sender). */
    channelJid: string;
    /** Stanza type attribute, when present. */
    type?: string;
    /** Message timestamp in ms, from the stanza `t` attribute (seconds) when present. */
    messageTimestamp?: number;
    /** The decoded message content. */
    content: ContentInput;
}
/**
 * Decode an incoming channel-status stanza (D-1704-C addendum 1):
 * a top-level <status> node whose <plaintext> child carries the
 * message proto bytes. Anything else is a structured refusal.
 */
export declare const parseChannelStatusNode: (node: unknown) => ChannelStatusReceived;
export interface ChannelStatusListEntry {
    id: string;
    serverId?: string;
    /** Stanza `t` (epoch seconds) as ms, when stated strictly. */
    messageTimestamp?: number;
    type?: string;
    isSender: boolean;
    mediaType?: string;
}
/** Build the recorded channel-status list iq (D-1704-C addendum 2). */
export declare const buildChannelStatusListNode: (jid: string, count?: number) => BinaryNode;
/**
 * Parse a channel-status list reply (D-1704-C addendum 2): the
 * <status> entries under the reply's <statuses> child (or the
 * reply node itself when it is the statuses container). An entry
 * without a clean id states no status and is skipped; `t` parses
 * strictly like the receive parser's; is_sender 'true' is the
 * only sender spelling.
 */
export declare const parseChannelStatusList: (node: unknown) => ChannelStatusListEntry[];
/** Events of the channel-status receiver, declared on its own bus map. */
export type ChannelStatusEventMap = {
    'newsletter.channel-status': {
        status: ChannelStatusReceived;
    };
};
/**
 * Build the ACK answering one <status> stanza that is not a channel
 * status, following the tree's recorded ack shape (the notification
 * ack pattern with the stanza's own class): <ack class="status" id
 * to>, echoing the stanza's type/participant/recipient when present.
 * A stanza without a sender or an id cannot be acked and yields
 * undefined.
 */
export declare const buildChannelStatusAckNode: (node: unknown) => BinaryNode | undefined;
/**
 * Receive-side wiring for channel statuses (D-1704-C): subscribes to
 * top-level <status> stanzas on the session port, decodes channel
 * statuses through parseChannelStatusNode and emits them as
 * 'newsletter.channel-status', and acks every <status> stanza — a
 * decoded channel status after its emit, anything else on the ack
 * path (HB-1051). A bounded dedupe on (channelJid, id) keeps a
 * redelivered status to one event; the redelivery is still acked.
 * Owns exactly one port subscription; dispose() releases it and
 * clears the dedupe window. Peer data never breaks the receive
 * loop: a malformed stanza degrades to the ack path, and a failed
 * ack send is a missed redelivery guard, never a crash.
 */
export declare class ChannelStatusReceiver implements DomainService {
    private readonly port;
    private readonly bus?;
    readonly name = "newsletter-status";
    private unsubscribe;
    private readonly seenStatuses;
    /**
     * fix1327 (HB-1051 addendum 3): emits in flight per
     * dedupe key. The handler runs concurrently per node,
     * and the dedupe mark lands only after a successful
     * emit (addendum 2) — two concurrent deliveries of
     * one status both passed the seen check before
     * either marked it and emitted twice. A concurrent
     * delivery now waits for the in-flight emit, then
     * re-reads the mark: marked, it acks without
     * emitting; unmarked (the emit failed), it takes
     * over the emit itself.
     */
    private readonly statusEmitsInFlight;
    /** HB-1051 addendum 4 (fix1484): deliveries parked on each key's in-flight emit, capped per key. */
    private readonly statusEmitWaiters;
    private subscribed;
    /**
     * HB-899 addendum 13: the subscription generation. A
     * handler whose release failed (dead handle, async
     * adoption still pending) stays registered at the port;
     * the generation moves on dispose/restart so the
     * orphaned handler stays inert instead of acking a
     * second time beside its replacement.
     */
    private subscriptionGeneration;
    /**
     * HB-1004 addendum 258 + HB-975 addendum 66: the port and
     * bus slots, snapshotted and bound at construction.
     * start() read `this.port.onNode` live, so a slot revoked
     * after construction threw raw at subscribe time; bus.emit
     * and port.sendNode were never judged at all, so a dead
     * emit/ack path silently lost valid statuses.
     */
    private readonly portOnNode;
    private readonly portSendNode;
    private readonly busEmit;
    constructor(port: SessionPort, bus?: TypedBus<ChannelStatusEventMap> | undefined);
    start(): void;
    dispose(): void;
    private handleStatusNode;
}
export interface ChannelStatusPostInput {
    jid: string;
    /** Status content: any content value the tree message encoder supports. */
    content: ContentInput;
    /** Stanza type attribute. Required for non-text content; text content defaults to 'text', a media publish to 'media'. */
    type?: string;
    /** D-1704-C addendum 2: uploaded-media id for a media publish. */
    mediaId?: string;
    /** D-1704-C addendum 2: media kind for a media publish. */
    mediaType?: string;
    /** D-1704-C addendum 2: merge the recorded newsletter-status attribution into the content context. */
    attribution?: boolean;
}
export interface ChannelStatusPostResult {
    id: string;
    jid: string;
    type: string;
}
export declare class ChannelStatusService implements DomainService {
    private readonly port;
    private readonly fetchMetadata;
    private readonly bus?;
    readonly name = "channel-status";
    private disposedFlag;
    private lifecycleEpoch;
    /**
     * HB-729 addendum 42: the bus slot, snapshotted and
     * bound at construction (the ChannelStatusReceiver
     * shape). The bus parameter used to be accepted and
     * never used — a host wiring it believed posts were
     * observable while nothing ever emitted. A supplied
     * bus now receives the recorded 'newsletter.status'
     * event after every successful post; an unusable bus
     * refuses at construction instead of silently
     * observing nothing.
     */
    private readonly busEmit;
    /**
     * HB-1004 addendum 385 (fix1635): the sendNode slot,
     * snapshotted and bound at construction (the
     * ChannelStatusReceiver shape) — postStatus read
     * `this.port.sendNode` live per post, so a slot flipped
     * after construction sent through a function that was
     * never judged, and a flip to a revoked callable failed
     * every post while the judged function sat unused.
     */
    private readonly portSendNode;
    constructor(port: SessionPort, fetchMetadata: (jid: string) => Promise<NewsletterMetadata>, bus?: TypedBus<ServiceEventMap> | undefined);
    start(): void;
    dispose(): void;
    private assertLive;
    private assertEpoch;
    private epochCurrent;
    /** Post one status to a channel the caller owns or administers. */
    postStatus(input: ChannelStatusPostInput): Promise<ChannelStatusPostResult>;
    /** Post a plain-text status to a channel the caller owns or administers. */
    postTextStatus(jid: string, text: string): Promise<ChannelStatusPostResult>;
    /**
     * D-1704-C addendum 2: read one channel's status list
     * through the recorded list iq. The service is send-only
     * by construction, so a port without a query slot is a
     * structured invalid-port refusal here, never a raw
     * TypeError on first use.
     */
    fetchStatuses(jid: string, count?: number): Promise<ChannelStatusListEntry[]>;
}
export interface NewsletterStatusAck {
    id?: string;
    serverId?: string;
    /** D-1704-C addendum 2: the <status server_id> echo child the recorded ack layout carries, when stated. */
    echoedServerId?: string;
}
/**
 * Parse a status ack node: the id / server_id attributes are read
 * back, and an error carried by the node (an <error> child or an
 * error type, per the shared stanza-error guard) becomes a structured
 * 'newsletter-status/ack-error' carrying the stanza's own code and
 * text. A node with neither identity nor error is not an ack.
 */
export declare const parseNewsletterStatusAck: (node: unknown) => NewsletterStatusAck;
export interface NewsletterStatusSender {
    /** Build the local status node and hand it to the port. Resolves the node once the handoff is known good. */
    sendStatus(input: NewsletterStatusInput): Promise<BinaryNode>;
    /** Build a status reaction node, send it through the port query path (the recorded reaction pattern), validate the reply and parse its ack. */
    reactToStatus(input: NewsletterStatusReactionInput): Promise<NewsletterStatusAck>;
    /** Build the local revoke node and hand it to the port. Resolves the node once the handoff is known good. */
    revokeStatus(input: NewsletterStatusRevokeInput): Promise<BinaryNode>;
    /** Build the recorded channel-status publish stanza (D-1704-C addendum 1) and hand it to the port. Resolves the node once the handoff is known good. */
    publishChannelStatus(input: ChannelStatusPublishInput): Promise<BinaryNode>;
}
export declare const makeNewsletterStatusSender: (port: SessionPort) => NewsletterStatusSender;
/** The wired channel-status composite: post + receive behind one lifecycle. */
export interface ChannelStatusHandle extends DomainService {
    readonly service: ChannelStatusService;
    readonly receiver: ChannelStatusReceiver;
}
/**
 * Wire the channel-status send and receive surfaces in one
 * call (batch 3.0.28 feature allocation): the status
 * service's metadata gate is fed by a NewsletterService
 * over the same session port, and the receiver subscribes
 * to inbound channel-status stanzas. start()/dispose()
 * drive both halves; the two halves stay reachable for
 * hosts that want only one direction.
 */
export declare const makeChannelStatus: (port: SessionPort, options?: {
    bus?: TypedBus<ServiceEventMap>;
    receiverBus?: TypedBus<ChannelStatusEventMap>;
}) => ChannelStatusHandle;
//# sourceMappingURL=newsletter-status.d.ts.map