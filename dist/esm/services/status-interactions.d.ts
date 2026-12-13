import type { SessionPort } from '../client/client.js';
import type { BinaryNode } from '../kernel/codec/index.js';
import { type ContentInput } from './message-proto.js';
export interface StatusViewInput {
    /** Id of the status post being viewed. */
    id: string;
    /** The status author's exact address form, as the post arrived in. */
    author: string;
    /** Receipt timestamp in seconds; defaults to the current time. */
    timestampSeconds?: number;
    /** The caller's own address; when it equals the author the view is refused (own status is skipped). */
    own?: string;
}
/**
 * Build the recorded status view receipt: a `read` receipt in the
 * `status` class addressed to the broadcast status chat, carrying
 * the author as participant in their exact form — and deliberately
 * NO `addressing_mode` attribute (see the header).
 */
export declare const buildStatusViewReceiptNode: (input: StatusViewInput) => BinaryNode;
export interface StatusReactionInput {
    /** Id of the status post being reacted to. */
    id: string;
    /** The status author's exact address form, as the post arrived in. */
    author: string;
    /** The caller's own address, in the SAME domain as the author's form. */
    own: string;
    /** Reaction text (emoji); omit or pass an empty string to remove a reaction. */
    reaction?: string;
}
export interface StatusReactionPlan {
    /** Reaction content addressed to the broadcast status chat, keyed to the author's exact form. */
    content: ContentInput;
    /** The single-domain audience list: [author, own], both in the author's domain. */
    statusJidList: string[];
    /** The participant stamped on the reaction key: the author's exact form. */
    participant: string;
}
/**
 * Build the recorded status reaction addressing plan. The audience
 * list is exactly [author, own] and both addresses must sit in ONE
 * domain — a mixed list is refused here rather than acknowledged
 * and silently unseen. Reacting to one's own status is refused
 * (own status is skipped, see the header).
 */
export declare const buildStatusReactionPlan: (input: StatusReactionInput) => StatusReactionPlan;
export interface UserStatusInteractor {
    /** Build the recorded view receipt and hand it to the port. Resolves the node once the handoff is known good. */
    viewStatus(input: StatusViewInput): Promise<BinaryNode>;
    /** Build the recorded reaction addressing plan for the host's broadcast-capable send path. */
    reactToStatus(input: StatusReactionInput): StatusReactionPlan;
}
/**
 * Create the user status interactor bound to one session port. The
 * interactor holds no state beyond the port; create one per
 * session. The view is a plain receipt stanza, sent on sendNode;
 * the reaction is returned as its recorded addressing plan (see the
 * header for why the send is the host's).
 */
export declare const makeUserStatusInteractor: (port: SessionPort) => UserStatusInteractor;
//# sourceMappingURL=status-interactions.d.ts.map