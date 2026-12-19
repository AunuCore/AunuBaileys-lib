import { type IdentityMap, type OutboundAddressDecision } from '../identity/identity.js';
import type { BinaryNode } from '../kernel/codec/node.js';
import { type ContentInput, type MessageAssociationInput, type ViewOnceVersion } from './message-proto.js';
export declare const BIZ_REQUIRED_KINDS: ReadonlySet<string>;
interface SnapshotBudget {
    nodes: number;
    bytes: number;
}
export declare const snapshotPlainValue: (value: unknown, seen?: Map<object, unknown>, depth?: number, budget?: SnapshotBudget) => unknown;
export interface BuildOutgoingOptions {
    /** Fixed 32-byte secret, stamped verbatim. Callers supply it for tests and for poll creation (secret = poll encKey). Generated when a biz-required kind has none. */
    messageSecret?: Uint8Array;
    viewOnce?: ViewOnceVersion;
    aiLabel?: boolean;
    /** Forces the <biz> requirement (and therefore a secret stamp) for any kind. */
    secureMetaServiceLabel?: boolean;
    /** Wraps the built message in the ephemeral (disappearing-message) wrapper (HB-697). */
    ephemeral?: boolean;
    /**
     * Legacy interactive handling: `true` keeps a legacy buttons/list shape verbatim.
     * `false` converts it to the equivalent native-flow interactive card before encoding.
     * Unset preserves the shape — the shared builder never rewrites what the caller
     * built unless asked; the send path passes `false` by default (see the catalog
     * entry for the legacy-to-native conversion).
     */
    legacyInteractive?: boolean;
    /**
     * Reconciles PN<->LID mentions before encoding (FIX303-EXT F1). Absent means
     * mentions pass through untouched. Any reconciler fault is fail-open: the
     * message is sent as-is instead of failing the send.
     */
    mentionReconciler?: MentionReconciler;
    /** Chat the message is addressed to; the reconciler uses it for the group-participant refresh. */
    chatJid?: string;
    /** Target form for reconciled mentions: 'pn' (default), 'lid', or 'keep' (leave mentions untouched). */
    mentionFormat?: MentionFormat;
    /**
     * Caller-allowed media hosts beyond the built-in allowlist
     * (HB-878 addendum 26): the same facet the proto encoder
     * accepts, forwarded so media uploaded to a custom host
     * can be sent through this builder instead of being
     * refused as an invalid locator.
     */
    allowedMediaHosts?: readonly string[];
    /** Message association stamped into the message context (HB-1049 addendum 3): generate and relay carry the same association, so the pairing survives a rebuild. */
    association?: MessageAssociationInput;
    /** Group status mark (HB-795 addenda 87/89): equivalent to the content-level `groupStatus` mark — the wrapper/flag encode and the `is_group_status` stanza meta follow it. */
    groupStatus?: boolean;
}
/**
 * The ONE predicate for "building this kind stamps a messageSecret"
 * (HB-634 addendum 1): a biz-required kind, any kind under the
 * secure-meta label, or the rich tag card. Send-side secret pinning
 * must consult exactly this predicate — when the pinning condition
 * in MessagesService.send was a hand-copied subset, the richTagCard
 * kind (added after the pinning fix) diverged and retries re-stamped
 * a fresh secret per attempt under a pinned id.
 */
export declare const kindStampsMessageSecret: (kind: string, secureMetaServiceLabel?: boolean) => boolean;
/**
 * The kind a content value encodes as on the wire (HB-743
 * addendum 2): a forward wrapper delegates to its inner
 * shape, so obligations judged by kind — the <biz>
 * companion, the secret stamp, PN-only addressing — must
 * unwrap the forward chain (bounded, guarded reads) and
 * judge the inner kind. An unreadable wrapper answers its
 * raw kind and lets the encoder refuse it structurally.
 */
export declare const effectiveContentKindOf: (content: ContentInput) => string;
/** True when building this content stamps a messageSecret, judged by its effective kind (HB-743 addendum 2) — the content-level form of kindStampsMessageSecret for send-side pinning. */
export declare const contentStampsMessageSecret: (content: ContentInput, secureMetaServiceLabel?: boolean) => boolean;
export interface BuildOutgoingResult {
    protoBytes: Uint8Array;
    requiresBiz: boolean;
    /**
     * The content the proto bytes were actually built from, after the
     * send-path shims (HB-743 addendum 1): a legacy buttons/list value
     * converts to the interactive card inside this builder, so any
     * sibling the caller derives from the content — the <biz>
     * companion above all — must read this shape, never the
     * pre-conversion input, or the stanza describes a card its proto
     * does not carry.
     */
    effectiveContent: ContentInput;
    /** Present exactly when a secret was stamped into the proto. */
    messageSecret?: Uint8Array;
    /**
     * Stanza meta companion the send path attaches beside
     * the encrypted/plaintext child (HB-1052 addendum 2 /
     * HB-1082): the member-tag meta for a memberLabel
     * build, the status-mention meta for a statusMention
     * notice. Present exactly for those kinds.
     */
    metaNode?: BinaryNode;
}
export declare const buildMemberLabelMetaNode: (content: ContentInput) => BinaryNode | undefined;
/** The status-mention notice stanza meta (HB-1082): is_status_mention, or is_group_status_mention for a group target. */
export declare const buildStatusMentionMetaNode: (group: boolean) => BinaryNode;
/** The group-status stanza meta (HB-795 addendum 87): <meta is_group_status="true"/>, carried by wrapped posts and unwrapped add-ons alike. */
export declare const buildGroupStatusMetaNode: () => BinaryNode;
/**
 * The mentioned-users meta the status relay carries
 * (HB-1082): <meta><mentioned_users><to jid/>…</…></meta>
 * naming the explicitly mentioned users and groups.
 * Bounded and address-validated like every send gate:
 * a mention names a user or group chat address.
 */
export declare const buildStatusMentionedUsersNode: (mentions: readonly string[]) => BinaryNode;
/**
 * The one shared builder. Biz-required kinds (and any kind under the
 * secure-meta label) always leave with a 32-byte messageSecret stamped;
 * other kinds are stamped only when the caller supplies a secret. The
 * rich tag card (HB-604) is the one exception: its recorded envelope
 * carries no <biz> node, so it is not biz-required, but it must never
 * leave without a stamped secret either — the gap the recorded
 * implementations of this card are known for.
 */
export declare const buildOutgoing: (content: ContentInput, options?: BuildOutgoingOptions) => BuildOutgoingResult;
/**
 * Relay path: an existing proto is parsed and rebuilt through the same
 * builder, so a relayed interactive message gains exactly the <biz>
 * requirement and secret stamp a generated one carries. An existing
 * stamp is preserved unless the caller supplies a replacement.
 */
export declare const relayOutgoing: (existingProtoBytes: Uint8Array, options?: BuildOutgoingOptions) => BuildOutgoingResult;
/**
 * Mark a media content value as spoiler (D-1506-A): returns a NEW
 * content object whose media input carries `spoiler: true` — the
 * object-level form of the recorded `contextInfo.isSpoiler` flag.
 * Non-media kinds are refused structurally: the recorded flag lives
 * on media messages only. The flag's byte encoding is PARTIAL (its
 * context field number is recorded nowhere), so a marked value that
 * reaches the byte builder is refused there by name rather than
 * silently unmarked (see spec/content-catalog.md D-1506-A).
 */
export declare const withMediaSpoiler: (content: ContentInput) => ContentInput;
/** True when a media content value carries the spoiler mark (D-1506-A). */
export declare const mediaSpoilerOf: (content: ContentInput) => boolean;
/**
 * Mark a content value as a group status (D-2387-A, HB-795
 * addenda 87/89): returns a NEW content object carrying
 * `groupStatus: true` — inside the shape input, or at the
 * content root beside the string (text) slot, whose root
 * facets are the shape's contextual fields. The byte
 * builder wraps post shapes in Message field 103 with
 * ContextInfo field 66 on the inner message and leaves
 * add-on shapes unwrapped; the stanza meta rides
 * buildOutgoing (see spec/content-catalog.md D-2387-A).
 */
export declare const withGroupStatus: (content: ContentInput) => ContentInput;
/** True when a content value carries the group status mark (D-2387-A), at any forward layer (HB-795 addendum 89). */
export declare const groupStatusOf: (content: ContentInput) => boolean;
export interface AddressAssertOptions {
    /** The peer's alternate address form, when the caller knows it. */
    alternateAddress?: string;
    /** Explicit recorded exception to the PN-only rule (pipeline spec Bagian 9). */
    allowLidWhenPnUnknown?: boolean;
    /** Identity map used to discover the PN form of a LID address when no alternate was supplied. */
    identity?: IdentityMap;
}
/**
 * Addressing gate (pipeline spec Bagian 9): resolves the outbound address
 * for a content kind and throws 'content/address-held' when the decision
 * is held — a PN-only kind whose PN form is unknown must not be sent to
 * the LID form hoping it renders, unless the caller explicitly opted in.
 */
export declare const assertAddressable: (contentKind: string, address: string, options?: AddressAssertOptions) => OutboundAddressDecision;
/** Target form for reconciled mentions. */
export type MentionFormat = 'pn' | 'lid' | 'keep';
/**
 * Single-pass PN<->LID mention reconciliation over one content value:
 * the mention list and the @digits in its text are rewritten to the
 * chosen form using the identity map; anyone unmapped keeps the form
 * supplied. No group refresh — use MentionReconciler when the caller
 * wants a group re-read on an incomplete mapping.
 */
export declare const reconcileMentions: (content: ContentInput, identity: IdentityMap, format?: MentionFormat) => ContentInput;
export interface MentionReconcilerOptions {
    /** The identity map that resolves PN<->LID pairs. */
    identity: IdentityMap;
    /**
     * Synchronous group-participant refresh: called with the group JID when
     * reconciliation is incomplete; the callback is expected to learn
     * participants into the identity map. Throttled to one call per group
     * per ten minutes by this class. A throwing callback is fail-open.
     */
    refreshGroupParticipants?: (chatJid: string) => void;
    /** Clock override for tests; defaults to Date.now. */
    now?: () => number;
}
/**
 * Stateful mention reconciler: the single-pass rewrite plus the
 * group-participant refresh, throttled to one refresh per group per
 * ten minutes. One instance per send path (no module-level state, per
 * the dual-package hazard rule); dispose() drops the throttle table.
 */
export declare class MentionReconciler {
    private readonly identity;
    private readonly refreshGroupParticipants?;
    private readonly now;
    private readonly lastRefresh;
    private disposedFlag;
    constructor(options: MentionReconcilerOptions);
    /**
     * Reconcile mentions to the target form ('pn' default). When the
     * mapping is incomplete for a group chat and a refresh callback was
     * supplied, the group is refreshed once (throttled) and the rewrite
     * runs again; anything still unmapped keeps its supplied form.
     */
    reconcile(content: ContentInput, chatJid?: string, format?: MentionFormat): ContentInput;
    /**
     * The injected clock, hardened (HB-676 addendum 14): the
     * constructor can only typeof-check the clock — one that THROWS
     * when called used to escape reconcile() as a raw host error.
     * Degrade to the wall clock, the MessagesService.safeNow
     * pattern; a non-finite reading degrades the same way.
     */
    private safeNow;
    /** Drops the refresh throttle table; further reconcile() calls are refused. */
    dispose(): void;
}
export {};
//# sourceMappingURL=content.d.ts.map