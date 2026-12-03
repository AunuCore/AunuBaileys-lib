import type { SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/index.js';
import { type ContentInput } from './message-proto.js';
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
    /** Stanza type attribute; the recorded example is 'text'. Defaults to 'text'. */
    type?: string;
}
/** Build the recorded channel-status publish stanza (D-1704-C addendum 1). */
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
export interface NewsletterStatusAck {
    id?: string;
    serverId?: string;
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
    /** Build the local status node and hand it to the port. Returns the node that was sent. */
    sendStatus(input: NewsletterStatusInput): BinaryNode;
    /** Build a status reaction node, send it through the port query path (the recorded reaction pattern), validate the reply and parse its ack. */
    reactToStatus(input: NewsletterStatusReactionInput): Promise<NewsletterStatusAck>;
    /** Build the local revoke node and hand it to the port. Returns the node that was sent. */
    revokeStatus(input: NewsletterStatusRevokeInput): BinaryNode;
    /** Build the recorded channel-status publish stanza (D-1704-C addendum 1) and hand it to the port. Returns the node that was sent. */
    publishChannelStatus(input: ChannelStatusPublishInput): BinaryNode;
}
/**
 * Create a newsletter status sender bound to one session port. The
 * sender holds no state of its own beyond the port; create one per
 * session. Status and revoke sends are fire-and-forget handoffs on
 * sendNode (their wire ack shape is unrecorded); the reaction send
 * follows the recorded pattern end to end — port.query, the shared
 * reply validation, then the ack parser.
 */
export declare const makeNewsletterStatusSender: (port: SessionPort) => NewsletterStatusSender;
//# sourceMappingURL=newsletter-status.d.ts.map