import type { TypedBus } from '../bus/bus.js';
import type { SessionPort } from '../client/client.js';
import type { ServiceEventMap } from './events-config.js';
import type { DomainService } from './host.js';
import { type ContentInput, type ForwardedNewsletterInfo } from './message-proto.js';
export type { ForwardedNewsletterInfo } from './message-proto.js';
export interface NewsletterMetadata {
    id: string;
    name: string;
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
export declare const parseNewsletterMetadata: (raw: unknown) => NewsletterMetadata;
/**
 * Normalise an insights answer (D-0671-D1): the payload is either an
 * array of `{ metric | metric_id | id, value }` entries or an object
 * carrying that array under `insights`. Anything else — and any
 * entry without a usable metric id or numeric value — is a
 * structured refusal, never a fabricated empty result.
 */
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
    constructor(port: SessionPort, bus?: TypedBus<ServiceEventMap> | undefined);
    start(): void;
    dispose(): void;
    private epochCurrent;
    private assertLive;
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
    fetchMessages(jid: string, count: number): Promise<NewsletterMessageRef[]>;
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