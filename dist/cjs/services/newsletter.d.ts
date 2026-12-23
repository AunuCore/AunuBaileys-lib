import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
import type { BinaryNode } from '../kernel/codec/index.js';
import { type ContentInput, type ForwardedNewsletterInfo } from './message-proto.js';
export type { ForwardedNewsletterInfo } from './message-proto.js';
export interface NewsletterMetadata {
    id: string;
    /** Channel display name, when the payload states a usable one (HB-896 addendum 2: an absent or unbound name is omitted, never fabricated as ''). */
    name?: string;
    description?: string;
    invite?: string;
    creationTime?: number;
    subscribers?: number;
    pictureDirectPath?: string;
    pictureId?: string;
    verification?: string;
    muteState?: string;
    /** The viewer's own role on the channel, from viewer_metadata.role ('ADMIN' | 'GUEST' | 'OWNER' | 'SUBSCRIBER'). */
    viewerRole?: string;
}
export interface NewsletterMessageRef {
    serverId?: string;
    id?: string;
    type?: string;
}
/** One channel insight metric (D-0671-D1): the metric id as a string and its sanitised value. */
export interface NewsletterInsight {
    metric: string;
    value: number;
}
/** One pending channel admin invite (D-0671-D1), normalised from the wire entry. */
export interface NewsletterPendingInvite {
    /** The channel JID the invite belongs to, when the entry carries one. */
    jid?: string;
    /** The invited / requesting user id, when the entry carries one. */
    userId?: string;
    /** The invite state label, when the entry carries one. */
    state?: string;
}
/** Fully-defaulted channel-forward attribution (D-1501-A): the recorded defaults are applied. */
export interface NormalizedForwardedNewsletterInfo {
    newsletterJid: string;
    newsletterName: string;
    serverMessageId: number;
    forwardingScore: number;
    contentType?: string;
    accessibilityText?: string;
}
/**
 * The send port a channel forward delegates to (D-1501-A): the host's
 * own sender, receiving the destination JID and the merged content
 * object. This mirrors the injected-port pattern the tree uses
 * wherever a send surface's wire half is the caller's to provide.
 */
export interface ForwardChannelSender {
    send(jid: string, content: ContentInput): Promise<unknown>;
}
/** HB-982 addendum 103: largest channel picture accepted, the sticker-class 5 MiB cap. */
export declare const MAX_NEWSLETTER_PICTURE_BYTES: number;
/**
 * The invite code of a channel link or bare code (D-1504-A): the
 * segment after the last '/', shape-guarded. Anything else is a
 * structured refusal, never a best-effort substring.
 */
export declare const extractNewsletterInviteCode: (invite: string) => string;
/**
 * Validate and default a channel-forward attribution (D-1501-A):
 * the JID must classify as a channel address, the name must be a
 * non-empty string, and the numeric fields are parsed strictly at
 * the boundary (HB-933): a present-but-invalid count is refused,
 * an absent one takes its recorded default (serverMessageId 1,
 * forwardingScore 1).
 */
export declare const normalizeForwardedNewsletterInfo: (info: ForwardedNewsletterInfo) => NormalizedForwardedNewsletterInfo;
/**
 * Merge a channel-forward attribution into a content value's context
 * (D-1501-A): the returned content is a NEW object whose contextual
 * inner shape carries the normalised attribution under
 * `forwardedNewsletter`. Content shapes without a contextual inner
 * object cannot carry a context and are refused structurally.
 * The byte encoding of the attribution is PARTIAL (its context field
 * number is recorded nowhere — see spec/content-catalog.md D-1501-A);
 * this merge is the object-level surface.
 */
export declare const buildForwardChannelContent: (content: ContentInput, info: ForwardedNewsletterInfo) => ContentInput;
/**
 * HB-1084: decode a binary (non-JSON) newsletter
 * metadata payload — the WMex binary form a metadata
 * answer can arrive in. The binary node encoding
 * embeds its strings verbatim, so the decoder scans
 * the payload recursively (bounded) for the channel
 * identity: exactly one distinct 120363… channel id
 * must be stated (the donor's recoverNewsletterId
 * rule), a VERIFIED/UNVERIFIED token states the
 * verification when exactly one is present, and a
 * stated name attribute surfaces under the same
 * display bound as the JSON parser. Zero or several
 * channel ids refuse: guessing an identity would mint
 * metadata for a channel the payload never named.
 */
export declare const decodeBinaryNewsletterMetadata: (raw: unknown) => NewsletterMetadata;
export declare const parseNewsletterMetadata: (raw: unknown) => NewsletterMetadata;
export declare const parseNewsletterInsights: (raw: unknown) => NewsletterInsight[];
/**
 * Normalise a pending-invites answer (D-0671-D1): the payload is
 * either an array of invite entries or an object carrying that
 * array under `invites`. An entry that is not an object is a
 * structured refusal; string fields are taken only when present.
 */
export declare const parseNewsletterPendingInvites: (raw: unknown) => NewsletterPendingInvite[];
export type NewsletterBatchAction = 'follow' | 'unfollow' | 'mute' | 'unmute' | 'delete';
export interface NewsletterBatchOutcome {
    jid: string;
    ok: boolean;
    /** Structured error code when the per-channel action failed. */
    errorCode?: string;
}
/** Cap on channels in one batch action (recorded donor bound, D-1698-C). */
export declare const MAX_NEWSLETTER_BATCH = 100;
/** Default delay between batch actions in ms (recorded donor default, D-1698-C). */
export declare const NEWSLETTER_BATCH_DEFAULT_DELAY_MS = 550;
/**
 * Normalise a subscribed-list answer (D-1698-C): the payload is
 * either an array of channel metadata entries or an object carrying
 * that array under `newsletters` / `subscribed`. Each entry is
 * normalised by the same metadata parser as every other channel
 * answer, so a malformed entry is a structured refusal.
 */
export declare const parseNewsletterSubscribedList: (raw: unknown) => NewsletterMetadata[];
/**
 * HB-1083: channel post mutation wire facts — the relay
 * stanza for a newsletter post edit carries edit="3"
 * and a revoke edit="8" (the reaction removal's "7" and
 * the ordinary edit's "1" are different operations);
 * the stanza is addressed under the ORIGINAL client
 * message id; an edit carries the replacement as a
 * protocol message (field 12: key 1, type 14, edited
 * message 14 — the same recorded layout the rich edit
 * builder writes); a revoke empties the plaintext.
 */
export declare const NEWSLETTER_POST_EDIT_ATTR = "3";
export declare const NEWSLETTER_POST_REVOKE_ATTR = "8";
/** Build the recorded channel post edit stanza (HB-1083): edit="3", addressed under the original post id, plaintext carrying the edited-message protocol payload. */
export declare const buildNewsletterPostEditNode: (jid: string, id: string, content: ContentInput, type?: string) => BinaryNode;
/** Build the recorded channel post revoke stanza (HB-1083): edit="8", addressed under the original post id, plaintext emptied. */
export declare const buildNewsletterPostRevokeNode: (jid: string, id: string) => BinaryNode;
/**
 * Parse one reaction-senders Mex payload (HB-795 addendum
 * 88). The recorded facts end at the query id, the data
 * path, and the input shape — the response entry naming is
 * not recorded, so this parse accepts only the shapes a
 * sender list can honestly take and fails closed on
 * anything else: a bare array of sender JIDs, or an object
 * carrying the list under a sender-named key, whose entries
 * are JID strings or records stating a string `jid`/`id`.
 * An entry that states neither is a malformed payload, not
 * a sender to guess at; duplicates keep first occurrence.
 */
export declare const parseNewsletterReactionSenders: (payload: unknown) => string[];
export declare class NewsletterService implements DomainService {
    private readonly port;
    private readonly bus?;
    readonly name = "newsletter";
    private readonly iq;
    private disposedFlag;
    /**
     * HB-631 addendum 16: the lifecycle epoch. The latch
     * refuses calls started after a dispose, but a
     * mutator in flight across a dispose -> start cycle
     * emitted into the new lifecycle (regressing the
     * host store), and a batch kept executing its
     * remaining items there. Mutators and the batch pin
     * the epoch at their head; dispose and a revive
     * start move it.
     */
    private lifecycleEpoch;
    /**
     * HB-975 addendum 66 (service side): the bus emit slot,
     * snapshotted and bound at construction — every emit site
     * read `this.bus?.emit` live, so a revoked or flipping
     * emit slot threw raw after the write had landed.
     */
    private readonly busEmit;
    /**
     * HB-1004 addendum 314: the port.query slot, snapshotted
     * and bound at construction for the direct message
     * sends (reaction, post edit/revoke) — the constructor
     * pinned the slot for the IqClient, but reactToMessage
     * read `this.port.query` live again, so a port whose
     * query slot flipped or was revoked after construction
     * turned the reaction verdict into a raw rejection.
     */
    private readonly portQuery;
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap> | undefined);
    start(): void;
    dispose(): void;
    private epochCurrent;
    private assertLive;
    /**
     * HB-1015 addendum 74 (fix1921): one mutation Mex call
     * with its payload judged — a false/null payload is a
     * mutation that definitively did not land, yet the six
     * mutation callers discarded it and emitted success.
     * It refuses as an invalid response before any emit;
     * read callers keep queryMex directly, where a null
     * payload may be a lawful answer their parsers judge.
     */
    private queryMexMutation;
    private emitEvent;
    getNewsletterMetadata(jid: string): Promise<NewsletterMetadata>;
    /**
     * Fetch channel insight metrics (D-0671-D1, wire shape per the
     * latest recorded form): metric ids travel as STRINGS — a
     * numeric id is stringified at this boundary, never sent as a
     * number. No dedicated query id is recorded for this operation,
     * so the recorded metadata query id is used (the same documented
     * deviation as the invite resolve, D-1504-A).
     */
    fetchInsights(jid: string, metrics: readonly (number | string)[]): Promise<NewsletterInsight[]>;
    /**
     * Fetch pending channel admin invites (D-0671-D1): the request
     * carries the user id plus the `country` and `limit` parameters;
     * the limit is sanitised at the boundary. Query-id status is the
     * same documented deviation as fetchInsights above.
     */
    fetchPendingInvites(userId: string, country: string, limit?: number): Promise<NewsletterPendingInvite[]>;
    createNewsletter(name: string, description?: string): Promise<NewsletterMetadata>;
    deleteNewsletter(jid: string): Promise<void>;
    /** D-1698-C: fetch every channel the account is subscribed to, via the recorded subscribed-list Mex query. */
    fetchSubscribedNewsletters(): Promise<NewsletterMetadata[]>;
    /**
     * D-1698-C: run one recorded single-channel action over a batch
     * of channels (at most MAX_NEWSLETTER_BATCH), sequentially with
     * the recorded inter-action delay. A per-channel failure is
     * reported in that channel's outcome and never aborts the batch.
     */
    newsletterBatchAction(action: NewsletterBatchAction, jids: string[], options?: {
        delayMs?: number;
        sleep?: (ms: number) => Promise<void>;
    }): Promise<NewsletterBatchOutcome[]>;
    private updateNewsletter;
    updateNewsletterName(jid: string, name: string): Promise<void>;
    updateNewsletterDescription(jid: string, description: string): Promise<void>;
    /** Picture updates carry the image bytes base64-encoded (wire fact). */
    updateNewsletterPicture(jid: string, imageBytes: Uint8Array): Promise<void>;
    removeNewsletterPicture(jid: string): Promise<void>;
    followNewsletter(jid: string): Promise<void>;
    unfollowNewsletter(jid: string): Promise<void>;
    muteNewsletter(jid: string): Promise<void>;
    unmuteNewsletter(jid: string): Promise<void>;
    reactToMessage(jid: string, messageId: string, reaction?: string): Promise<void>;
    /**
     * HB-795 addendum 88: list the senders who reacted to
     * one channel post — the recorded Mex query (id
     * 29575462448733991, path
     * xwa2_newsletters_reaction_sender_list) keyed by the
     * channel JID and the post's server id, the reaction
     * counterpart of the poll-voters listing.
     */
    newsletterReactionSenders(jid: string, serverId: string): Promise<string[]>;
    /**
     * HB-1083: edit one channel post — the edit="3"
     * stanza under the original post id, ack-tracked
     * like the reaction send (the server's error reply
     * is not mistaken for success).
     */
    editNewsletterPost(jid: string, id: string, content: ContentInput, type?: string): Promise<void>;
    /**
     * HB-1083: revoke (delete) one channel post — the
     * edit="8" stanza under the original post id with
     * the plaintext emptied, ack-tracked like the edit.
     */
    deleteNewsletterPost(jid: string, id: string): Promise<void>;
    /**
     * HB-1004 addendum 314: run one direct message send on
     * the construction-bound query slot — a host query
     * throwing synchronously at call time takes the iq
     * query verdict (the IqClient runQuery shape); a
     * rejection of the returned promise is the query's own
     * failure and travels as-is.
     */
    private queryMessage;
    /** Parse the message refs of one message_updates answer (shared by fetchMessages and fetchUpdates). */
    private parseMessageRefs;
    fetchMessages(jid: string, count: number): Promise<NewsletterMessageRef[]>;
    /**
     * HB-1084: paged incremental channel updates — the
     * message_updates read with an `after` server-id
     * cursor and/or a `since` epoch-seconds floor, so a
     * host can page forward from the last ref it holds
     * instead of refetching the newest page. Refs parse
     * and dedupe exactly like fetchMessages; no view
     * event is emitted (this is a sync read, not a view).
     */
    fetchUpdates(jid: string, options?: {
        count?: number;
        after?: string;
        since?: number;
    }): Promise<NewsletterMessageRef[]>;
    /**
     * Resolve a channel invite (a `whatsapp.com/channel/...` link or a
     * bare code) to the channel's JID (D-1504-A): an invite-keyed Mex
     * metadata query — the recorded data path with key type INVITE,
     * under the tree's recorded newsletter-metadata query id (no
     * invite-specific query id is recorded; see the catalog entry).
     */
    newsletterJidFromInvite(invite: string): Promise<string>;
    /**
     * Forward content into a channel with its channel attribution
     * attached (D-1501-A): the attribution is merged into the
     * content's context here, and the send itself is delegated to the
     * caller-supplied port — without a port the forward is refused
     * structurally instead of being silently dropped.
     */
    sendForwardChannel(jid: string, content: ContentInput, info: ForwardedNewsletterInfo, sender?: ForwardChannelSender): Promise<unknown>;
    getSubscribers(jid: string): Promise<{
        subscribers: number;
    }>;
}
//# sourceMappingURL=newsletter.d.ts.map